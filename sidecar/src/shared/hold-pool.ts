/**
 * A limit that nested model calls reserve from before they run (ADR-0040,
 * 2026-11-24 amendment, D14; the ADR-0243 hold rule): a reservation takes
 * everything not yet spent or held, so a sibling that arrives while it runs
 * waits for it to settle instead of reading the same balance. A settlement
 * charges what the call reported, or — when it stopped without saying — the
 * whole reservation.
 *
 * Used for the turn's token hold (`runtimes/common/run-budget.ts`) and the
 * model-backed hooks' dollar cap (`hooks/native-executor.ts`).
 */

export interface PoolHold {
  /** What this reservation may spend; `Infinity` under no limit. */
  readonly amount: number
}

export type PoolRefusal = "exhausted" | "deadline" | "aborted"

export interface HoldPool {
  /**
   * Reserve everything left, waiting while siblings hold it all. Resolves a
   * refusal once nothing is left and nothing is held, at `deadlineAt`, or on
   * `signal`.
   */
  reserve(options?: { signal?: AbortSignal; deadlineAt?: number }): Promise<PoolHold | PoolRefusal>
  /** Release a reservation and charge `used`, or all of it when `used` is unknown. */
  settle(hold: PoolHold, used: number | undefined): void
  /**
   * Charge spending that took no reservation (the turn's own model requests).
   * A negative amount corrects an earlier charge; spending never drops below
   * zero.
   */
  charge(amount: number): void
  /** Spent so far, reservations aside. */
  spent(): number
  /** Not yet spent or held; `Infinity` under no limit. */
  available(): number
}

export function createHoldPool(limit: number | undefined): HoldPool {
  let spent = 0
  let held = 0
  const settled = new WeakSet<PoolHold>()
  const waiters = new Set<() => void>()
  const available = () => (limit === undefined ? Infinity : limit - spent - held)
  const wakeAll = () => {
    for (const wake of [...waiters]) wake()
  }

  return {
    reserve({ signal, deadlineAt } = {}) {
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = (value: PoolHold | PoolRefusal) => {
          waiters.delete(attempt)
          signal?.removeEventListener("abort", attempt)
          if (timer) clearTimeout(timer)
          resolve(value)
        }
        // What this reservation gets now, or `null` while it has to wait.
        const decide = (): PoolHold | PoolRefusal | null => {
          if (signal?.aborted) return "aborted"
          if (deadlineAt !== undefined && Date.now() >= deadlineAt) return "deadline"
          if (limit === undefined) return { amount: Infinity }
          const left = available()
          if (left > 0) {
            held += left
            return { amount: left }
          }
          return held <= 0 ? "exhausted" : null
        }
        function attempt(): boolean {
          const outcome = decide()
          if (outcome === null) return false
          done(outcome)
          return true
        }
        if (attempt()) return
        waiters.add(attempt)
        signal?.addEventListener("abort", attempt, { once: true })
        if (deadlineAt !== undefined) {
          timer = setTimeout(attempt, Math.max(0, deadlineAt - Date.now()))
          timer.unref?.()
        }
      })
    },
    settle(hold, used) {
      if (settled.has(hold)) return
      settled.add(hold)
      if (Number.isFinite(hold.amount)) held = Math.max(0, held - hold.amount)
      const charge = used ?? (Number.isFinite(hold.amount) ? hold.amount : 0)
      if (Number.isFinite(charge) && charge > 0) spent += charge
      wakeAll()
    },
    charge(amount) {
      if (!Number.isFinite(amount) || amount === 0) return
      spent = Math.max(0, spent + amount)
      if (amount < 0) wakeAll()
    },
    spent: () => spent,
    available,
  }
}
