export function isBrokenPipeError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED"
}

export interface ProcessShutdownTarget {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown
  off?(event: "SIGTERM" | "SIGINT", listener: () => void): unknown
}

export interface OutputErrorTarget {
  on(event: "error", listener: (err: unknown) => void): unknown
  off?(event: "error", listener: (err: unknown) => void): unknown
}

/**
 * Guard a stdio process's output pipe and OS termination signals so a parent
 * closing stdout early (`EPIPE` / `ERR_STREAM_DESTROYED`) never cascades into
 * `uncaughtException` + recursive stdout writes, and `SIGTERM`/`SIGINT` run
 * graceful teardown instead of hard-killing in-flight work.
 */
export function installProcessShutdownGuards({
  output,
  proc = process,
  onBrokenPipe,
  onSignal,
  onUnexpectedOutputError,
}: {
  output: OutputErrorTarget
  proc?: ProcessShutdownTarget
  onBrokenPipe: (err: unknown) => void
  onSignal: (signal: "SIGTERM" | "SIGINT") => void
  onUnexpectedOutputError?: (err: unknown) => void
}): () => void {
  const handleOutputError = (err: unknown) => {
    if (isBrokenPipeError(err)) {
      onBrokenPipe(err)
      return
    }
    onUnexpectedOutputError?.(err)
  }
  const onSigTerm = () => onSignal("SIGTERM")
  const onSigInt = () => onSignal("SIGINT")

  output.on("error", handleOutputError)
  proc.on("SIGTERM", onSigTerm)
  proc.on("SIGINT", onSigInt)

  return () => {
    output.off?.("error", handleOutputError)
    proc.off?.("SIGTERM", onSigTerm)
    proc.off?.("SIGINT", onSigInt)
  }
}
