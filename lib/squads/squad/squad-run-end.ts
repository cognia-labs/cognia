/**
 * Tell the scheduled tasks that listen for it that a Squad run ended
 * (ADR-0288 §9). The run's owner says so, once, whoever started the run.
 *
 * A run an issue waits for has not succeeded until a person accepted it, and
 * work sent back for another run has no end at all. So this reads where the
 * run stands and is called wherever that can change: when the run ends, when
 * the issue records it, and when a person judges it. Telling the same end
 * twice starts nothing twice, since a task runs once for one run.
 */

import type { AgentTeamRunRecord } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { TaskEventOutcome } from "@cognia/plugin-contract/types/scheduler/index"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import { getAgentTeamRun } from "@/lib/db/agent-team-runtime"
import { getDb } from "@/lib/db/schema"
import { agentTeamExecutionRunId } from "@/lib/execution/agent-team-bridge"

const OUTCOMES: Partial<Record<string, TaskEventOutcome>> = {
  completed: "success",
  failed: "failure",
  cancelled: "cancelled",
  terminated: "cancelled",
}

/** What became of finished work, or `undefined` while the issue it is for has not settled it. */
async function acceptedOutcome(
  run: Pick<AgentTeamRunRecord, "id" | "teamId">
): Promise<TaskEventOutcome | undefined> {
  const issueRun = await getDb()
    .issueRuns.where("targetId")
    .equals(run.teamId)
    .filter((row) => row.targetRef?.squadRunId === run.id)
    .first()
  // Under a delivery, or with nothing handed over, nobody is asked about this run.
  if (!issueRun || issueRun.parentRunId || issueRun.checkedIn) return "success"
  if (isActiveIssueRunStatus(issueRun.status)) return undefined
  if (issueRun.status !== "succeeded") return "success"
  const verdict = issueRun.verdict?.outcome
  if (!verdict || verdict === "rework") return undefined
  return verdict === "accepted" ? "success" : "failure"
}

/** Best-effort. `status` stands in for a row that does not say yet how the run ended. */
export async function announceSquadRunEnd(runId: string, status?: string): Promise<void> {
  try {
    const run = await getAgentTeamRun(runId)
    if (!run) return
    const ended = OUTCOMES[run.status] ?? (status ? OUTCOMES[status] : undefined)
    const outcome = ended === "success" ? await acceptedOutcome(run) : ended
    if (!outcome) return
    const [{ emitRunCompleted }, { schedulesBehind }] = await Promise.all([
      import("@/lib/scheduler/event-integration"),
      import("@/lib/scheduler/run-cause"),
    ])
    await emitRunCompleted({
      type: "agent-team:completed",
      runId,
      outcome,
      source: "agent-team",
      cause: run.executionConstraints?.triggeredFrom.cause ?? {
        rootExecutionId: runId,
        ancestors: await schedulesBehind({ executionRunId: agentTeamExecutionRunId(runId) }),
      },
      data: { teamId: run.teamId, status: run.status },
    })
  } catch {
    // No scheduler here (web-only path), or the database went away.
  }
}
