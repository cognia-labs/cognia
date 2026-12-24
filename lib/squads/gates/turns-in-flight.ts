/**
 * The members' turns a run has under way. A run that has to stop on its own
 * waits here for them: their work is paid for, and stopping a turn half-way
 * throws it out (ADR-0278).
 */
export interface TurnsInFlight {
  /** A turn begins. Call the answer when it is over, however it went. */
  enter(): () => void
  /** Resolves when the next turn ends; at once when none is under way. */
  afterNext(): Promise<void>
  /** Resolves when no turn is under way. */
  afterAll(): Promise<void>
}

export function createTurnsInFlight(): TurnsInFlight {
  let count = 0
  const waiting: { all: boolean; resolve: () => void }[] = []
  const wait = (all: boolean) =>
    count === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiting.push({ all, resolve }))
  return {
    enter() {
      count += 1
      let over = false
      return () => {
        if (over) return
        over = true
        count -= 1
        for (const waiter of waiting.splice(0)) {
          if (waiter.all && count > 0) waiting.push(waiter)
          else waiter.resolve()
        }
      }
    },
    afterNext: () => wait(false),
    afterAll: () => wait(true),
  }
}
