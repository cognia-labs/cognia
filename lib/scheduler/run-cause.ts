/**
 * Which schedules are behind the work an agent is doing (ADR-0288 §9).
 *
 * A task that listens for the end of some work must not be started by work it
 * caused itself, or it would run for ever. A run a schedule starts keeps the
 * chain on its own record: the goal, the workflow run, the Squad run. A child
 * it launches names it as a parent, so the way back is walked there. A turn a
 * schedule has in a conversation leaves no such record, so the conversation is
 * named here while the turn lasts, and only that long: what a person does in
 * it afterwards is their own.
 */

import { getDb } from "@/lib/db/schema"
import type { TaskCause } from "@/types/scheduler"

/** Same bound as the run ledger's walk. */
const MAX_ANCESTORS = 64

const turns = new Map<string, TaskCause>()

/** Run `work` in a conversation, and count what comes of it as the schedule's own. */
export async function whileScheduled<T>(
  sessionId: string,
  cause: TaskCause | undefined,
  work: () => Promise<T>
): Promise<T> {
  if (!cause) return work()
  turns.set(sessionId, cause)
  try {
    return await work()
  } finally {
    if (turns.get(sessionId) === cause) turns.delete(sessionId)
  }
}

/** The chain a run of an engine was started under, as that engine recorded it. */
async function recordedCause(executionRunId: string): Promise<TaskCause | undefined> {
  const [, engine, id] = /^execution:(workflow|team|goal):(.+)$/.exec(executionRunId) ?? []
  const db = getDb()
  switch (engine) {
    case "workflow": {
      const run = await db.workflowRuns.get(id)
      // A plan runs its steps as a workflow made for it, and keeps the chain itself.
      const planId = (run?.triggerPayload as { planId?: unknown } | undefined)?.planId
      return (
        run?.triggeredBy?.cause ??
        (run?.workflowId.startsWith("__") && typeof planId === "string"
          ? (await db.agentPlans.get(planId))?.cause
          : undefined)
      )
    }
    case "team":
      return (await db.agentTeamRuns.get(id))?.executionConstraints?.triggeredFrom.cause
    case "goal":
      return (await db.chatGoals.get(id))?.cause
    default:
      return undefined
  }
}

/**
 * The ids of the tasks behind a turn or a run, empty when no schedule is. A
 * step of a workflow has its turn under the workflow run's own id as session id.
 */
export async function schedulesBehind(ref: {
  sessionId?: string
  executionRunId?: string
}): Promise<readonly string[]> {
  const turn = ref.sessionId ? turns.get(ref.sessionId) : undefined
  if (turn) return turn.ancestors
  let next =
    ref.executionRunId ?? (ref.sessionId ? `execution:workflow:${ref.sessionId}` : undefined)
  for (let walked = 0; next && walked < MAX_ANCESTORS; walked += 1) {
    const recorded = await recordedCause(next)
    if (recorded) return recorded.ancestors
    next = (await getDb().executionRuns.get(next))?.parentRunId
  }
  return []
}
