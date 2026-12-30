/**
 * How to stop the paired-Host run a chat session is on.
 *
 * Registered before the start RPC leaves the client, or when a cold start takes
 * a run over again, so Stop reaches that run on the Host it was started on:
 * also before the agent has named a session, and after the user switched Hosts.
 */
const stops = new Map<string, () => Promise<void>>()

/** Returns the unregister, which leaves a later run's registration alone. */
export function registerPairedExternalRunStop(
  sessionId: string,
  cancel: () => Promise<void>
): () => void {
  stops.set(sessionId, cancel)
  return () => {
    if (stops.get(sessionId) === cancel) stops.delete(sessionId)
  }
}

export function pairedExternalRunStopOf(sessionId: string): (() => Promise<void>) | undefined {
  return stops.get(sessionId)
}
