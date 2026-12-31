/** Row status-dot projection shared by the manager and drawer. */
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { SessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client';
/** Official status-dot state for a row: running ring outranks, then the
 * MANUAL unread mark (blue, ours), then the official amber pending-user
 * interaction, then the green done reminder. Mirrors the sidebar dots. */
export type RowStatusDot = 'ongoing' | 'blue' | 'amber' | 'green' | null;
/** DSH 0.4 moved pending/completion reminders out of the session summary. */
export type OfficialRowStatus = Pick<SessionStatus, 'running' | 'pendingInteraction' | 'completionUnread'>;
export declare function rowStatusDot(session: {
    running?: boolean;
    pendingInteraction?: unknown;
    completed?: boolean;
}, manuallyUnread: boolean, official?: OfficialRowStatus): RowStatusDot;
/** Legacy hosts (DSH < 0.4): drop the manager's private notification marker. */
export declare function dismissLegacyOfficialDot(sessions: unknown, sessionId: string, dotStatus: 'amber' | 'green'): void;
export declare const EMPTY_SESSION_STATUS: ReadonlyMap<SessionId, SessionStatus>;
//# sourceMappingURL=status.d.ts.map