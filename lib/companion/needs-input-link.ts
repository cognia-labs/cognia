/**
 * The deep links a needs-input push carries, and the phone's reading of them.
 *
 * The Host writes them (`needs-input-notifier.ts`) and the phone opens them, so
 * both halves live here, away from the publisher: the phone's boot bundle has no
 * use for the Host's event publisher or its attachment registry.
 */

const REMOTE_SESSIONS_PATH = "/remote-sessions"
const CHAT_PATH = "/"

/** Deep link that opens the session and the specific pending decision. */
export function needsInputHref(sessionId: string, requestId: string): string {
  const params = new URLSearchParams({ session: sessionId, decision: requestId })
  return `${REMOTE_SESSIONS_PATH}?${params.toString()}`
}

/** Deep link that opens the chat session for a pending external-agent decision. */
export function externalNeedsInputHref(
  sessionId: string,
  decisionId: string,
  runId?: string
): string {
  const params = new URLSearchParams({ session: sessionId, decision: decisionId })
  if (runId) params.set("run", runId)
  return `${CHAT_PATH}?${params.toString()}`
}

/**
 * The page a tapped needs-input push opens, or null when the push is not one.
 *
 * A push payload is data from outside the app. The link is honoured only when
 * it names one of the two pages that answer a decision and the same session and
 * request the payload names, and it is rebuilt from those ids, so nothing else
 * in it reaches the router.
 */
export function needsInputTapHref(data: Record<string, unknown> | undefined): string | null {
  const { sessionId, requestId, href } = data ?? {}
  if (typeof sessionId !== "string" || !sessionId) return null
  if (typeof requestId !== "string" || !requestId) return null
  if (typeof href !== "string") return null
  const [path, query = ""] = href.split("?", 2)
  const params = new URLSearchParams(query)
  if (params.get("session") !== sessionId || params.get("decision") !== requestId) return null
  if (path === REMOTE_SESSIONS_PATH) return needsInputHref(sessionId, requestId)
  if (path === CHAT_PATH) {
    return externalNeedsInputHref(sessionId, requestId, params.get("run") || undefined)
  }
  return null
}
