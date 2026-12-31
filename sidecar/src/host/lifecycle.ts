import type { Log } from "./sessions/types.ts"
import { errorStack } from "../shared/errors.ts"
export {
  installProcessShutdownGuards,
  isBrokenPipeError,
  type OutputErrorTarget,
  type ProcessShutdownTarget,
} from "../shared/process-guards.ts"

/**
 * Last-resort process guards. A bug that escapes every handler above must not
 * take every session down with it, so log it and keep serving. The budget is
 * the escape hatch for a genuinely broken host: more than
 * `UNCAUGHT_ERROR_BUDGET` escapes inside one window exits with code 1, and
 * Rust's recovery ladder takes over as before.
 *
 * After an uncaught exception, unlike a rejection, the process keeps serving
 * only for a while: see {@link createRetirement}.
 */
export const UNCAUGHT_ERROR_BUDGET = 5

export const UNCAUGHT_ERROR_WINDOW_MS = 60_000

export function createUncaughtErrorGuard({
  log: logFn,
  exit,
  now = () => Date.now(),
}: {
  log: Log
  exit: (code: number) => unknown
  now?: () => number
}) {
  let windowStart = now()
  let count = 0
  return (kind: string, err: unknown) => {
    const at = now()
    if (at - windowStart > UNCAUGHT_ERROR_WINDOW_MS) {
      windowStart = at
      count = 0
    }
    count += 1
    const reason = errorStack(err)
    logFn("error", `${kind}: ${reason}`)
    if (count > UNCAUGHT_ERROR_BUDGET) {
      logFn("error", `${count} uncaught errors within ${UNCAUGHT_ERROR_WINDOW_MS}ms; exiting`)
      exit(1)
    }
  }
}

/** How long the running turns may go on after an uncaught exception. */
export const RETIREMENT_LIMIT_MS = 2 * 60_000

const RETIREMENT_POLL_MS = 100

/**
 * End the process soon, but not before its running turns have: whatever threw
 * an uncaught exception left its state undefined. The Host is told and starts
 * no new turns here. It holds them for the next process, which is why the ones
 * that run get only `RETIREMENT_LIMIT_MS`.
 *
 * Returns a function that begins this, once.
 */
export function createRetirement({
  tellHost,
  hasRunningTurns,
  end,
}: {
  tellHost: () => void
  hasRunningTurns: () => boolean
  end: () => unknown
}): () => void {
  let begun = false
  return () => {
    if (begun) return
    begun = true
    tellHost()
    const deadline = Date.now() + RETIREMENT_LIMIT_MS
    const poll = setInterval(() => {
      if (hasRunningTurns() && Date.now() < deadline) return
      clearInterval(poll)
      end()
    }, RETIREMENT_POLL_MS)
  }
}
