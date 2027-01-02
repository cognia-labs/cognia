/**
 * Workflow-flavoured view of the shared durable step cache.
 *
 * The cache itself lives in `@/lib/durable/idempotency` so a Bot run, whose
 * durable log is `executionRunEvents`, gets the same memoization rules without
 * a second implementation. What stays here is the only workflow-specific part:
 * how to read `workflowRunEvents` and project it onto step completions.
 */

import type {
  LoopItemError,
  WorkflowRunEventRow,
} from "@cognia/plugin-contract/types/workflow/visual"

import {
  StepMemoCache,
  iterationCacheKey,
  type DurableStepCompletion,
  type StepRouting,
} from "@/lib/durable/idempotency"

import {
  listRunEvents,
  stepResultOf,
  type StepEventMeta,
  type StepFailureDetail,
  type StepStartDetail,
} from "./event-log"

export { iterationCacheKey }
export type { DurableStepCompletion, StepRouting }

function isDecision(value: unknown): value is string | string[] {
  return (
    typeof value === "string" ||
    (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
  )
}

/**
 * Project a workflow run's event log onto step completions. Only completions
 * and the results a step reused from an earlier run carry an output worth
 * replaying, so everything else is dropped. Each one
 * brings back the routing the step chose (`decision` / `route`) and the exact
 * memo key it ran under, so a replay takes the same path the original run did.
 */
export function stepCompletionsFromRunEvents(
  events: readonly WorkflowRunEventRow[]
): DurableStepCompletion[] {
  const completions: DurableStepCompletion[] = []
  for (const event of events) {
    if (!event.stepId || (event.type !== "step_completed" && !stepResultOf(event))) continue
    const payload = (event.type === "step_completed" ? event.payload : stepResultOf(event)) as
      | ({
          output?: unknown
          loopId?: string
          iterationIndex?: number
          cacheKey?: string
        } & StepRouting)
      | undefined
    completions.push({
      stepId: event.stepId,
      output: payload?.output,
      loopId: payload?.loopId,
      iterationIndex: payload?.iterationIndex,
      ...(typeof payload?.cacheKey === "string" ? { cacheKey: payload.cacheKey } : {}),
      ...(isDecision(payload?.decision) ? { decision: payload.decision } : {}),
      ...(payload?.route === "error" || payload?.route === "halt" ? { route: payload.route } : {}),
    })
  }
  return completions
}

function executionIdOf(event: WorkflowRunEventRow): string | undefined {
  return (event.payload as { stepExecutionId?: string } | undefined)?.stepExecutionId
}

/** Memo key of an item its loop settled as failed: the iteration, with no step. */
export function failedItemKey(loopId: string, index: number): string {
  return iterationCacheKey(loopId, index, "")
}

/** The items a run's loops settled as failed, under {@link failedItemKey}. */
function settledLoopItems(events: readonly WorkflowRunEventRow[]): DurableStepCompletion[] {
  return events.flatMap((event) => {
    const { cacheKey, ...failure } = event.payload as LoopItemError & { cacheKey: string }
    return event.stepId ? [{ stepId: event.stepId, output: failure, cacheKey }] : []
  })
}

/**
 * Inngest-style step memoization cache. Each `(runId, stepId)` pair maps to
 * its successful output, so a crashed-and-resumed run replays nothing. The
 * cache is built per-run from the durable Dexie event log on the orchestrator's
 * boot path, and subsequent step completions feed it incrementally.
 */
export class IdempotencyCache extends StepMemoCache {
  /** Executions that started and never ended, by the key their step runs under. */
  private readonly interrupted = new Map<string, string>()

  /**
   * The `stepExecutionId` of an attempt this step began in a process that died
   * before recording how it went. What that attempt did is unknown.
   */
  interruptedExecution(key: string): string | undefined {
    return this.interrupted.get(key)
  }

  /** Failures that stand, by the key their step runs under. */
  private readonly failures = new Map<string, StepFailureDetail & StepEventMeta>()
  /** Top-level steps the run already left out. */
  private readonly leftOut = new Set<string>()

  /**
   * How the step failed earlier in this run, when it must not do its work
   * again. The run takes the failure over as if it had just happened.
   */
  failedForGood(key: string): (StepFailureDetail & StepEventMeta) | undefined {
    return this.failures.get(key)
  }

  /**
   * Whether an earlier attempt of this run left the step out: a branch went
   * another way, or a race was lost. It stays out, whatever the step did
   * before it stopped.
   */
  wasLeftOut(stepId: string): boolean {
    return this.leftOut.has(stepId)
  }

  /**
   * Hydrate from an existing run's event log. Used by the orchestrator on
   * boot to find where a crashed run should resume.
   */
  static async hydrate(runId: string): Promise<IdempotencyCache> {
    const [completed, skipped, failedItems, started, failed] = await Promise.all([
      listRunEvents(runId, "step_completed"),
      listRunEvents(runId, "step_skipped"),
      listRunEvents(runId, "loop_item_failed"),
      listRunEvents(runId, "step_started"),
      listRunEvents(runId, "step_failed"),
    ])
    const cache = new IdempotencyCache()
      .hydrateFrom(stepCompletionsFromRunEvents([...skipped, ...completed]))
      .hydrateFrom(settledLoopItems(failedItems))
    for (const event of skipped) {
      if (event.stepId && !stepResultOf(event)) cache.leftOut.add(event.stepId)
    }
    const completions = new Set(completed.map(executionIdOf))
    const failures = new Map(
      failed.map((event) => [executionIdOf(event), event.payload as StepFailureDetail])
    )
    for (const event of started) {
      const id = executionIdOf(event)
      if (!event.stepId || !id) continue
      const { cacheKey = event.stepId, pinned } = event.payload as StepStartDetail
      // Only the step's last attempt counts: a later one settled the question.
      cache.interrupted.delete(cacheKey)
      cache.failures.delete(cacheKey)
      if (pinned || completions.has(id)) continue
      const failure = failures.get(id)
      // A step stopped along with its run did not fail; it was cut off.
      if (!failure || failure.name === "AbortError") cache.interrupted.set(cacheKey, id)
      else if (failure.final) cache.failures.set(cacheKey, failure)
    }
    return cache
  }
}
