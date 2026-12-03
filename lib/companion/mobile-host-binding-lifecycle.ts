export interface MobileHostBindingController {
  start(): Promise<void>
  stop(): Promise<void>
}

interface PendingRestart {
  controller: MobileHostBindingController
  promise: Promise<void>
}

let activeController: MobileHostBindingController | null = null
let pendingRestart: PendingRestart | null = null

/** Register the mounted Mobile provider as the owner of Host-bound services. */
export function registerMobileHostBindingController(
  controller: MobileHostBindingController
): () => void {
  activeController = controller
  return () => {
    if (activeController === controller) activeController = null
  }
}

/**
 * Restart all Host-scoped subscriptions as one awaitable operation.
 *
 * Concurrent config events and target transitions for the same controller
 * share one restart. A restart owned by a controller that has since been
 * replaced is never handed to the new one: the new controller's restart runs
 * after the old one settles, so a provider remounted for another Host always
 * gets its own start instead of borrowing a promise whose start was skipped.
 */
export function restartMobileHostBindings(): Promise<void> {
  const controller = activeController
  if (!controller) return Promise.resolve()
  if (pendingRestart?.controller === controller) return pendingRestart.promise

  const run = async () => {
    if (activeController !== controller) return
    await controller.stop()
    if (activeController === controller) await controller.start()
  }
  // Nothing in flight: tear down now. Another controller's restart in
  // flight: wait for it to settle (success or not) before taking over.
  const restart = pendingRestart ? pendingRestart.promise.catch(() => undefined).then(run) : run()
  const entry: PendingRestart = {
    controller,
    promise: restart.finally(() => {
      if (pendingRestart === entry) pendingRestart = null
    }),
  }
  pendingRestart = entry
  return entry.promise
}
