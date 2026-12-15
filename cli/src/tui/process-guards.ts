/**
 * Process-level crash guards for the TUI. A React error boundary only catches
 * throws during render/lifecycle — an error in an async callback or an unhandled
 * promise rejection escapes it entirely. Left to Node's defaults, an
 * `uncaughtException` prints a stack to stderr (smearing the Ink frame) and then
 * exits the process, and an `unhandledRejection` prints a warning.
 *
 * Installing handlers here does two things: it appends a structured crash record
 * (so the fault is durable), and — because a registered `uncaughtException`
 * listener overrides Node's default termination — it keeps the TUI alive instead
 * of dying mid-session. Best-effort resilience: the goal is to survive a stray
 * rejection, not to mask a truly fatal fault forever.
 *
 * The `ProcessLike` seam makes the wiring unit-testable without touching the real
 * `process` global.
 */
import type { CrashLogger } from "./crash-log"

type UncaughtHandler = (err: Error) => void
type RejectionHandler = (reason: unknown) => void

/** The slice of `process` we register on — injectable for tests. */
export interface ProcessLike {
  on(event: "uncaughtException", cb: UncaughtHandler): unknown
  on(event: "unhandledRejection", cb: RejectionHandler): unknown
  off(event: "uncaughtException", cb: UncaughtHandler): unknown
  off(event: "unhandledRejection", cb: RejectionHandler): unknown
}

export type CrashFaultCallback = (
  source: "uncaughtException" | "unhandledRejection",
  error: unknown
) => void

export interface CrashGuardOptions {
  /** Optional UI notification callback (e.g. dispatch error Toast, P05). */
  onFault?: CrashFaultCallback
  /** Throttle identical consecutive faults (ms). Defaults to 3000ms. */
  throttleMs?: number
  now?: () => number
}

/**
 * Register `uncaughtException` + `unhandledRejection` handlers that log via
 * `log` AND optionally surface the fault into the TUI via `opts.onFault` (P05).
 * Returns an uninstall function that removes exactly the handlers it added.
 */
export function installProcessCrashGuards(
  log: CrashLogger,
  proc: ProcessLike = process,
  opts: CrashGuardOptions = {}
): () => void {
  const throttleMs = opts.throttleMs ?? 3_000
  const now = opts.now ?? Date.now
  let lastKey = ""
  let lastAt = 0

  const notify = (source: "uncaughtException" | "unhandledRejection", err: unknown) => {
    log(source, err)
    if (!opts.onFault) return
    const msg = err instanceof Error ? err.message : String(err)
    const key = `${source}:${msg}`
    const t = now()
    if (key === lastKey && t - lastAt < throttleMs) return
    lastKey = key
    lastAt = t
    try {
      opts.onFault(source, err)
    } catch {
      // Never let a UI notification throw recursively inside a crash guard.
    }
  }

  const onUncaught: UncaughtHandler = (err) => notify("uncaughtException", err)
  const onRejection: RejectionHandler = (reason) => notify("unhandledRejection", reason)
  proc.on("uncaughtException", onUncaught)
  proc.on("unhandledRejection", onRejection)
  return () => {
    proc.off("uncaughtException", onUncaught)
    proc.off("unhandledRejection", onRejection)
  }
}
