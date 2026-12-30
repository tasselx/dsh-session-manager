/** Type-only faces shared by the DSH client adapters and panel components. */
import type { SlotCore, SlotMap } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types';
import type { SessionListState as ControllerSessionListState, SessionSummary as ControllerSessionSummary } from '@deepseek-ai/dsh-api-session-controller/client';
import type { IWorkspaces as ControllerIWorkspaces, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client';
export type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client';
export type SessionSummary = ControllerSessionSummary & {
    /** These row fields moved out of the session catalog in newer DSH. */
    pendingInteraction?: unknown;
    completed?: boolean;
};
export type SessionListState = Omit<ControllerSessionListState, 'byId'> & {
    byId: Record<SessionId, SessionSummary>;
};
/** Host service face before the compatibility adapter supplies navigation. */
export interface SessionStoreService {
    list: {
        getSnapshot(): SessionListState;
        subscribe(listener: () => void): () => void;
    };
    open?(sessionId: SessionId): void;
    refresh?(): Promise<unknown>;
}
/** The proxy adds open() through uiWorkspace when the host no longer has it. */
export interface ISessions extends SessionStoreService {
    open(sessionId: SessionId): void;
}
export type IWorkspaces = Pick<ControllerIWorkspaces, 'list' | 'insertBefore' | 'rename' | 'delete'>;
export type WorkspaceListState = ReturnType<IWorkspaces['list']['getSnapshot']>;
/** Keep the canonical typed slot registration contract. */
export interface SlotRegistry {
    register: SlotCore['register'];
    inject(key: keyof SlotMap & string, callback: () => () => void): () => void;
}
/** Statistics only read these event fields; preserve the event discriminant. */
type StatsEvent<Event extends SessionEvent = SessionEvent> = Event extends SessionEvent ? Pick<Event, 'type' | 'time' | 'data'> : never;
export interface HistoryEntry {
    event: StatsEvent;
}
export type CompatResult<T> = {
    result: {
        ok: true;
        value: T;
    } | {
        ok: false;
        error: {
            code: string;
        };
    };
};
/** Client-side facade backed by the official controllers and our host routes. */
export interface CompatApi {
    sessions: {
        history(req: {
            sessionId: SessionId;
        }): Promise<CompatResult<{
            events: readonly HistoryEntry[];
        }>>;
        fork(req: {
            sessionId: SessionId;
        }): Promise<CompatResult<{
            sessionId: SessionId;
        }>>;
    };
    workspace: {
        list(req: Record<string, never>): Promise<CompatResult<{
            items: readonly WorkspaceView[];
            archivedSessionIds: readonly SessionId[];
        }>>;
        insertBefore(req: {
            workspaceId: WorkspaceId;
            beforeWorkspaceId?: WorkspaceId;
        }): Promise<CompatResult<unknown>>;
        rename(req: {
            workspaceId: WorkspaceId;
            title: string;
        }): Promise<CompatResult<unknown>>;
        delete(req: {
            workspaceId: WorkspaceId;
        }): Promise<CompatResult<unknown>>;
    };
}
//# sourceMappingURL=compat.d.ts.map