/**
 * dsh-session-manager host plugin (v0.1.2: trash + restore).
 *
 * Routes:
 *   POST /dsh-session-manager/delete   body: { sessionId }  -> move to trash
 *   POST /dsh-session-manager/restore  body: { sessionId }  -> restore from trash
 *   POST /dsh-session-manager/purge    body: { sessionId }  -> permanently purge
 *   GET  /dsh-session-manager/trash                          -> list trash entries
 *
 * Delete flow (soft delete):
 *  1. Resolve the persisted session; refuse sessions whose agent is actively
 *     running a turn.
 *  2. Move the session's artifact directory into the plugin trash folder
 *     (a blank session without an artifact just records the entry).
 *  3. Archive the session so every client hides the row immediately.
 *  4. Record the entry (original path + deletedAt) in the plugin's storage
 *     domain. When the trash is already at TRASH_LIMIT, new soft deletes are
 *     refused with 409 `trash-full` before any archive or file move — entries
 *     already in the trash are never evicted implicitly.
 *
 * Restore flow:
 *  1. Find the trash entry; move the artifact back to its original path.
 *     If both the trash copy and an existing directory at originalPath exist,
 *     refuse with 409 `restore-conflict` and keep both unless the caller
 *     explicitly passes `resolution: 'keep-trash' | 'keep-existing'`.
 *  2. Unarchive the session through the official workspace registry.
 *  3. Drop the trash entry.
 *
 * Purge flow: remove the artifact directory and the trash entry.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
// Type-only: brings the ctx.webServer / ctx.sessionPersistence /
// ctx.workspaceRegistry / ctx.agents / ctx.storageDomain merges into this program.
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-storage-domain'
// Type-only: brings the ctx.agentPresets service merge into this program.
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { setEngineThreshold, type CompactionEngine } from './engine-threshold.js'
import { z } from 'zod'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, dirname, join } from 'node:path'

export const name = 'dsh-session-manager'
/**
 * Services are injected through a scoped `ctx.inject` in `apply` instead: in
 * DSH 0.2.0 a plugin-level `webServer` injection is dropped again right after
 * mount and the plugin is never re-applied.
 */
export const inject: string[] = []
const SCOPED_SERVICES = [
  'webServer',
  'sessionPersistence',
  'agents',
  'storageDomain',
]

type StoredHeader = { id: SessionId; cwd?: string }

/**
 * Resolved lazily: in DSH 0.2.0 the registry activates late, and injecting it
 * would keep this plugin from ever mounting.
 */
function workspaceRegistry(ctx: Context): Context['workspaceRegistry'] {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) throw new Error('workspace registry not ready')
  return registry
}

/** DSH >= 0.2.0 lists snapshots (`{ header }`); older versions list bare headers. */
function compatHeader(item: unknown): StoredHeader {
  const snapshot = item as { header?: StoredHeader }
  return snapshot.header ?? (item as StoredHeader)
}

/** `locate` is omitted from public types in newer DSH (still present on the JSONL backend). */
function locateSession(ctx: Context, meta: StoredHeader): { path: string } | undefined {
  const persistence = ctx.sessionPersistence as unknown as { locate?(meta: StoredHeader): { path: string } | undefined }
  return persistence.locate?.(meta)
}

/**
 * Per-session artifact directory from a list/stat snapshot's public `location`
 * (DSH 0.4), falling back to the backend's runtime `locate`. Returns undefined
 * for unmaterialized blank sessions instead of failing the request.
 */
function artifactDirFor(ctx: Context, meta: StoredHeader, snapshotItem?: unknown): string | undefined {
  const location = (snapshotItem as { location?: { path?: unknown } } | undefined)?.location
  const fromSnapshot = typeof location?.path === 'string' ? location.path : undefined
  const located = fromSnapshot ?? locateSession(ctx, meta)?.path
  if (typeof located !== 'string' || located === '') return undefined
  // JSONL artifacts live at <root>/<cwd-slug>/<sessionId>/session.vN.jsonl[.zstd].
  return basename(located) === meta.id ? located : dirname(located)
}

