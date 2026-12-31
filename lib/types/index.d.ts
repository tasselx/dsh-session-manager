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
 *     domain; when the trash exceeds the limit, the oldest entries are
 *     purged for good.
 *
 * Restore flow:
 *  1. Find the trash entry; move the artifact back to its original path.
 *  2. Remove the session id from the workspace archive set through the
 *     workspace domain (the official broadcast refreshes every client).
 *  3. Drop the trash entry.
 *
 * Purge flow: remove the artifact directory and the trash entry.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { z } from 'zod';
export declare const name = "dsh-session-manager";
/**
 * Services are injected through a scoped `ctx.inject` in `apply` instead: in
 * DSH 0.2.0 a plugin-level `webServer` injection is dropped again right after
 * mount and the plugin is never re-applied.
 */
export declare const inject: string[];
type StoredHeader = {
    id: SessionId;
    cwd?: string;
};
/**
 * Resolve a session's on-disk artifact. DSH 0.4 snapshots include an official
 * location ({ path }); DSH 0.2/0.3 only expose the private locate().
 * Backends without per-session artifacts (e.g. SQLite) return undefined.
 */
export declare function locateSession(ctx: Context, item: unknown, meta?: StoredHeader): {
    path: string;
} | undefined;
/** Maximum trash entries kept; the oldest overflow is purged automatically. */
export declare const TRASH_LIMIT = 10;
export declare function openFolderCommand(platform: NodeJS.Platform): string;
declare const trashEntrySchema: z.ZodObject<{
    sessionId: z.ZodString;
    cwd: z.ZodOptional<z.ZodString>;
    originalPath: z.ZodOptional<z.ZodString>;
    deletedAt: z.ZodNumber;
}, z.core.$strip>;
export type TrashEntry = z.infer<typeof trashEntrySchema>;
/**
 * Read the default preset's configured threshold. DSH 0.2/0.3 expose a user
 * composition file through resolve(). DSH 0.4 resolves presets to metadata
 * without a path; its official readDocument() returns the declared child
 * plugin list as entry-list YAML, which carries the same compaction-basic
 * block (read-only view).
 */
export declare function readDefaultPresetRatio(ctx: Context): Promise<number | undefined>;
/**
 * Archive through the registry's public API. DSH 0.4 refuses while background
 * activity providers still report work; deletion is explicit and the route
 * already rejects a running turn, so ask the registry to stop leftover work.
 */
export declare function archiveSessionInRegistry(ctx: Context, sessionId: SessionId): Promise<void>;
/** Remove one session id from the workspace archive set. */
export declare function unarchive(ctx: Context, sessionId: SessionId): Promise<void>;
/**
 * Permanently remove a trashed session's durable backing data. When soft
 * deletion moved a file artifact, purge that directory; otherwise (DSH 0.4
 * SQLite backend, or a session that had no artifact) ask the registry's
 * durable delete to remove the stored session. Finally clear the archive
 * marker so the id does not linger in the archived set.
 */
export declare function purgeSessionRecord(ctx: Context, sessionId: SessionId, entry: Pick<TrashEntry, 'originalPath'>): Promise<void>;
/**
 * Force a compaction engine's threshold. DSH 0.4 deep-freezes the resolved
 * config object, so assigning a field throws (the old path failed silently in
 * strict mode). The engine still reads this.config at every decision, so
 * replacing the config reference on the engine instance works for both the
 * mutable 0.2/0.3 shape and the frozen 0.4 shape.
 */
export declare function setEngineThreshold(engine: {
    config?: {
        thresholdRatio?: unknown;
    };
} | undefined, ratio: number): boolean;
export declare function apply(ctx: Context): void;
export {};
//# sourceMappingURL=index.d.ts.map