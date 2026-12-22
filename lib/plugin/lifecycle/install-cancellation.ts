/**
 * How a package change ends when its caller cancels it before the commit
 * (ADR-0258, clause 2). After the commit a cancel is not honoured any more:
 * the operation finishes and reports what became of it.
 */

/** The caller cancelled before anything on disk changed; not a failure to report. */
export class PluginInstallCancelledError extends Error {
  constructor(message = "The install was cancelled", options?: ErrorOptions) {
    super(message, options)
    this.name = "PluginInstallCancelledError"
  }
}

/** The cancellation `signal` asks for, or null while it asks for none. */
export function installCancellation(
  signal: AbortSignal | undefined
): PluginInstallCancelledError | null {
  if (!signal?.aborted) return null
  const reason: unknown = signal.reason
  return new PluginInstallCancelledError(reason instanceof Error ? reason.message : undefined, {
    cause: reason,
  })
}

export function throwIfInstallCancelled(signal: AbortSignal | undefined): void {
  const cancelled = installCancellation(signal)
  if (cancelled) throw cancelled
}
