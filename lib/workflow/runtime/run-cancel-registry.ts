/**
 * In-memory registry mapping an in-flight workflow `runId` to its
 * `AbortController`, so an out-of-band caller can abort a run it did not start.
 *
 * The production caller is the Companion API `workflow_cancel_run` RPC, routed
 * through `lib/companion/desktop-write-source.ts`: a remote device asks the
 * desktop to stop a live run. The orchestrator (`orchestrator.ts`) registers
 * its controller right after creating it and unregisters on every terminal
 * path; `requestCancelRun` aborts the controller, which the orchestrator's
 * existing `ac.signal` handling observes (it stops scheduling new steps,
 * cancels pending wakes, and finalizes the run row).
 *
 * Mirrors the module-singleton style of `wake-bus.ts` — one process-wide map,
 * no React/Zustand coupling, safe to import from any runtime module.
 */

export class WorkflowRunCancelledError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = "WorkflowRunCancelledError"
  }
}

const runControllers = new Map<string, AbortController>()

/**
 * Register a live run's abort controller. Called by the orchestrator. False
 * when this runtime already drives the run: the caller must not drive it too.
 */
export function registerRun(runId: string, controller: AbortController): boolean {
  if (runControllers.has(runId)) return false
  runControllers.set(runId, controller)
  return true
}

/** Drop a run from the registry. Called by the orchestrator on every exit. */
export function unregisterRun(runId: string): void {
  runControllers.delete(runId)
}

/**
 * Abort an in-flight run by id. Returns `true` when a live run was found and
 * signalled, `false` when no run with that id is currently executing in this
 * runtime (the caller can then fall back to a Dexie soft-cancel). The run stays
 * registered until its driver lets go of it: until then its steps may still be
 * working, and nobody else may drive it.
 */
export function requestCancelRun(runId: string, reason?: string): boolean {
  const controller = runControllers.get(runId)
  if (!controller) return false
  controller.abort(new WorkflowRunCancelledError(reason ?? "Workflow run cancelled by request"))
  return true
}

/** Whether this runtime is currently driving the run. */
export function isRunLive(runId: string): boolean {
  return runControllers.has(runId)
}

/** Test/diagnostic helper — number of live registered runs. */
export function liveRunCount(): number {
  return runControllers.size
}
