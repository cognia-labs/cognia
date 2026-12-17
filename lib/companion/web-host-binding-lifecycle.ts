interface PendingRestart {
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
  timer?: ReturnType<typeof setTimeout>
}

let pendingRestart: PendingRestart | undefined
const NOT_MOUNTED_ERROR = "The Web Host binding provider is not mounted."
const DEFAULT_RESTART_TIMEOUT_MS = 15_000

let activeOwner: symbol | null = null

export function registerWebHostBindingOwner(): () => void {
  const owner = Symbol("web-host-binding-owner")
  activeOwner = owner
  return () => {
    if (activeOwner !== owner) return
    activeOwner = null
    notifyWebHostBindingsFailed(new Error(NOT_MOUNTED_ERROR))
  }
}

/** Request the mounted Web provider to rebuild Host-scoped subscriptions. */
export function restartWebHostBindings(options: { timeoutMs?: number } = {}): Promise<void> {
  if (!activeOwner) {
    return Promise.reject(new Error(NOT_MOUNTED_ERROR))
  }
  if (pendingRestart) return pendingRestart.promise
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  const entry: PendingRestart = { promise, resolve, reject }
  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    entry.timer = setTimeout(() => {
      if (pendingRestart === entry) {
        pendingRestart = undefined
        reject(new Error(`Web Host binding restart timed out after ${timeoutMs} ms.`))
      }
    }, timeoutMs)
  }
  pendingRestart = entry
  window.dispatchEvent(new Event("cognia:companion-config-changed"))
  return promise
}

/** Complete the transition only after the new Web Host listeners are bound. */
export function notifyWebHostBindingsReady(): void {
  const pending = pendingRestart
  pendingRestart = undefined
  if (pending?.timer !== undefined) clearTimeout(pending.timer)
  pending?.resolve()
}

/** Fail activation when the Web provider cannot bind the selected Host. */
export function notifyWebHostBindingsFailed(error: unknown): void {
  const pending = pendingRestart
  pendingRestart = undefined
  if (pending?.timer !== undefined) clearTimeout(pending.timer)
  pending?.reject(error)
}
