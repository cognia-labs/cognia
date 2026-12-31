/**
 * Whether the end of the agent process ended what `sessionId` was doing. A turn
 * that still waits for the next process was not lost: the Host names those.
 */
export function endedWithSidecar(
  event: { type: string; waitingSessionIds?: readonly string[] },
  sessionId: string
): boolean {
  return event.type === "sidecar_exited" && !event.waitingSessionIds?.includes(sessionId)
}
