/**
 * Timers for waits that may last weeks.
 *
 * `setTimeout` keeps its delay in 32 bits: anything past about 24.8 days
 * overflows and fires at once. It also counts the time the process ran, not the
 * time that passed, so a computer that slept through a deadline wakes late.
 * This one sleeps in short stretches and reads the clock after each.
 */

/** Bounds how late a deadline that passed during sleep is noticed. */
const LONGEST_STRETCH_MS = 60_000

/**
 * Call `onDeadline` once the clock reaches `deadlineAt` (epoch ms), always
 * asynchronously. Returns the function that cancels it.
 */
export function setDeadlineTimer(deadlineAt: number, onDeadline: () => void): () => void {
  let handle: ReturnType<typeof setTimeout>
  const sleep = (): void => {
    const remaining = deadlineAt - Date.now()
    handle = setTimeout(
      () => (Date.now() >= deadlineAt ? onDeadline() : sleep()),
      Math.min(Math.max(0, remaining), LONGEST_STRETCH_MS)
    )
  }
  sleep()
  return () => clearTimeout(handle)
}
