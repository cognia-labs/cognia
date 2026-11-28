/**
 * The Host's ADR-0243 ledger hold for one turn, as the built-in rails apply
 * it: every model request is capped at what is left, and the turn stops once
 * the hold is spent or its deadline passes. A nested model call inside the
 * turn — a model-backed hook — reserves from the same hold before it runs
 * and settles after (ADR-0040, D14).
 */

import { createHoldPool, type PoolHold, type PoolRefusal } from "../../shared/hold-pool.ts"
import { usageTokens, type StepUsage } from "../../shared/usage-tokens.ts"

export interface RunBudgetBounds {
  tokens?: number
  deadlineAt?: number
}

export class RunBudgetSpentError extends Error {
  constructor(reason: "budget_exhausted" | "deadline_exceeded") {
    super(
      reason === "budget_exhausted"
        ? "This run's budget is used up."
        : "This run's deadline has passed."
    )
    this.name = "RunBudgetSpentError"
  }
}

export interface RunBudgetGuard {
  /**
   * Count one model request's billed tokens. Frames sharing a `requestId`
   * repeat that request's usage, so the latest one replaces the earlier.
   */
  observe(usage: StepUsage, requestId?: string): void
  /** Throws once nothing is left; otherwise the output cap for the next request. */
  nextOutputCap(configured: number | undefined): number | undefined
  /** True once the hold is spent or its deadline has passed. */
  spent(): boolean
  /**
   * Reserve what is left for a nested model call, waiting while a sibling
   * holds it all; a refusal once the hold is spent, the deadline passes, or
   * `signal` fires.
   */
  reserve(signal?: AbortSignal): Promise<PoolHold | PoolRefusal>
  /** Release a reservation and charge the tokens it used, or all of it when unknown. */
  settle(hold: PoolHold, usedTokens: number | undefined): void
  /** The turn's deadline, when it has one. */
  readonly deadlineAt: number | undefined
}

export function createRunBudgetGuard(bounds: RunBudgetBounds): RunBudgetGuard {
  const pool = createHoldPool(bounds.tokens)
  const byRequest = new Map<string, number>()
  const left = () => (bounds.tokens === undefined ? Infinity : bounds.tokens - pool.spent())
  const spent = () =>
    left() <= 0 || (bounds.deadlineAt !== undefined && Date.now() >= bounds.deadlineAt)
  return {
    observe(usage, requestId) {
      const tokens = usageTokens(usage)
      if (requestId === undefined) return void pool.charge(tokens)
      pool.charge(tokens - (byRequest.get(requestId) ?? 0))
      byRequest.set(requestId, tokens)
    },
    nextOutputCap(configured) {
      if (left() <= 0) throw new RunBudgetSpentError("budget_exhausted")
      if (bounds.deadlineAt !== undefined && Date.now() >= bounds.deadlineAt)
        throw new RunBudgetSpentError("deadline_exceeded")
      const cap = Math.min(configured ?? Infinity, Math.floor(left()))
      return Number.isFinite(cap) ? Math.max(1, cap) : configured
    },
    spent,
    reserve: (signal) =>
      pool.reserve({
        ...(signal ? { signal } : {}),
        ...(bounds.deadlineAt !== undefined ? { deadlineAt: bounds.deadlineAt } : {}),
      }),
    settle: (hold, usedTokens) => pool.settle(hold, usedTokens),
    deadlineAt: bounds.deadlineAt,
  }
}

const guards = new WeakMap<object, RunBudgetGuard>()

/**
 * The one guard of a dispatch's hold: the turn's own requests and the
 * model-backed hooks it runs count against the same tokens. Keyed by the
 * dispatch's send options; `undefined` when the turn carries no hold.
 */
export function runBudgetGuardFor(sendOptions: {
  runBudget?: RunBudgetBounds | undefined
}): RunBudgetGuard | undefined {
  if (!sendOptions.runBudget) return undefined
  let guard = guards.get(sendOptions)
  if (!guard) {
    guard = createRunBudgetGuard(sendOptions.runBudget)
    guards.set(sendOptions, guard)
  }
  return guard
}

/** Refuse the next model step of a multi-step loop once the hold is spent. */
export function withRunBudgetStep<O extends { prepareStep?: (step: never) => unknown }>(
  guard: RunBudgetGuard | undefined,
  options: O
): O {
  if (!guard) return options
  const prepare = options.prepareStep as ((step: unknown) => unknown) | undefined
  return {
    ...options,
    prepareStep: async (step: unknown) => {
      guard.nextOutputCap(undefined)
      return prepare?.(step)
    },
  } as O
}
