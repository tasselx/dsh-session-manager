import { setEngineThreshold } from "./engine-threshold.js";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { defineDomain } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
// src/index.ts
const name = "dsh-session-manager";
/**
* Services are injected through a scoped `ctx.inject` in `apply` instead: in
* DSH 0.2.0 a plugin-level `webServer` injection is dropped again right after
* mount and the plugin is never re-applied.
*/
const inject = [];
const SCOPED_SERVICES = [
	"webServer",
	"sessionPersistence",
	"agents",
	"storageDomain"
];
/**
* Resolved lazily: in DSH 0.2.0 the registry activates late, and injecting it
* would keep this plugin from ever mounting.
*/
function workspaceRegistry(ctx) {
	const registry = ctx.get("workspaceRegistry");
	if (registry === void 0) throw new Error("workspace registry not ready");
	return registry;
}
/** DSH >= 0.2.0 lists snapshots (`{ header }`); older versions list bare headers. */
function compatHeader(item) {
	return item.header ?? item;
}
/** `locate` is omitted from public types in newer DSH (still present on the JSONL backend). */
function locateSession(ctx, meta) {
	return ctx.sessionPersistence.locate?.(meta);
}
/**
* Per-session artifact directory from a list/stat snapshot's public `location`
* (DSH 0.4), falling back to the backend's runtime `locate`. Returns undefined
* for unmaterialized blank sessions instead of failing the request.
*/
function artifactDirFor(ctx, meta, snapshotItem) {
	const location = snapshotItem?.location;
	const located = (typeof location?.path === "string" ? location.path : void 0) ?? locateSession(ctx, meta)?.path;
	if (typeof located !== "string" || located === "") return void 0;
	return basename(located) === meta.id ? located : dirname(located);
}
/** Find one stored session's header and artifact directory, if persisted. */
async function findStoredSession(ctx, id) {
	const item = (await ctx.sessionPersistence.list()).find((entry) => compatHeader(entry).id === id);
	if (item === void 0) return {};
	const meta = compatHeader(item);
	return {
		meta,
		dir: artifactDirFor(ctx, meta, item)
	};
}
function rpcOrErrorCode(error) {
	const candidate = error;
	if (typeof candidate?.rpcError?.code === "string") return candidate.rpcError.code;
	if (typeof candidate?.code === "string") return candidate.code;
}
function errorName(error) {
	const name = error?.name;
	return typeof name === "string" ? name : "";
}
/** Definite miss from the workspace registry (session already gone from disk). */
function isUnknownSessionError(error) {
	return errorName(error) === "WorkspaceUnknownSessionError" || rpcOrErrorCode(error) === "workspace/unknown-session";
}
/** Session has running work (turn, background job, subagent, etc.). */
function isSessionActiveError(error) {
	const name = errorName(error);
	const code = rpcOrErrorCode(error);
	return name === "WorkspaceActiveSessionError" || name === "WorkspaceActiveSessionsError" || code === "workspace/session-active" || code === "workspace/sessions-active";
}
/** Subagent session whose creator session still exists refuses standalone delete. */
function isDeleteOriginError(error) {
	return errorName(error) === "WorkspaceSessionDeleteOriginError";
}
/** Client-safe error label for purge refusals. */
function refusalErrorCode(error) {
	if (isDeleteOriginError(error)) return "session-has-live-parent";
	if (isSessionActiveError(error)) return "session-live";
	return rpcOrErrorCode(error) ?? (errorName(error) !== "" ? errorName(error) : "purge-failed");
}
const ROUTE_PREFIX = "/dsh-session-manager";
const MAX_BODY_BYTES = 65536;
const SESSION_ID_RE = /^(session-)?[0-9a-fA-F-]+$/;
/** Maximum trash entries kept; the oldest overflow is purged automatically. */
const TRASH_LIMIT = 10;
/** Default `thresholdRatio` in DSH 0.4's `dsh-compaction-basic` (0.8 in earlier releases). */
const DEFAULT_COMPACTION_RATIO = .9;
function openFolderCommand(platform) {
	if (platform === "win32") return "explorer";
	if (platform === "darwin") return "open";
	return "xdg-open";
}
function openFolder(path, platform = process.platform) {
	return new Promise((resolve, reject) => {
		const child = spawn(openFolderCommand(platform), [path], {
			detached: true,
			stdio: "ignore"
		});
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}
const trashEntrySchema = z.object({
	sessionId: z.string(),
	cwd: z.string().optional(),
	originalPath: z.string().optional(),
	deletedAt: z.number()
});
/** The plugin's storage domain: trash entries plus the compaction threshold setting. */
const trashDomainSpec = defineDomain({
	name: "dsh_delete_session",
	version: 1,
	global: {
		schema: z.object({
			entries: z.array(trashEntrySchema),
			thresholdRatio: z.number().optional()
		}),
		initial: { entries: [] }
	},
	tables: {}
});
function trashRoot() {
	return dshHomePath("dsh-delete-session-trash");
}
function trashSessionDir(sessionId) {
	return join(trashRoot(), sessionId);
}
function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		let data = "";
		req.on("data", (chunk) => {
			data += chunk;
			if (data.length > MAX_BODY_BYTES) {
				req.destroy();
				reject(/* @__PURE__ */ new Error("request body too large"));
			}
		});
		req.on("end", () => {
			if (data.length === 0) return resolve({});
			try {
				resolve(JSON.parse(data));
			} catch {
				reject(/* @__PURE__ */ new Error("invalid JSON body"));
			}
		});
		req.on("error", reject);
	});
}
function respond(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body)
	});
	res.end(body);
}
function parseSessionId(body) {
	const sessionId = body?.sessionId;
	if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) return void 0;
	return sessionId;
}
/** Resolve the active default preset through the official agent-presets service. */
function defaultPresetName(ctx) {
	const presets = ctx.get("agentPresets");
	if (typeof presets.defaultId !== "string" || presets.defaultId.length === 0) throw new Error("agent presets default id unavailable");
	return presets.defaultId;
}
/**
* Read `thresholdRatio` from a composition YAML string's `compaction-basic`
* entry (either `- id: compaction-basic` in a user preset document or
* `- name: '@deepseek-ai/dsh-compaction-basic'` in a package-name entry).
*/
function parsePresetRatio(content) {
	const lines = content.split(/\r?\n/);
	for (let start = 0; start < lines.length; start++) {
		if (!/^\s*- (?:id:\s*compaction-basic|name:\s*['"]?@deepseek-ai\/dsh-compaction-basic['"]?)\s*(?:#.*)?$/.test(lines[start])) continue;
		const baseIndent = (lines[start].match(/^\s*/) ?? [""])[0].length;
		for (let i = start + 1; i < lines.length; i++) {
			const line = lines[i];
			const indent = (line.match(/^\s*/) ?? [""])[0].length;
			if (line.trim() !== "" && !line.trimStart().startsWith("#") && indent <= baseIndent) break;
			const match = line.match(/^\s*thresholdRatio:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:#.*)?$/);
			if (match !== null) {
				const value = Number(match[1]);
				if (Number.isFinite(value)) return value;
			}
		}
	}
}
/**
* Unarchive one session through the official registry API (durable write,
* registry state sync and client follow broadcast). Domain-only fallback for
* hosts that predate `unarchiveSession`.
*/
async function unarchive(ctx, sessionId) {
	const registry = ctx.get("workspaceRegistry");
	if (typeof registry?.unarchiveSession === "function") {
		await registry.unarchiveSession(sessionId);
		return;
	}
	const workspace = ctx.storageDomain.get("workspace");
	if (workspace === void 0) return;
	const state = workspace.global.get();
	if (!state.archivedSessionIds.includes(sessionId)) return;
	const next = {
		...state,
		archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId)
	};
	await workspace.global.set(next);
}
/**
* Apply a new threshold to the compaction engines of already-open sessions.
* Sessions using the same preset share one engine in the preset's isolated
* realm; the agentPresets service's `serviceFor` is the official channel
* that reaches it (called on the HOST's service instance, so module state is
* shared). The engine reads `this.config` at every decision, so updating the
* resolved threshold field takes effect immediately. Best-effort: failures
* only warn.
*/
/** Apply a ratio to every open agent; returns how many engines accepted it. */
async function applyThresholdToLiveAgents(ctx, ratio) {
	const outcome = {
		agents: 0,
		applied: 0
	};
	try {
		const presets = ctx.get("agentPresets");
		if (presets?.serviceFor === void 0) return outcome;
		const headers = (await ctx.sessionPersistence.list()).map(compatHeader);
		for (const header of headers) {
			const agent = ctx.agents.get(header.id);
			if (agent === void 0) continue;
			outcome.agents += 1;
			if (setEngineThreshold(presets.serviceFor(agent, "compaction"), ratio)) outcome.applied += 1;
		}
	} catch (error) {
		ctx.logger.warn("[dsh-session-manager] live-agent threshold update failed:", error);
	}
	return outcome;
}
/** Current ratio of the first open engine, for reporting what really applies. */
async function liveEngineRatio(ctx) {
	try {
		const presets = ctx.get("agentPresets");
		if (presets?.serviceFor === void 0) return void 0;
		const headers = (await ctx.sessionPersistence.list()).map(compatHeader);
		for (const header of headers) {
			const agent = ctx.agents.get(header.id);
			if (agent === void 0) continue;
			const ratio = presets.serviceFor(agent, "compaction")?.config?.thresholdRatio;
			if (typeof ratio === "number") return ratio;
		}
	} catch {}
}
function setup(ctx) {
	return ctx.storageDomain.open(trashDomainSpec).then((trash) => {
		if (ctx.fiber?.uid === null) {
			trash.close();
			return async () => {};
		}
		const getEntries = () => trash.global.get().entries;
		const setEntries = (entries) => {
			const current = trash.global.get();
			return trash.global.set({
				...current,
				entries
			}).catch((error) => {
				ctx.logger.warn("[dsh-session-manager] trash persist failed:", error);
				throw error;
			});
		};
		let mutationTail = Promise.resolve();
		const withMutationLock = (operation) => {
			const result = mutationTail.then(operation, operation);
			mutationTail = result.then(() => void 0, () => void 0);
			return result;
		};
		let configuredThreshold = trash.global.get().thresholdRatio ?? null;
		const setConfiguredThreshold = async (ratio) => {
			const current = trash.global.get();
			await trash.global.set({
				...current,
				thresholdRatio: ratio
			}).catch((error) => {
				ctx.logger.warn("[dsh-session-manager] threshold persist failed:", error);
				throw error;
			});
			configuredThreshold = ratio;
		};
		{
			const presets = ctx.get("agentPresets");
			ctx.on("agent/pre-step", async ({ agent }, next) => {
				try {
					if (configuredThreshold !== null && presets?.serviceFor !== void 0) setEngineThreshold(presets.serviceFor(agent, "compaction"), configuredThreshold);
				} catch {}
				return next();
			}, { prepend: true });
		}
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/delete`,
			handler: async (req, res) => {
				if (req.method !== "POST") return respond(res, 405, {
					ok: false,
					error: "method-not-allowed"
				});
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return respond(res, 400, {
						ok: false,
						error: "bad-request"
					});
				}
				const id = parseSessionId(body);
				if (id === void 0) return respond(res, 400, {
					ok: false,
					error: "invalid-session-id"
				});
				try {
					await withMutationLock(async () => {
						const agent = ctx.agents.get(id);
						if (agent?.status === "running") {
							respond(res, 409, {
								ok: false,
								error: "session-live"
							});
							return;
						}
						const entries = getEntries();
						const existingIndex = entries.findIndex((entry) => entry.sessionId === id);
						if (existingIndex < 0 && entries.length >= 10) {
							ctx.logger.info?.(`[dsh-session-manager] delete ${id} refused: trash full (${entries.length}/10)`);
							respond(res, 409, {
								ok: false,
								error: "trash-full",
								limit: 10
							});
							return;
						}
						const trashPath = trashSessionDir(id);
						const { meta, dir: resolvedDir } = await findStoredSession(ctx, id);
						let originalPath = (existingIndex >= 0 ? entries[existingIndex]?.originalPath : void 0) ?? resolvedDir;
						const live = agent !== void 0;
						const trashHasCopy = existsSync(trashPath);
						const origExists = originalPath !== void 0 && existsSync(originalPath);
						if (trashHasCopy && origExists) {
							ctx.logger.info?.(`[dsh-session-manager] delete ${id} refused: both trash copy and original path exist`);
							respond(res, 409, {
								ok: false,
								error: "trash-path-conflict"
							});
							return;
						}
						if (trashHasCopy && !origExists) {
							if (existingIndex >= 0) {
								respond(res, 200, { ok: true });
								return;
							}
							respond(res, 409, {
								ok: false,
								error: "trash-path-conflict"
							});
							return;
						}
						const workspace = ctx.storageDomain.get("workspace");
						const wasArchived = workspace !== void 0 && workspace.global.get().archivedSessionIds.includes(id);
						let archiveStarted = false;
						let artifactMoved = false;
						let failureCode = "delete-failed";
						try {
							failureCode = "archive-failed";
							try {
								await workspaceRegistry(ctx).archiveSession(id);
							} catch (archiveError) {
								if (isSessionActiveError(archiveError)) {
									respond(res, 409, {
										ok: false,
										error: "session-live"
									});
									return;
								}
								throw archiveError;
							}
							archiveStarted = true;
							failureCode = "delete-failed";
							if (!live && resolvedDir !== void 0 && existsSync(resolvedDir)) {
								await mkdir(trashRoot(), { recursive: true });
								await rename(resolvedDir, trashPath);
								originalPath = resolvedDir;
								artifactMoved = true;
								ctx.logger.debug(`[dsh-session-manager] moved ${id} artifact to trash`);
							}
							let next;
							if (existingIndex >= 0) next = entries.map((entry, index) => index === existingIndex ? {
								...entry,
								cwd: entry.cwd ?? meta?.cwd,
								originalPath: entry.originalPath ?? originalPath,
								deletedAt: Date.now()
							} : entry);
							else next = [...entries, {
								sessionId: id,
								cwd: meta?.cwd,
								originalPath,
								deletedAt: Date.now()
							}];
							await setEntries(next);
							respond(res, 200, { ok: true });
						} catch (error) {
							if (artifactMoved && originalPath !== void 0 && existsSync(trashPath) && !existsSync(originalPath)) try {
								await mkdir(dirname(originalPath), { recursive: true });
								await rename(trashPath, originalPath);
							} catch (rollbackError) {
								ctx.logger.warn(`[dsh-session-manager] artifact rollback failed for ${id}:`, rollbackError);
							}
							if (archiveStarted && !wasArchived) try {
								await unarchive(ctx, id);
							} catch (rollbackError) {
								ctx.logger.warn(`[dsh-session-manager] archive rollback failed for ${id}:`, rollbackError);
							}
							ctx.logger.warn(`[dsh-session-manager] ${failureCode} for ${id}:`, error);
							respond(res, 500, {
								ok: false,
								error: failureCode
							});
						}
					});
				} catch (error) {
					ctx.logger.warn("[dsh-session-manager] delete failed:", error);
					respond(res, 500, {
						ok: false,
						error: "delete-failed"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/restore`,
			handler: async (req, res) => {
				if (req.method !== "POST") return respond(res, 405, {
					ok: false,
					error: "method-not-allowed"
				});
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return respond(res, 400, {
						ok: false,
						error: "bad-request"
					});
				}
				const id = parseSessionId(body);
				if (id === void 0) return respond(res, 400, {
					ok: false,
					error: "invalid-session-id"
				});
				const resolution = body?.resolution;
				try {
					await withMutationLock(async () => {
						const entries = getEntries();
						const entry = entries.find((candidate) => candidate.sessionId === id);
						if (entry === void 0) {
							const { meta } = await findStoredSession(ctx, id);
							const agent = ctx.agents.get(id);
							if (meta === void 0 && agent === void 0) return respond(res, 404, {
								ok: false,
								error: "trash-entry-not-found"
							});
							await unarchive(ctx, id);
							ctx.logger.debug(`[dsh-session-manager] restore ${id}: no trash entry, un-archived only`);
							return respond(res, 200, { ok: true });
						}
						const from = trashSessionDir(id);
						if (existsSync(from)) {
							if (entry.originalPath === void 0) {
								ctx.logger.warn(`[dsh-session-manager] restore ${id}: artifact exists in trash but entry has no original path`);
								return respond(res, 500, {
									ok: false,
									error: "no-original-path"
								});
							}
							if (existsSync(entry.originalPath)) {
								if (resolution === "keep-existing") {
									await rm(from, {
										recursive: true,
										force: true
									});
									ctx.logger.debug(`[dsh-session-manager] restore ${id}: explicitly discarded trash copy (keep-existing)`);
								} else if (resolution === "keep-trash") {
									await rm(entry.originalPath, {
										recursive: true,
										force: true
									});
									await mkdir(dirname(entry.originalPath), { recursive: true });
									await rename(from, entry.originalPath);
									ctx.logger.debug(`[dsh-session-manager] restore ${id}: explicitly replaced original path with trash copy`);
								} else {
									ctx.logger.info?.(`[dsh-session-manager] restore ${id} conflict: original path exists, refusing to discard either copy`);
									respond(res, 409, {
										ok: false,
										error: "restore-conflict"
									});
									return;
								}
							} else {
								await mkdir(dirname(entry.originalPath), { recursive: true });
								await rename(from, entry.originalPath);
								ctx.logger.debug(`[dsh-session-manager] restored ${id} artifact from trash`);
							}
						} else ctx.logger.debug(`[dsh-session-manager] restore ${id}: no artifact in trash (live or blank session)`);
						await unarchive(ctx, id);
						await setEntries(entries.filter((candidate) => candidate.sessionId !== id));
						respond(res, 200, { ok: true });
					});
				} catch (error) {
					ctx.logger.warn("[dsh-session-manager] restore failed:", error);
					respond(res, 500, {
						ok: false,
						error: "restore-failed"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/purge`,
			handler: async (req, res) => {
				if (req.method !== "POST") return respond(res, 405, {
					ok: false,
					error: "method-not-allowed"
				});
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return respond(res, 400, {
						ok: false,
						error: "bad-request"
					});
				}
				const id = parseSessionId(body);
				if (id === void 0) return respond(res, 400, {
					ok: false,
					error: "invalid-session-id"
				});
				try {
					await withMutationLock(async () => {
						const entries = getEntries();
						const entry = entries.find((candidate) => candidate.sessionId === id);
						if (entry === void 0) {
							respond(res, 404, {
								ok: false,
								error: "trash-entry-not-found"
							});
							return;
						}
						const from = trashSessionDir(id);
						if (existsSync(from) && entry.originalPath !== void 0 && existsSync(entry.originalPath)) {
							await unarchive(ctx, id);
							await rm(from, {
								recursive: true,
								force: true
							});
							await setEntries(entries.filter((candidate) => candidate.sessionId !== id));
							respond(res, 200, {
								ok: true,
								keptOriginal: true
							});
							return;
						}
						const registry = ctx.get("workspaceRegistry");
						if (typeof registry?.deleteSession === "function") try {
							await registry.deleteSession(id);
						} catch (error) {
							if (!isUnknownSessionError(error)) {
								ctx.logger.warn(`[dsh-session-manager] permanent delete failed for ${id}:`, error);
								return respond(res, isSessionActiveError(error) || isDeleteOriginError(error) ? 409 : 500, {
									ok: false,
									error: refusalErrorCode(error)
								});
							}
							await unarchive(ctx, id).catch(() => {});
						}
						else await unarchive(ctx, id);
						await rm(trashSessionDir(id), {
							recursive: true,
							force: true
						});
						if (entry.originalPath !== void 0 && ctx.agents.get(id) === void 0) await rm(entry.originalPath, {
							recursive: true,
							force: true
						});
						await setEntries(entries.filter((candidate) => candidate.sessionId !== id));
						respond(res, 200, { ok: true });
					});
				} catch (error) {
					ctx.logger.warn("[dsh-session-manager] purge failed:", error);
					respond(res, 500, {
						ok: false,
						error: "purge-failed"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/pause`,
			handler: async (req, res) => {
				if (req.method !== "POST") return respond(res, 405, {
					ok: false,
					error: "method-not-allowed"
				});
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return respond(res, 400, {
						ok: false,
						error: "bad-request"
					});
				}
				const id = parseSessionId(body);
				if (id === void 0) return respond(res, 400, {
					ok: false,
					error: "invalid-session-id"
				});
				try {
					const agent = ctx.agents.get(id);
					if (agent === void 0) return respond(res, 404, {
						ok: false,
						error: "agent-not-found"
					});
					agent.cancel({ kind: "user" });
					respond(res, 200, { ok: true });
				} catch (error) {
					ctx.logger.warn("[dsh-session-manager] pause failed:", error);
					respond(res, 500, {
						ok: false,
						error: "pause-failed"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/stats`,
			handler: async (req, res) => {
				if (req.method !== "POST") return respond(res, 405, {
					ok: false,
					error: "method-not-allowed"
				});
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return respond(res, 400, {
						ok: false,
						error: "bad-request"
					});
				}
				const id = parseSessionId(body);
				if (id === void 0) return respond(res, 400, {
					ok: false,
					error: "invalid-session-id"
				});
				try {
					const handle = await ctx.sessionPersistence.open(id, "read");
					try {
						const { events } = await handle.read();
						const wanted = /* @__PURE__ */ new Set([
							"turn/start",
							"user/message",
							"assistant/message",
							"tool/call"
						]);
						respond(res, 200, {
							ok: true,
							entries: events.filter((event) => wanted.has(event.type)).slice(-5e3).map((event) => ({
								type: event.type,
								time: event.time,
								name: event.type === "tool/call" ? event.data.name : void 0
							}))
						});
					} finally {
						await handle.close();
					}
				} catch (error) {
					ctx.logger.warn("[dsh-session-manager] stats failed:", error);
					respond(res, 500, {
						ok: false,
						error: "stats-failed"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/trash`,
			handler: async (_req, res) => {
				try {
					respond(res, 200, {
						ok: true,
						entries: getEntries(),
						limit: 10
					});
				} catch (error) {
					ctx.logger.warn("[dsh-session-manager] trash list failed:", error);
					respond(res, 500, {
						ok: false,
						error: "trash-list-failed"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/compaction-threshold`,
			handler: async (req, res) => {
				if (req.method === "GET") {
					let ratio = configuredThreshold;
					if (ratio === null) ratio = await liveEngineRatio(ctx) ?? null;
					if (ratio === null) try {
						const presets = ctx.get("agentPresets");
						if (presets?.readDocument !== void 0) {
							const doc = await presets.readDocument(defaultPresetName(ctx));
							if (typeof doc?.content === "string") ratio = parsePresetRatio(doc.content) ?? null;
						}
					} catch {}
					if (ratio === null) ratio = DEFAULT_COMPACTION_RATIO;
					respond(res, 200, {
						ok: true,
						ratio,
						live: await liveEngineRatio(ctx)
					});
					return;
				}
				if (req.method !== "POST") return respond(res, 405, {
					ok: false,
					error: "method-not-allowed"
				});
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return respond(res, 400, {
						ok: false,
						error: "bad-request"
					});
				}
				const ratio = body?.ratio;
				if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < .17 || ratio > .9) return respond(res, 400, {
					ok: false,
					error: "invalid-ratio"
				});
				try {
					await withMutationLock(async () => {
						await setConfiguredThreshold(ratio);
						respond(res, 200, {
							ok: true,
							...await applyThresholdToLiveAgents(ctx, ratio),
							live: await liveEngineRatio(ctx)
						});
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					ctx.logger.warn("[dsh-session-manager] compaction-threshold update failed:", error);
					respond(res, 500, {
						ok: false,
						error: message
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: `${ROUTE_PREFIX}/open-folder`,
			handler: async (req, res) => {
				if (req.method !== "POST") return respond(res, 405, {
					ok: false,
					error: "method-not-allowed"
				});
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return respond(res, 400, {
						ok: false,
						error: "bad-request"
					});
				}
				const id = parseSessionId(body);
				if (id === void 0) return respond(res, 400, {
					ok: false,
					error: "invalid-session-id"
				});
				try {
					let dir;
					dir = (await findStoredSession(ctx, id)).dir;
					if (dir === void 0 || !existsSync(dir)) {
						const entry = getEntries().find((candidate) => candidate.sessionId === id);
						if (entry?.originalPath !== void 0 && existsSync(entry.originalPath)) dir = entry.originalPath;
					}
					if (dir === void 0 || !existsSync(dir)) return respond(res, 404, {
						ok: false,
						error: "folder-not-found"
					});
					await openFolder(dir);
					respond(res, 200, { ok: true });
				} catch (error) {
					ctx.logger.warn("[dsh-session-manager] open-folder failed:", error);
					respond(res, 500, {
						ok: false,
						error: "open-folder-failed"
					});
				}
			}
		});
		return () => trash.close();
	});
}
function apply(ctx) {
	ctx.inject(SCOPED_SERVICES, (scoped) => {
		const ready = setup(scoped);
		scoped.effect(() => () => ready.then((dispose) => dispose()).catch(() => {}), "dsh-session-manager");
	});
}
export { DEFAULT_COMPACTION_RATIO, TRASH_LIMIT, apply, inject, isDeleteOriginError, isSessionActiveError, isUnknownSessionError, name, openFolderCommand, parsePresetRatio, setup };
