/**
 * Kernel-level notification when a Host-executed external-harness turn ends
 * (either an interactive `remote-run-service` turn or a Host Brain automated
 * background-delivery turn).
 *
 * Lives inside `lib/ai/agent/external/` (kernel) so `remote-run-service.ts`
 * can publish without importing feature modules, and `lib/background-tasks/`
 * (`runtime-brain.ts`) can subscribe to drain queued ADR-0249 results once
 * the session settles.
 */

type ExternalTurnEndListener = (sessionId: string) => void

const listeners = new Set<ExternalTurnEndListener>()

/** Subscribe to Host-side external turn completions. Returns an unsubscribe. */
export function onHostExternalTurnEnded(listener: ExternalTurnEndListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Notify subscribers that an external turn for `sessionId` has settled. */
export function emitHostExternalTurnEnded(sessionId: string): void {
  if (!sessionId) return
  for (const listener of [...listeners]) {
    try {
      listener(sessionId)
    } catch {
      // A failing observer never disrupts turn teardown.
    }
  }
}

/** Test-only: clear all listeners. */
export function __resetHostExternalTurnListenersForTesting(): void {
  listeners.clear()
}
