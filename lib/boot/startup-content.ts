/**
 * When the first screen shows what it was opened for.
 *
 * Loading the saved provider catalog reads some 16,000 rows that nobody is
 * waiting for. Started together with everything else, it put the conversation
 * the page was opened for at the end of the database's queue and held the page
 * while it unpacked them. Work like that waits here: for the chat shell, and
 * for every read that holds the first screen.
 *
 * It waits for nothing off the chat route, where no such shell ever comes, and
 * never longer than {@link STARTUP_CONTENT_TIMEOUT_MS}.
 */

/** The longest the waiting work is held back, whatever the screen still misses. */
export const STARTUP_CONTENT_TIMEOUT_MS = 5_000

/** The route whose screen is the chat. */
const CHAT_ROUTE = "/"

let shellReady = false
const holds = new Set<symbol>()
const waiters = new Set<() => void>()

const isShown = () => shellReady && holds.size === 0

function wakeWaiters(): void {
  if (!isShown()) return
  for (const wake of [...waiters]) wake()
}

/** The chat shell can be used: its composer takes input, or a phone settled on its own screen. */
export function markStartupShellReady(): void {
  if (shellReady) return
  shellReady = true
  wakeWaiters()
}

/** Something on the first screen is still being read. Call the result once it shows or gave up. */
export function holdStartupContent(): () => void {
  const hold = Symbol("startup content")
  holds.add(hold)
  return () => {
    if (holds.delete(hold)) wakeWaiters()
  }
}

function untilShown(deadline: Promise<void>): Promise<void> {
  if (isShown()) return Promise.resolve()
  return new Promise((resolve) => {
    const wake = () => {
      waiters.delete(wake)
      resolve()
    }
    waiters.add(wake)
    void deadline.then(wake)
  })
}

/** Resolves once the first screen has read its content; drawing it may take a moment more. */
export async function whenStartupContentShown(): Promise<void> {
  if (typeof window === "undefined" || window.location.pathname !== CHAT_ROUTE) return
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true
      resolve()
    }, STARTUP_CONTENT_TIMEOUT_MS)
  })
  try {
    do {
      await untilShown(deadline)
      // Ending one read can start the next, as following a link opens its
      // conversation. Ask again once the one that just ended has been handled.
      await new Promise((resolve) => setTimeout(resolve, 0))
    } while (!expired && !isShown())
  } finally {
    clearTimeout(timer)
  }
}

export function __resetStartupContentForTesting(): void {
  shellReady = false
  holds.clear()
  waiters.clear()
}
