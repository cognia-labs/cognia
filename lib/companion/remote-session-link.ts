/**
 * Links into the phone's remote-session page (`/remote-sessions`) from its
 * other pages. The page itself reads the parameters; a notification's link is
 * built by `needs-input-link.ts`.
 */

const REMOTE_SESSIONS_PATH = "/remote-sessions"

/** One conversation on the paired Host. */
export function remoteSessionHref(sessionId: string): string {
  return `${REMOTE_SESSIONS_PATH}?${new URLSearchParams({ session: sessionId }).toString()}`
}

/** The conversation's Changes tab, on the turn of `executionRunId` when given. */
export function remoteSessionChangesHref(sessionId: string, executionRunId?: string): string {
  const params = new URLSearchParams({ session: sessionId, tab: "changes" })
  if (executionRunId) params.set("run", executionRunId)
  return `${REMOTE_SESSIONS_PATH}?${params.toString()}`
}
