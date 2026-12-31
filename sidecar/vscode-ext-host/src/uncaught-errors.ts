/**
 * How many errors that escaped every handler one window may hold. An
 * extension's stray rejection or throw is its bug, not the host's, so the host
 * logs it and keeps serving, as VS Code's extension host does. More than this
 * is a host that is broken itself: it ends, and what watches it starts it again.
 *
 * The agent process has the same rule (`sidecar/src/host/lifecycle.ts`). That
 * package runs as unbuilt ES modules and this one is compiled to CommonJS, so
 * the code cannot be shared; a test compares the numbers.
 */
export const UNCAUGHT_ERROR_BUDGET = 5
export const UNCAUGHT_ERROR_WINDOW_MS = 60_000

export function createUncaughtErrorGuard({
  log,
  exit,
  now = Date.now,
}: {
  log: (line: string) => void
  exit: (code: number) => void
  now?: () => number
}): (kind: string, error: unknown) => void {
  let windowStart = now()
  let count = 0
  return (kind, error) => {
    const at = now()
    if (at - windowStart > UNCAUGHT_ERROR_WINDOW_MS) {
      windowStart = at
      count = 0
    }
    count += 1
    log(`${kind}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    if (count > UNCAUGHT_ERROR_BUDGET) {
      log(`${count} uncaught errors within ${UNCAUGHT_ERROR_WINDOW_MS} ms; exiting`)
      exit(1)
    }
  }
}
