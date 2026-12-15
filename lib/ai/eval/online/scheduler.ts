/**
 * Boot-time driver for the online-evaluation queue.
 *
 * Runs in the renderer only. ADR-0059's headless roster does not bootstrap the
 * renderer logger graph, so nothing enqueues there either — the producer and
 * the consumer are dormant together, which is the honest pairing. Enabling one
 * without the other is what leaves a queue that only grows.
 *
 * The interval is deliberately slow. Online evaluation is a background quality
 * signal, not a live view, and a tight loop against Dexie competes with the
 * chat path for the same single-threaded storage.
 */

import { refreshOnlineEvalPolicyCache } from "./policy-cache"
import { drainOnlineEvalQueue, type OnlineEvalDrainResult } from "./worker"

export const ONLINE_EVAL_DRAIN_INTERVAL_MS = 60_000
export const ONLINE_EVAL_DRAIN_BATCH = 20

// The queue holds only the current state. Count transitions from actual
// drains so retries and completions need no history scan in the Lab.
const batches: {
  at: number
  completed: number
  maxQueueWaitMs: number
  graded: number
  measured: number
  partialFailures: number
  retries: number
  skipped: number
  failed: number
}[] = []
export function getOnlineEvalThroughput(now = Date.now()) {
  while (batches.length && batches[0].at <= now - 60_000) batches.shift()
  return batches.reduce(
    (total, row) => ({
      completed: total.completed + row.completed,
      maxQueueWaitMs: Math.max(total.maxQueueWaitMs, row.maxQueueWaitMs),
      graded: total.graded + row.graded,
      measured: total.measured + row.measured,
      partialFailures: total.partialFailures + row.partialFailures,
      retries: total.retries + row.retries,
      skipped: total.skipped + row.skipped,
      failed: total.failed + row.failed,
    }),
    {
      completed: 0,
      maxQueueWaitMs: 0,
      graded: 0,
      measured: 0,
      partialFailures: 0,
      retries: 0,
      skipped: 0,
      failed: 0,
    }
  )
}

export type Unsubscribe = () => void

export interface OnlineEvalSchedulerDependencies {
  refreshPolicies: () => Promise<number>
  drain: (limit: number) => Promise<OnlineEvalDrainResult>
  setIntervalFn: typeof setInterval
  clearIntervalFn: typeof clearInterval
}

const defaultDependencies: OnlineEvalSchedulerDependencies = {
  refreshPolicies: () => refreshOnlineEvalPolicyCache(),
  drain: (limit) => drainOnlineEvalQueue(limit),
  setIntervalFn: setInterval,
  clearIntervalFn: clearInterval,
}

/**
 * Start the drain loop. Returns an unsubscribe even when nothing was
 * scheduled, so callers never branch on whether the feature is on.
 *
 * The cache is refreshed on every tick, not just at boot: a policy created
 * after startup must be able to take effect without a reload.
 */
export async function startOnlineEvalScheduler(
  dependencies: Partial<OnlineEvalSchedulerDependencies> = {}
): Promise<Unsubscribe> {
  const deps = { ...defaultDependencies, ...dependencies }
  let stopped = false
  let running = false
  async function sweep() {
    if (running || stopped) return
    running = true
    try {
      await deps.refreshPolicies()
      // Charge only Dexie claim time to the storage budget. Bound the
      // sweep separately, leaving headroom before the next interval.
      let claimBudgetMs = 500
      const until = performance.now() + ONLINE_EVAL_DRAIN_INTERVAL_MS * 0.75
      for (
        let batch = 0;
        batch < 10 && !stopped && claimBudgetMs > 0 && performance.now() < until;
        batch++
      ) {
        const result = await deps.drain(ONLINE_EVAL_DRAIN_BATCH)
        claimBudgetMs -= result.claimMs
        if (result.claimed) {
          batches.push({
            at: Date.now(),
            completed: result.processed,
            maxQueueWaitMs: result.maxQueueWaitMs,
            graded: result.evaluated,
            measured: result.measured,
            partialFailures: result.partialFailures,
            retries: result.deferred,
            skipped: result.skipped,
            failed: result.failed,
          })
          getOnlineEvalThroughput()
        }
        if (result.claimed < ONLINE_EVAL_DRAIN_BATCH) break
      }
    } catch {
      // Retry on the maintenance tick. An unavailable database is transient.
    } finally {
      running = false
    }
  }
  // Starting the renderer must never wait for background provider calls.
  void sweep()
  const { setIntervalFn, clearIntervalFn } = deps
  const timer = setIntervalFn(() => {
    void sweep()
  }, ONLINE_EVAL_DRAIN_INTERVAL_MS)
  return () => {
    stopped = true
    clearIntervalFn(timer)
  }
}
