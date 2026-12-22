import { loggers } from "@cognia/logging"

const logger = loggers.plugin.child("cancellable-invoke")

/**
 * Call a native command that accepts an `execution` id, so aborting `signal`
 * ends that one call.
 *
 * The cancel is a second call of the same command with the same arguments and
 * id. The caller settles with the abort reason at once: the native side may
 * need longer, because a handler that cannot be interrupted runs to its end.
 */
export async function invokeCancellable<T>(
  send: (args: Record<string, unknown>) => Promise<T>,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) return send(args)
  signal.throwIfAborted()
  const id = crypto.randomUUID()
  let onAbort = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      send({ ...args, execution: { id, cancel: true } }).catch((error: unknown) =>
        logger.warn("Cancelling a native plugin call failed", { error: String(error) })
      )
      reject(signal.reason)
    }
  })
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    return await Promise.race([send({ ...args, execution: { id } }), aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}
