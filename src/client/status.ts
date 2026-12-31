/** Row status-dot projection shared by the manager and drawer. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client'

/** Official status-dot state for a row: running ring outranks, then the
 * MANUAL unread mark (blue, ours), then the official amber pending-user
 * interaction, then the green done reminder. Mirrors the sidebar dots. */
export type RowStatusDot = 'ongoing' | 'blue' | 'amber' | 'green' | null

/** DSH 0.4 moved pending/completion reminders out of the session summary. */
export type OfficialRowStatus = Pick<SessionStatus, 'running' | 'pendingInteraction' | 'completionUnread'>

export function rowStatusDot(
  session: { running?: boolean; pendingInteraction?: unknown; completed?: boolean },
  manuallyUnread: boolean,
  official?: OfficialRowStatus,
): RowStatusDot {
  if (official?.running === true || session.running === true) return 'ongoing'
  if (manuallyUnread) return 'blue'
  const pending = official !== undefined ? official.pendingInteraction : session.pendingInteraction
  if (pending !== undefined) return 'amber'
  const completed = official !== undefined ? official.completionUnread : session.completed
  if (completed === true) return 'green'
  return null
}

/** Legacy hosts (DSH < 0.4): drop the manager's private notification marker. */
export function dismissLegacyOfficialDot(
  sessions: unknown,
  sessionId: string,
  dotStatus: 'amber' | 'green',
): void {
  try {
    const manager = (sessions as {
      manager?: {
        completedNotifications?: Set<string>
        pendingInteractions?: Map<string, unknown>
        notifier?: { markDirty(): void }
      }
    }).manager
    const changed = dotStatus === 'green'
      ? (manager?.completedNotifications?.delete(sessionId) ?? false)
      : (manager?.pendingInteractions?.delete(sessionId) ?? false)
    if (changed) manager?.notifier?.markDirty()
  } catch {
    // Best-effort; the next list refresh re-baselines.
  }
}

export const EMPTY_SESSION_STATUS: ReadonlyMap<SessionId, SessionStatus> = new Map()
