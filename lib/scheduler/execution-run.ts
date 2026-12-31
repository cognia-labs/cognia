/**
 * The Host runs behind a Scheduler execution (ADR-0243).
 *
 * What an execution sends out, or reads with somebody's login, is checked
 * against a run: who it acts for, and whose personal content it holds. An
 * agent's turn, a workflow or a Squad has a run of its own. A push, a send or
 * a backup does its work itself, so it opens one here, under the execution's
 * own id, and ends it with its work.
 */
import type { PersonalSinkContext } from "@cognia/plugin-contract/types/execution/personal-sink"
import type { ScheduledTask, TaskExecution, TaskExecutorResult } from "@/types/scheduler"
import {
  explicitHostPersonalSinkContext,
  sessionPersonalSinkContext,
} from "@/lib/execution/personal-sink"
import { scheduleAuthorization } from "./local-authorization"

/** Do an execution's own work as a run of its own. `work` gets the run's id. */
export async function runAsScheduledRun<T extends Pick<TaskExecutorResult, "success">>(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal,
  work: (runId: string) => Promise<T>
): Promise<T> {
  const { startToolExecutionRun, finishToolExecutionRun } =
    await import("@/lib/execution/acting-authority")
  const run = await startToolExecutionRun(undefined, {
    runId: execution.id,
    sourceId: execution.id,
    kind: "scheduled",
    automation: "schedule",
    scheduleAuthorization: scheduleAuthorization(task),
    title: task.name,
    ...(task.projectId ? { projectId: task.projectId } : {}),
  })
  let success = false
  try {
    const result = await work(run.id)
    success = result.success
    return result
  } finally {
    await finishToolExecutionRun(run.id, success ? false : signal.aborted ? "cancelled" : true)
  }
}

/** End the runs of executions whose host stopped before they did. */
export async function endInterruptedScheduledRuns(
  executionIds: ReadonlySet<string>
): Promise<void> {
  const [{ getDb }, { finishToolExecutionRun }] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/execution/acting-authority"),
  ])
  const runs = await getDb().executionRuns.bulkGet([...executionIds])
  for (const run of runs) if (run?.kind === "scheduled") await finishToolExecutionRun(run.id, true)
}

/**
 * Whose content a notice about an execution holds. A notice that quotes no
 * result is the Host's own fixed text. One that quotes the error holds what
 * the runs and the conversation it came from hold; with neither known, it
 * names a run that does not exist, so nothing leaves the Host.
 */
export async function noticePersonalContext(
  execution: Pick<TaskExecution, "id" | "error" | "output">
): Promise<PersonalSinkContext> {
  if (!execution.error) return explicitHostPersonalSinkContext("fixed-notice")
  const { getDb } = await import("@/lib/db/schema")
  const db = getDb()
  const { runId, executionRunId, goalId, sessionId } = execution.output ?? {}
  const named = [
    execution.id,
    ...(typeof executionRunId === "string" ? [executionRunId] : []),
    ...(typeof runId === "string" ? [`execution:workflow:${runId}`] : []),
    ...(typeof goalId === "string" ? [`execution:goal:${goalId}`] : []),
  ]
  const ids = new Set([
    ...(await db.executionRuns.where("id").anyOf(named).primaryKeys()),
    ...(await db.executionRuns.where("sourceId").equals(execution.id).primaryKeys()),
  ])
  const sources: PersonalSinkContext[] = [...ids].map((id) => ({ executionRunId: id }))
  // Another program's session id names no conversation here.
  if (typeof sessionId === "string" && (await db.sessions.get(sessionId)))
    sources.push(sessionPersonalSinkContext(sessionId))
  if (sources.length === 0) return { executionRunId: execution.id }
  return sources.length === 1 ? sources[0] : { personalSources: sources }
}
