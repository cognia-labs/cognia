/**
 * How many vector lookups may run at once.
 *
 * The host creates one budget and hands it to every engine it builds, so the
 * limit holds for the process however many instances there are.
 */
export interface VectorWorkBudget {
  /** Take a slot and return its release, or `null` when every slot is busy. */
  tryAcquire(): (() => void) | null
}

export const DEFAULT_VECTOR_WORK_LIMIT = 8

export function createVectorWorkBudget(
  limit: number = DEFAULT_VECTOR_WORK_LIMIT
): VectorWorkBudget {
  let active = 0
  return {
    tryAcquire: () => {
      if (active >= limit) return null
      active += 1
      let released = false
      return () => {
        if (released) return
        released = true
        active -= 1
      }
    },
  }
}
