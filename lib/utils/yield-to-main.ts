/**
 * Hands the main thread back in the middle of long work, so input, animation
 * and paint run between its pieces.
 *
 * `scheduler.yield()` continues at the same priority once the browser has done
 * its work, so lower-priority tasks do not get ahead of what yielded to them.
 * `setTimeout(0)` serves everywhere else; nested timers are clamped to about
 * 4 ms. `MessageChannel` avoids that clamp but not in tests: jsdom delivers its
 * messages some 600 ms apart after the first.
 */

interface SchedulerWithYield {
  yield?: () => Promise<void>
}

/** Waits for the next task of the event loop. */
export function macrotask(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0))
}

/**
 * Hand the main thread back once.
 *
 * Always resolves; a scheduler that rejects (an aborted task signal on some
 * builds) falls through to the next task rather than failing the work.
 */
export async function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: SchedulerWithYield }).scheduler
  if (scheduler && typeof scheduler.yield === "function") {
    try {
      await scheduler.yield()
      return
    } catch {
      // Fall through — the point is to yield, not to yield a particular way.
    }
  }
  await macrotask()
}
