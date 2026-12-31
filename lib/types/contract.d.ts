/**
 * Wire contract shared by the host routes and the web client panel.
 * Both halves only exchange JSON, so the contract is types plus route
 * constants — no runtime import crosses the boundary.
 */
/** The host route the client panel calls to delete (move to trash) one session. */
export declare const DELETE_ROUTE = "/dsh-session-manager/delete";
/** Restore one session from the trash back to its original location. */
export declare const RESTORE_ROUTE = "/dsh-session-manager/restore";
/** Permanently purge one session from the trash. */
export declare const PURGE_ROUTE = "/dsh-session-manager/purge";
/** List the current trash contents. */
export declare const TRASH_ROUTE = "/dsh-session-manager/trash";
/** Reveal a session's log directory in the system file manager. */
export declare const OPEN_FOLDER_ROUTE = "/dsh-session-manager/open-folder";
/** Stop a running session's current turn (pause). */
export declare const PAUSE_ROUTE = "/dsh-session-manager/pause";
/** Read a session's event log for the client stats fold (DSH >= 0.2.0 has no history RPC). */
export declare const STATS_ROUTE = "/dsh-session-manager/stats";
/** Write the context compaction threshold into the official compaction plugin config. */
export declare const COMPACTION_THRESHOLD_ROUTE = "/dsh-session-manager/compaction-threshold";
/** POST /dsh-session-manager/delete request body. */
export interface DeleteSessionRequest {
    sessionId: string;
}
/** POST /dsh-session-manager/restore and /purge request body. */
export interface TrashActionRequest {
    sessionId: string;
}
/** One trash entry (host-side record, mirrored to the client). */
export interface TrashEntry {
    sessionId: string;
    /** Working directory at delete time, when the session had one. */
    cwd?: string;
    /** Original on-disk artifact directory, restored into on restore. */
    originalPath?: string;
    /** Epoch ms when the session was moved to the trash. */
    deletedAt: number;
}
/** POST delete/restore/purge response body. */
export interface ActionResultResponse {
    ok: boolean;
    /** Machine-readable failure reason. */
    error?: string;
    /** Present on `trash-full` refusals: the trash capacity limit. */
    limit?: number;
}
/** GET /dsh-session-manager/trash response body. */
export interface TrashListResponse {
    ok: boolean;
    entries: TrashEntry[];
    /** Maximum entries kept; the oldest overflow is purged automatically. */
    limit: number;
}
/** Fork refusal for an open/unsettled cut (DSH 0.4 uses `session/fork-unavailable`). */
export declare function isForkUnavailableCode(code: string): boolean;
/** Fork refusal when the stored session still requires format migration. */
export declare function isForkMigrationRequiredCode(code: string): boolean;
//# sourceMappingURL=contract.d.ts.map