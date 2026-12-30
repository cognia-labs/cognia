import type { MobileRuntimeMode } from "@/lib/runtime/standalone-mode"

export interface MobileModeChange {
  accountId: string | undefined
  mode: MobileRuntimeMode
}

export interface MobileHostBindingController {
  start(change?: MobileModeChange): Promise<void>
  stop(): Promise<void>
}

interface PendingRestart {
  controller: MobileHostBindingController
  request: { started: boolean; change?: MobileModeChange }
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
export function restartMobileHostBindings(change?: MobileModeChange): Promise<void> {
  const controller = activeController
  if (!controller) return Promise.resolve()
  if (pendingRestart?.controller === controller && (!change || !pendingRestart.request.started)) {
    if (change) pendingRestart.request.change = change
    return pendingRestart.promise
  }

  const request = { started: false, change }
  const run = async () => {
    if (activeController !== controller) return
    await controller.stop()
    if (activeController !== controller) return
    request.started = true
    await controller.start(request.change)
  }
  // Nothing in flight: tear down now. Another controller's restart in
  // flight: wait for it to settle (success or not) before taking over.
  const restart = pendingRestart ? pendingRestart.promise.catch(() => undefined).then(run) : run()
  const entry: PendingRestart = {
    controller,
    request,
    promise: restart.finally(() => {
      if (pendingRestart === entry) pendingRestart = null
    }),
  }
  pendingRestart = entry
  return entry.promise
}
