/** Race work against a deadline, always releasing the timer after settlement. */
export async function raceDeadline<T>(
  work: PromiseLike<T>,
  ms: number,
  onTimeout: () => T | PromiseLike<T>,
  { ref }: { ref: boolean }
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onTimeout())
      } catch (error) {
        reject(error)
      }
    }, ms)
    if (!ref) timer.unref()
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Run `operation` unless `signal` is aborted already, and stop waiting for it
 * as soon as it is, with the signal's reason. The operation itself is not
 * stopped: give it the same signal, and put away what it may still deliver.
 */
export function abortable<T>(signal: AbortSignal, operation: () => PromiseLike<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(signal.reason)
      cleanup()
    }
    const cleanup = () => signal.removeEventListener("abort", abort)
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted()
        return operation()
      })
      .then(
        (value) => {
          cleanup()
          resolve(value)
        },
        (error) => {
          cleanup()
          reject(error)
        }
      )
  })
}
