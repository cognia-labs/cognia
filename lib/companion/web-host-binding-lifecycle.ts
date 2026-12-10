let pendingRestart:
  | {
      promise: Promise<void>
      resolve: () => void
      reject: (error: unknown) => void
    }
  | undefined
const NOT_MOUNTED_ERROR = "The Web Host binding provider is not mounted."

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
export function restartWebHostBindings(): Promise<void> {
  if (!activeOwner) {
    return Promise.reject(new Error(NOT_MOUNTED_ERROR))
  }
  if (pendingRestart) return pendingRestart.promise
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  pendingRestart = { promise, resolve, reject }
  window.dispatchEvent(new Event("cognia:companion-config-changed"))
  return promise
}

/** Complete the transition only after the new Web Host listeners are bound. */
export function notifyWebHostBindingsReady(): void {
  const pending = pendingRestart
  pendingRestart = undefined
  pending?.resolve()
}

/** Fail activation when the Web provider cannot bind the selected Host. */
export function notifyWebHostBindingsFailed(error: unknown): void {
  const pending = pendingRestart
  pendingRestart = undefined
  pending?.reject(error)
}