/** Find one stored session's header and artifact directory, if persisted. */
async function findStoredSession(ctx: Context, id: SessionId): Promise<{ meta?: StoredHeader; dir?: string }> {
  const items = await ctx.sessionPersistence.list()
  const item = items.find((entry) => compatHeader(entry).id === id)
  if (item === undefined) return {}
  const meta = compatHeader(item)
  return { meta, dir: artifactDirFor(ctx, meta, item) }
}

function rpcOrErrorCode(error: unknown): string | undefined {
  const candidate = error as { rpcError?: { code?: unknown }; code?: unknown } | null | undefined
  if (typeof candidate?.rpcError?.code === 'string') return candidate.rpcError.code
  if (typeof candidate?.code === 'string') return candidate.code
  return undefined
}

function errorName(error: unknown): string {
  const name = (error as { name?: unknown } | null | undefined)?.name
  return typeof name === 'string' ? name : ''
}

/** Definite miss from the workspace registry (session already gone from disk). */
export function isUnknownSessionError(error: unknown): boolean {
  return errorName(error) === 'WorkspaceUnknownSessionError'
    || rpcOrErrorCode(error) === 'workspace/unknown-session'
}

/** Session has running work (turn, background job, subagent, etc.). */
export function isSessionActiveError(error: unknown): boolean {
  const name = errorName(error)
  const code = rpcOrErrorCode(error)
  return name === 'WorkspaceActiveSessionError'
    || name === 'WorkspaceActiveSessionsError'
    || code === 'workspace/session-active'
    || code === 'workspace/sessions-active'
}

/** Subagent session whose creator session still exists refuses standalone delete. */
export function isDeleteOriginError(error: unknown): boolean {
  return errorName(error) === 'WorkspaceSessionDeleteOriginError'
}

/** Client-safe error label for purge refusals. */
function refusalErrorCode(error: unknown): string {
  if (isDeleteOriginError(error)) return 'session-has-live-parent'
  if (isSessionActiveError(error)) return 'session-live'
  return rpcOrErrorCode(error) ?? (errorName(error) !== '' ? errorName(error) : 'purge-failed')
}

const ROUTE_PREFIX = '/dsh-session-manager'
const MAX_BODY_BYTES = 64 * 1024
// Official session ids come in three shapes: `session-<uuid>` (web UI,
// created via the api), `session-<n>` (store-minted, e.g. forks created
// without an explicit id) and `<uuid>` (subagent children, created as
// `SessionId(randomUUID())`). Accept all three; keep the charset tight
// (hex + dashes only, plus the literal "session-" prefix) because the id
// is joined into a trash path.
const SESSION_ID_RE = /^(session-)?[0-9a-fA-F-]+$/
/** Maximum trash entries kept; the oldest overflow is purged automatically. */
export const TRASH_LIMIT = 10
const STATS_EVENT_LIMIT = 5000
/** Default `thresholdRatio` in DSH 0.4's `dsh-compaction-basic` (0.8 in earlier releases). */
export const DEFAULT_COMPACTION_RATIO = 0.9

export function openFolderCommand(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'explorer'
  if (platform === 'darwin') return 'open'
  return 'xdg-open'
}

