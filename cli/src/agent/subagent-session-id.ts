/**
 * A sub-agent runs in a session of its own whose id is derived from its
 * parent's, so what it emits (MCP logs, runs) stays attributable to the
 * session that started it.
 */

/** The session id of a parent's sub-agent `id`. */
export function subagentSessionId(parentSessionId: string, id: string): string {
  return `${parentSessionId}::sub-${id}`
}

/** Whether `sessionId` is `ownerSessionId` itself or one of its sub-agents' sessions. */
export function sessionOwnedBy(sessionId: string, ownerSessionId: string): boolean {
  return sessionId === ownerSessionId || sessionId.startsWith(`${ownerSessionId}::sub-`)
}
