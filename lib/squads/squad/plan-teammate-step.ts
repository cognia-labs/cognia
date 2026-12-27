/**
 * A plan's `teammate_dispatch` step (ADR-0045): one task for one teammate of a
 * Squad.
 *
 * It goes through the Squad's one launch (ADR-0169), for that task alone
 * (`taskScope`), as an issue's task does. The run record, the worktree and the
 * environment that a member needs exist only there.
 *
 * The task stays on the Squad's board and names the plan's run, so a plan that
 * is taken up again after a crash finds the work it had started instead of
 * starting it twice.
 */

import { isTerminalTeamStatus } from "@cognia/agent-orchestration/rules"
import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { PlanStep } from "@cognia/plugin-contract/types/agent/plan"

import type { PlanRunContext } from "@/lib/agent/plan/plan-run-context"
import { getAgentTeamRun } from "@/lib/db/agent-team-runtime"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"

import { buildSquadStartInput } from "./build-start-input"
import { runSquadToEnd, squadStartRefusalDetail, SquadRunRefusedError } from "./run-squad-to-end"
import { mintSquadRunId, type StartSquadRunRefusal } from "./start-squad-run"

/** What the step records about the work it handed over. */
export interface TeammateStepOutput {
  text: string
  taskId: string
  teamRunId: string
  teammateId?: string
  teammateName?: string
}

/** Refusals that a later try can get past: the Squad is busy, or still starting. */
const TEMPORARY_REFUSALS: ReadonlySet<StartSquadRunRefusal | undefined> = new Set([
  "already_running",
  "runtime_not_ready",
  "journal_failed",
  "dispatch_error",
])

function stepError(message: string, retryable: boolean): Error {
  return Object.assign(new Error(`teammate_dispatch: ${message}`), { retryable })
}

/** The slot of one Squad: it runs one thing at a time, so a plan's steps for it take turns. */
export function squadSlotKey(teamId: string): string {
  return `squad:${teamId}`
}

export async function runTeammateStep(
  runCtx: PlanRunContext,
  step: PlanStep,
  target: { teamId: string; teammateId?: string },
  prompt: string,
  signal: AbortSignal
): Promise<TeammateStepOutput> {
  const { teamId, teammateId } = target
  const board = useAgentTeamStore.getState
  const team = board().teams[teamId]
  if (!team) {
    throw stepError(
      `team '${teamId}' is not loaded — create the team before dispatching to it`,
      false
    )
  }
  if (teammateId && !board().teammates[teammateId]) {
    throw stepError(`teammate '${teammateId}' not found`, false)
  }

  const started = Object.values(board().tasks).find(
    (task) =>
      task.teamId === teamId &&
      task.metadata?.planRunId === runCtx.runId &&
      task.metadata?.planStepId === step.id
  )
  const task =
    started ??
    board().createTask({
      teamId,
      title: step.title,
      description: prompt,
      tags: ["plan"],
      ...(teammateId ? { assignedTo: teammateId } : {}),
      metadata: { planId: runCtx.planId, planRunId: runCtx.runId, planStepId: step.id },
    })
  const earlier =
    typeof task.metadata?.squadRunId === "string" ? task.metadata.squadRunId : undefined
  if (earlier && isDone(task)) return outputOf(task, earlier)

  const earlierRun = earlier ? await getAgentTeamRun(earlier) : undefined
  const runId =
    earlierRun && !isTerminalTeamStatus(earlierRun.status) ? earlierRun.id : mintSquadRunId()
  board().updateTask(task.id, { metadata: { ...task.metadata, squadRunId: runId } })

  const end = await runSquadToEnd(
    buildSquadStartInput({
      squadId: teamId,
      runId,
      goal: prompt,
      // The plan's run is the parent, so stopping the plan reaches the Squad.
      // Its gates wait for a person, as the plan's own do.
      surface: {
        kind: "child",
        origin: "interactive",
        launchedByRunId: `execution:plan:${runCtx.planId}`,
        ...(runCtx.plan.sessionId ? { sessionId: runCtx.plan.sessionId } : {}),
      },
      taskScope: [task.id],
    }),
    { signal }
  ).catch((error: unknown) => {
    if (!(error instanceof SquadRunRefusedError)) throw error
    // Nothing started, so the board keeps no trace of a task made for it.
    if (!started) board().deleteTask(task.id)
    throw stepError(
      error.result.reason === "already_running"
        ? `team '${team.name}' is busy with another run`
        : `team '${team.name}' could not start (${squadStartRefusalDetail(error.result)})`,
      TEMPORARY_REFUSALS.has(error.result.reason)
    )
  })

  const settled = board().tasks[task.id]
  if (end.outcome === "completed" && settled && isDone(settled)) return outputOf(settled, runId)
  throw stepError(
    settled?.error ?? end.reason ?? `the team's run ended as ${end.outcome} without a result`,
    // Somebody stopped the Squad's run: trying again would undo that.
    end.outcome !== "cancelled"
  )

  /** A result that waits for a person's review is a result (ADR-0071). */
  function isDone({ status }: AgentTeamTask): boolean {
    return status === "completed" || status === "review"
  }

  function outputOf(done: AgentTeamTask, teamRunId: string): TeammateStepOutput {
    const member = done.claimedBy ?? done.assignedTo
    const name = member ? board().teammates[member]?.name : undefined
    return {
      text: done.result ?? "",
      taskId: done.id,
      teamRunId,
      ...(member ? { teammateId: member } : {}),
      ...(name ? { teammateName: name } : {}),
    }
  }
}