function openFolder(path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(openFolderCommand(platform), [path], {
      detached: true,
      stdio: 'ignore',
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

const trashEntrySchema = z.object({
  sessionId: z.string(),
  cwd: z.string().optional(),
  originalPath: z.string().optional(),
  deletedAt: z.number(),
})
export type TrashEntry = z.infer<typeof trashEntrySchema>

/** The plugin's storage domain: trash entries plus the compaction threshold setting. */
const trashDomainSpec = defineDomain({
  name: 'dsh_delete_session',
  version: 1,
  global: {
    schema: z.object({
      entries: z.array(trashEntrySchema),
      // User-set compaction threshold (0.17–0.9); absent = not configured.
      thresholdRatio: z.number().optional(),
    }),
    initial: { entries: [] },
  },
  tables: {},
})

function trashRoot(): string {
  return dshHomePath('dsh-delete-session-trash')
}
function trashSessionDir(sessionId: string): string {
  return join(trashRoot(), sessionId)
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk: Buffer) => {
      data += chunk
      if (data.length > MAX_BODY_BYTES) {
        req.destroy()
        reject(new Error('request body too large'))
      }
    })
    req.on('end', () => {
      if (data.length === 0) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

function respond(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function parseSessionId(body: unknown): SessionId | undefined {
  const sessionId = (body as { sessionId?: unknown } | null)?.sessionId
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return undefined
  return sessionId as SessionId
}

/** Resolve the active default preset through the official agent-presets service. */
function defaultPresetName(ctx: Context): string {
  const presets = ctx.get('agentPresets') as { defaultId?: unknown }
  if (typeof presets.defaultId !== 'string' || presets.defaultId.length === 0) {
    throw new Error('agent presets default id unavailable')
  }
  return presets.defaultId
}

/**
 * Read `thresholdRatio` from a composition YAML string's `compaction-basic`
 * entry (either `- id: compaction-basic` in a user preset document or
 * `- name: '@deepseek-ai/dsh-compaction-basic'` in a package-name entry).
 */
export function parsePresetRatio(content: string): number | undefined {
  const lines = content.split(/\r?\n/)
  for (let start = 0; start < lines.length; start++) {
    if (!/^\s*- (?:id:\s*compaction-basic|name:\s*['"]?@deepseek-ai\/dsh-compaction-basic['"]?)\s*(?:#.*)?$/.test(lines[start])) continue
    const baseIndent = (lines[start].match(/^\s*/) ?? [''])[0].length
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]
      const indent = (line.match(/^\s*/) ?? [''])[0].length
      if (line.trim() !== '' && !line.trimStart().startsWith('#') && indent <= baseIndent) break
      const match = line.match(/^\s*thresholdRatio:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:#.*)?$/)
      if (match !== null) {
        const value = Number(match[1])
        if (Number.isFinite(value)) return value
      }
    }
  }
  return undefined
}

/**
 * Unarchive one session through the official registry API (durable write,
 * registry state sync and client follow broadcast). Domain-only fallback for
 * hosts that predate `unarchiveSession`.
 */
async function unarchive(ctx: Context, sessionId: SessionId): Promise<void> {
  const registry = ctx.get('workspaceRegistry') as { unarchiveSession?(id: SessionId): Promise<void> } | undefined
  if (typeof registry?.unarchiveSession === 'function') {
    await registry.unarchiveSession(sessionId)
    return
  }
  const workspace = ctx.storageDomain.get('workspace')
  if (workspace === undefined) return
  const state = workspace.global.get() as { archivedSessionIds: string[] }
  if (!state.archivedSessionIds.includes(sessionId)) return
  const next = {
    ...state,
    archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId),
  }
  await workspace.global.set(next)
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
async function applyThresholdToLiveAgents(
  ctx: Context,
  ratio: number,
): Promise<{ agents: number; applied: number }> {
  const outcome = { agents: 0, applied: 0 }
  try {
    const presets = ctx.get('agentPresets') as
      | { serviceFor?(agent: { ctx: Context }, name: string): unknown }
      | undefined
    if (presets?.serviceFor === undefined) return outcome
    const headers = (await ctx.sessionPersistence.list()).map(compatHeader)
    for (const header of headers) {
      const agent = ctx.agents.get(header.id)
      if (agent === undefined) continue
      outcome.agents += 1
      if (setEngineThreshold(presets.serviceFor(agent, 'compaction'), ratio)) {
        outcome.applied += 1
      }
    }
  } catch (error) {
    ctx.logger.warn('[dsh-session-manager] live-agent threshold update failed:', error)
  }
  return outcome
}

/** Current ratio of the first open engine, for reporting what really applies. */
async function liveEngineRatio(ctx: Context): Promise<number | undefined> {
  try {
    const presets = ctx.get('agentPresets') as
      | { serviceFor?(agent: { ctx: Context }, name: string): unknown }
      | undefined
    if (presets?.serviceFor === undefined) return undefined
    const headers = (await ctx.sessionPersistence.list()).map(compatHeader)
    for (const header of headers) {
      const agent = ctx.agents.get(header.id)
      if (agent === undefined) continue
      const engine = presets.serviceFor(agent, 'compaction') as CompactionEngine | undefined
      const ratio = engine?.config?.thresholdRatio
      if (typeof ratio === 'number') return ratio
    }
  } catch {
    /* reporting is best effort */
  }
  return undefined
}

export function setup(ctx: Context): Promise<() => Promise<void>> {
  return ctx.storageDomain.open(trashDomainSpec).then((trash) => {
    // The fiber can be disposed (dependency restart) while the domain opens.
    if ((ctx as unknown as { fiber?: { uid: unknown } }).fiber?.uid === null) {
      void trash.close()
      return async () => {}
    }
    const getEntries = (): TrashEntry[] => (trash.global.get() as { entries: TrashEntry[] }).entries
    const setEntries = (entries: TrashEntry[]): Promise<void> => {
      const current = trash.global.get() as { entries: TrashEntry[]; thresholdRatio?: number }
      return trash.global.set({ ...current, entries }).catch((error) => {
        ctx.logger.warn('[dsh-session-manager] trash persist failed:', error)
        throw error
      })
    }

    let mutationTail: Promise<void> = Promise.resolve()
    const withMutationLock = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = mutationTail.then(operation, operation)
      mutationTail = result.then(() => undefined, () => undefined)
      return result
    }

    // The user-set compaction threshold, persisted in this plugin's storage
    // domain. Loaded at startup; updated on save. It applies to EVERY session
    // regardless of agent preset: each step-boundary enforcement below forces
    // the running engine's config to this value.
    let configuredThreshold: number | null = (trash.global.get() as { thresholdRatio?: number }).thresholdRatio ?? null
    const setConfiguredThreshold = async (ratio: number): Promise<void> => {
      const current = trash.global.get() as { entries: TrashEntry[]; thresholdRatio?: number }
      await trash.global.set({ ...current, thresholdRatio: ratio }).catch((error) => {
        ctx.logger.warn('[dsh-session-manager] threshold persist failed:', error)
        throw error
      })
      configuredThreshold = ratio
    }

    // Enforce the configured threshold on every session's compaction engine
    // at each step boundary, whatever preset the session uses. The engine
    // reads `this.config` per decision, so the assignment is enough. Silent
    // and cheap (one comparison); never blocks the step.
    {
      const presets = ctx.get('agentPresets') as
        | { serviceFor?(agent: { ctx: Context }, name: string): unknown }
        | undefined
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        try {
          if (configuredThreshold !== null && presets?.serviceFor !== undefined) {
            setEngineThreshold(presets.serviceFor(agent, 'compaction'), configuredThreshold)
          }
        } catch {
          // Never let enforcement break a step.
        }
        return next()
      }, { prepend: true })
    }

    // POST /dsh-session-manager/delete — soft delete into the trash.
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/delete`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return respond(res, 405, { ok: false, error: 'method-not-allowed' })
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          return respond(res, 400, { ok: false, error: 'bad-request' })
        }
        const id = parseSessionId(body)
        if (id === undefined) return respond(res, 400, { ok: false, error: 'invalid-session-id' })

        try {
          await withMutationLock(async () => {
            const agent = ctx.agents.get(id)
            if (agent?.status === 'running') {
              respond(res, 409, { ok: false, error: 'session-live' })
              return
            }

            // Refuse BEFORE archiving or moving anything when the trash is at
            // capacity. Never evict (and silently destroy) an existing item —
            // least of all one this same batch just moved into the trash.
            const entries = getEntries()
            const existingIndex = entries.findIndex((entry) => entry.sessionId === id)
            if (existingIndex < 0 && entries.length >= TRASH_LIMIT) {
              ctx.logger.info?.(`[dsh-session-manager] delete ${id} refused: trash full (${entries.length}/${TRASH_LIMIT})`)
              respond(res, 409, { ok: false, error: 'trash-full', limit: TRASH_LIMIT })
              return
            }

            const trashPath = trashSessionDir(id)
            const { meta, dir: resolvedDir } = await findStoredSession(ctx, id)
            let originalPath = (existingIndex >= 0 ? entries[existingIndex]?.originalPath : undefined) ?? resolvedDir
            const live = agent !== undefined
            const trashHasCopy = existsSync(trashPath)
            // Check the same on-disk path /restore would use (entry.originalPath
            // when already tracked), not only what sessionPersistence.list() sees.
            const origExists = originalPath !== undefined && existsSync(originalPath)

            // Re-delete safety inside the mutation lock, BEFORE any archive or
            // move — never rm an existing trash copy to make room:
            // - Both a trash copy and an original directory exist -> 409.
            // - Only an already-tracked trash copy exists -> idempotent 200.
            if (trashHasCopy && origExists) {
              ctx.logger.info?.(`[dsh-session-manager] delete ${id} refused: both trash copy and original path exist`)
              respond(res, 409, { ok: false, error: 'trash-path-conflict' })
              return
            }
            if (trashHasCopy && !origExists) {
              if (existingIndex >= 0) {
                respond(res, 200, { ok: true })
                return
              }
              // Untracked leftover directory on disk (no trash entry): never adopt or rm it.
              respond(res, 409, { ok: false, error: 'trash-path-conflict' })
              return
            }

            const workspace = ctx.storageDomain.get('workspace')
            const wasArchived = workspace !== undefined
              && (workspace.global.get() as { archivedSessionIds: string[] }).archivedSessionIds.includes(id)
            let archiveStarted = false
            let artifactMoved = false
            let failureCode = 'delete-failed'

            try {
              failureCode = 'archive-failed'
              try {
                await workspaceRegistry(ctx).archiveSession(id)
              } catch (archiveError) {
                if (isSessionActiveError(archiveError)) {
                  respond(res, 409, { ok: false, error: 'session-live' })
                  return
                }
                throw archiveError
              }
              archiveStarted = true
              failureCode = 'delete-failed'

              if (!live && resolvedDir !== undefined && existsSync(resolvedDir)) {
                await mkdir(trashRoot(), { recursive: true })
                await rename(resolvedDir, trashPath)
                originalPath = resolvedDir
                artifactMoved = true
                ctx.logger.debug(`[dsh-session-manager] moved ${id} artifact to trash`)
              }

              let next: TrashEntry[]
              if (existingIndex >= 0) {
                next = entries.map((entry, index) => index === existingIndex
                  ? { ...entry, cwd: entry.cwd ?? meta?.cwd, originalPath: entry.originalPath ?? originalPath, deletedAt: Date.now() }
                  : entry)
              } else {
                next = [...entries, { sessionId: id, cwd: meta?.cwd, originalPath, deletedAt: Date.now() }]
              }
              await setEntries(next)

              respond(res, 200, { ok: true })
            } catch (error) {
              if (artifactMoved && originalPath !== undefined && existsSync(trashPath) && !existsSync(originalPath)) {
                try {
                  await mkdir(dirname(originalPath), { recursive: true })
                  await rename(trashPath, originalPath)
                } catch (rollbackError) {
                  ctx.logger.warn(`[dsh-session-manager] artifact rollback failed for ${id}:`, rollbackError)
                }
              }
              if (archiveStarted && !wasArchived) {
                try {
                  await unarchive(ctx, id)
                } catch (rollbackError) {
                  ctx.logger.warn(`[dsh-session-manager] archive rollback failed for ${id}:`, rollbackError)
                }
              }
              ctx.logger.warn(`[dsh-session-manager] ${failureCode} for ${id}:`, error)
              respond(res, 500, { ok: false, error: failureCode })
            }
          })
        } catch (error) {
          ctx.logger.warn('[dsh-session-manager] delete failed:', error)
          respond(res, 500, { ok: false, error: 'delete-failed' })
        }
      },
    })

    // POST /dsh-session-manager/restore — move the artifact back and unarchive.
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/restore`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return respond(res, 405, { ok: false, error: 'method-not-allowed' })
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          return respond(res, 400, { ok: false, error: 'bad-request' })
        }
        const id = parseSessionId(body)
        if (id === undefined) return respond(res, 400, { ok: false, error: 'invalid-session-id' })
        const resolution = (body as { resolution?: unknown } | null)?.resolution

        try {
          await withMutationLock(async () => {
            const entries = getEntries()
            const entry = entries.find((candidate) => candidate.sessionId === id)

            // No trash entry: this is an archived-but-present session being
            // restored from the "已归档" group. Just un-archive it.
            if (entry === undefined) {
              const { meta } = await findStoredSession(ctx, id)
              const agent = ctx.agents.get(id)
              if (meta === undefined && agent === undefined) {
                return respond(res, 404, { ok: false, error: 'trash-entry-not-found' })
              }
              await unarchive(ctx, id)
              ctx.logger.debug(`[dsh-session-manager] restore ${id}: no trash entry, un-archived only`)
              return respond(res, 200, { ok: true })
            }

            // Move the artifact back only when the trash actually holds one; a
            // live session's artifact was never moved, so nothing to do here.
            const from = trashSessionDir(id)
            if (existsSync(from)) {
              if (entry.originalPath === undefined) {
                ctx.logger.warn(`[dsh-session-manager] restore ${id}: artifact exists in trash but entry has no original path`)
                return respond(res, 500, { ok: false, error: 'no-original-path' })
              }
              if (existsSync(entry.originalPath)) {
                // Conflict: both the trash copy and an existing directory at the
                // original location hold data. By default refuse with 409 and
                // touch neither copy, nor the trash entry / archive state.
                if (resolution === 'keep-existing') {
                  await rm(from, { recursive: true, force: true })
                  ctx.logger.debug(`[dsh-session-manager] restore ${id}: explicitly discarded trash copy (keep-existing)`)
                } else if (resolution === 'keep-trash') {
                  await rm(entry.originalPath, { recursive: true, force: true })
                  await mkdir(dirname(entry.originalPath), { recursive: true })
                  await rename(from, entry.originalPath)
                  ctx.logger.debug(`[dsh-session-manager] restore ${id}: explicitly replaced original path with trash copy`)
                } else {
                  ctx.logger.info?.(`[dsh-session-manager] restore ${id} conflict: original path exists, refusing to discard either copy`)
                  respond(res, 409, { ok: false, error: 'restore-conflict' })
                  return
                }
              } else {
                await mkdir(dirname(entry.originalPath), { recursive: true })
                await rename(from, entry.originalPath)
                ctx.logger.debug(`[dsh-session-manager] restored ${id} artifact from trash`)
              }
            } else {
              ctx.logger.debug(`[dsh-session-manager] restore ${id}: no artifact in trash (live or blank session)`)
            }

            // Only now — artifact safely back — un-archive and drop the entry.
            await unarchive(ctx, id)
            await setEntries(entries.filter((candidate) => candidate.sessionId !== id))
            respond(res, 200, { ok: true })
          })
        } catch (error) {
          ctx.logger.warn('[dsh-session-manager] restore failed:', error)
          respond(res, 500, { ok: false, error: 'restore-failed' })
        }
      },
    })

    // POST /dsh-session-manager/purge — permanently delete a trash entry.
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/purge`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return respond(res, 405, { ok: false, error: 'method-not-allowed' })
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          return respond(res, 400, { ok: false, error: 'bad-request' })
        }
        const id = parseSessionId(body)
        if (id === undefined) return respond(res, 400, { ok: false, error: 'invalid-session-id' })

        try {
          await withMutationLock(async () => {
            const entries = getEntries()
            const entry = entries.find((candidate) => candidate.sessionId === id)
            if (entry === undefined) {
              respond(res, 404, { ok: false, error: 'trash-entry-not-found' })
              return
            }

            const from = trashSessionDir(id)
            if (existsSync(from) && entry.originalPath !== undefined && existsSync(entry.originalPath)) {
              // Conflict state (both copies on disk): purging this trash entry
              // discards ONLY the trash copy and unarchives the surviving
              // original directory. Never run backend deletion or rm on
              // `originalPath`, which holds a different set of files.
              await unarchive(ctx, id)
              await rm(from, { recursive: true, force: true })
              await setEntries(entries.filter((candidate) => candidate.sessionId !== id))
              respond(res, 200, { ok: true, keptOriginal: true })
              return
            }

            // Prefer the official permanent-delete flow: it stops/releases the
            // session, takes write-lock reservations, removes stored history,
            // cleans workspace/archive/pin sets, and broadcasts session-deleted.
            const registry = ctx.get('workspaceRegistry') as { deleteSession?(id: SessionId): Promise<unknown> } | undefined
            if (typeof registry?.deleteSession === 'function') {
              try {
                await registry.deleteSession(id)
              } catch (error) {
                // A trashed session's artifact was moved away from the store; a
                // definite miss from the backend/registry is fine to clean below.
                if (!isUnknownSessionError(error)) {
                  ctx.logger.warn(`[dsh-session-manager] permanent delete failed for ${id}:`, error)
                  const status = isSessionActiveError(error) || isDeleteOriginError(error) ? 409 : 500
                  return respond(res, status, { ok: false, error: refusalErrorCode(error) })
                }
                await unarchive(ctx, id).catch(() => {})
              }
            } else {
              await unarchive(ctx, id)
            }

            // Remove the artifact: from the trash, plus any leftover original
            // location only when no live agent owns it.
            await rm(trashSessionDir(id), { recursive: true, force: true })
            if (entry.originalPath !== undefined && ctx.agents.get(id) === undefined) {
              await rm(entry.originalPath, { recursive: true, force: true })
            }
            await setEntries(entries.filter((candidate) => candidate.sessionId !== id))
            respond(res, 200, { ok: true })
          })
        } catch (error) {
          ctx.logger.warn('[dsh-session-manager] purge failed:', error)
          respond(res, 500, { ok: false, error: 'purge-failed' })
        }
      },
    })

    // POST /dsh-session-manager/pause — stop a running session's current turn.
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/pause`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return respond(res, 405, { ok: false, error: 'method-not-allowed' })
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          return respond(res, 400, { ok: false, error: 'bad-request' })
        }
        const id = parseSessionId(body)
        if (id === undefined) return respond(res, 400, { ok: false, error: 'invalid-session-id' })

        try {
          const agent = ctx.agents.get(id)
          if (agent === undefined) {
            return respond(res, 404, { ok: false, error: 'agent-not-found' })
          }
          agent.cancel({ kind: 'user' })
          respond(res, 200, { ok: true })
        } catch (error) {
          ctx.logger.warn('[dsh-session-manager] pause failed:', error)
          respond(res, 500, { ok: false, error: 'pause-failed' })
        }
      },
    })

    // POST /dsh-session-manager/stats — minimal event list for the client stats
    // fold (the official session.history RPC no longer exists in DSH 0.2.0).
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/stats`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return respond(res, 405, { ok: false, error: 'method-not-allowed' })
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          return respond(res, 400, { ok: false, error: 'bad-request' })
        }
        const id = parseSessionId(body)
        if (id === undefined) return respond(res, 400, { ok: false, error: 'invalid-session-id' })
        try {
          const handle = await ctx.sessionPersistence.open(id, 'read')
          try {
            const { events } = await handle.read()
            const wanted = new Set(['turn/start', 'user/message', 'assistant/message', 'tool/call'])
            const entries = events
              .filter((event) => wanted.has(event.type))
              .slice(-STATS_EVENT_LIMIT)
              .map((event) => ({
                type: event.type,
                time: event.time,
                name: event.type === 'tool/call' ? (event.data as { name?: string }).name : undefined,
              }))
            respond(res, 200, { ok: true, entries })
          } finally {
            await handle.close()
          }
        } catch (error) {
          ctx.logger.warn('[dsh-session-manager] stats failed:', error)
          respond(res, 500, { ok: false, error: 'stats-failed' })
        }
      },
    })

    // GET /dsh-session-manager/trash — list trash entries.
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/trash`,
      handler: async (_req, res) => {
        try {
          respond(res, 200, { ok: true, entries: getEntries(), limit: TRASH_LIMIT })
        } catch (error) {
          ctx.logger.warn('[dsh-session-manager] trash list failed:', error)
          respond(res, 500, { ok: false, error: 'trash-list-failed' })
        }
      },
    })

    // GET/POST /dsh-session-manager/compaction-threshold — read or update the
    // user-set threshold. The value is persisted in this plugin's storage
    // domain, applied to every open engine immediately, and enforced on EVERY
    // session's engine at each step boundary (survives restarts and preset files
    // staying read-only).
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/compaction-threshold`,
      handler: async (req, res) => {
        if (req.method === 'GET') {
          // Storage is authoritative once set; before the first save, fall back
          // to a live engine ratio, then the default preset's YAML document.
          let ratio = configuredThreshold
          if (ratio === null) {
            ratio = (await liveEngineRatio(ctx)) ?? null
          }
          if (ratio === null) {
            try {
              const presets = ctx.get('agentPresets') as
                | { readDocument?(id: string): Promise<{ content?: unknown }> }
                | undefined
              if (presets?.readDocument !== undefined) {
                const doc = await presets.readDocument(defaultPresetName(ctx))
                if (typeof doc?.content === 'string') ratio = parsePresetRatio(doc.content) ?? null
              }
            } catch {
              // Fall back to the engine default below.
            }
          }
          if (ratio === null) ratio = DEFAULT_COMPACTION_RATIO
          respond(res, 200, { ok: true, ratio, live: await liveEngineRatio(ctx) })
          return
        }
        if (req.method !== 'POST') return respond(res, 405, { ok: false, error: 'method-not-allowed' })
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          return respond(res, 400, { ok: false, error: 'bad-request' })
        }
        const ratio = (body as { ratio?: unknown } | null)?.ratio
        // Keep a safe band inside the engine's supported pressure ratios.
        if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0.17 || ratio > 0.9) {
          return respond(res, 400, { ok: false, error: 'invalid-ratio' })
        }
        try {
          await withMutationLock(async () => {
            await setConfiguredThreshold(ratio)
            const applied = await applyThresholdToLiveAgents(ctx, ratio)
            respond(res, 200, { ok: true, ...applied, live: await liveEngineRatio(ctx) })
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn('[dsh-session-manager] compaction-threshold update failed:', error)
          respond(res, 500, { ok: false, error: message })
        }
      },
    })

    // POST /dsh-session-manager/open-folder — reveal a session's log directory
    // in the system file manager.
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/open-folder`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return respond(res, 405, { ok: false, error: 'method-not-allowed' })
        let body: unknown
        try {
          body = await readJsonBody(req)
        } catch {
          return respond(res, 400, { ok: false, error: 'bad-request' })
        }
        const id = parseSessionId(body)
        if (id === undefined) return respond(res, 400, { ok: false, error: 'invalid-session-id' })

        try {
          // Prefer the live artifact location; fall back to the trash entry.
          let dir: string | undefined
          dir = (await findStoredSession(ctx, id)).dir
          if (dir === undefined || !existsSync(dir)) {
            const entry = getEntries().find((candidate) => candidate.sessionId === id)
            if (entry?.originalPath !== undefined && existsSync(entry.originalPath)) {
              dir = entry.originalPath
            }
          }
          if (dir === undefined || !existsSync(dir)) {
            return respond(res, 404, { ok: false, error: 'folder-not-found' })
          }
          await openFolder(dir)
          respond(res, 200, { ok: true })
        } catch (error) {
          ctx.logger.warn('[dsh-session-manager] open-folder failed:', error)
          respond(res, 500, { ok: false, error: 'open-folder-failed' })
        }
      },
    })

    return () => trash.close()
  })
}

export function apply(ctx: Context): void {
  ctx.inject(SCOPED_SERVICES, (scoped: Context) => {
    const ready = setup(scoped)
    scoped.effect(() => () => ready.then((dispose) => dispose()).catch(() => {}), 'dsh-session-manager')
  })
}
