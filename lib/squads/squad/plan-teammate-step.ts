/**
 * A plan's `teammate_dispatch` step (ADR-0045): one task for one teammate of a
 * Squad.
 *
 * It goes through the Squad's one launch (ADR-0169), for that task alone
 * (`taskScope`), as an issue's task does. The run record, the worktree and the
 * environment that a member needs exist only there.
 *
 * The task stays on the Squad's board and names the plan's step, so a plan that
 * is taken up again finds the work it had started instead of starting it twice.
 */

import { isTerminalTeamStatus } from "@cognia/agent-orchestration/rules"
import type { AgentTeam, AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { PlanStep } from "@cognia/plugin-contract/types/agent/plan"

import type { PlanRunContext } from "@/lib/agent/plan/plan-run-context"
import { getAgentTeamRun } from "@/lib/db/agent-team-runtime"
import { agentTeamExecutionRunId } from "@/lib/execution/agent-team-bridge"
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"
import { readRunAncestors } from "@/lib/execution/run-tree"
import { awaitSquadRuntimeReady } from "@/lib/squads/bootstrap"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"

import { buildSquadStartInput } from "./build-start-input"
import { runSquadToEnd, squadStartRefusalDetail, SquadRunRefusedError } from "./run-squad-to-end"
import { findLiveSquadRun, findSquadRunReplacement } from "./squad-run-records"
import { mintSquadRunId, type StartSquadRunRefusal } from "./start-squad-run"
import { awaitSquadRunSettlement } from "./watch-squad-run"

/** What the step records about the work it handed over. */
export interface TeammateStepOutput {
  text: string
  taskId: string
  teamRunId: string
  teammateId?: string
  teammateName?: string
}

/** Refusals that a later try can get past. */
const TEMPORARY_REFUSALS: ReadonlySet<StartSquadRunRefusal | undefined> = new Set([
  "runtime_not_ready",
  "journal_failed",
  "dispatch_error",
])

const board = useAgentTeamStore.getState

function stepError(message: string, retryable: boolean): Error {
  return Object.assign(new Error(`teammate_dispatch: ${message}`), { retryable })
}

/** The Squad, waited for while the app is still loading its Squads. */
async function squadOf(teamId: string): Promise<AgentTeam> {
  if (!(await awaitSquadRuntimeReady())) throw stepError("the teams are not loaded yet", true)
  const team = board().teams[teamId]
  if (!team) {
    throw stepError(
      `team '${teamId}' does not exist — create the team before dispatching to it`,
      false
    )
  }
  return team
}

/** A result that waits for a person's review is a result (ADR-0071). */
function isDone(task: AgentTeamTask | undefined): task is AgentTeamTask {
  return task?.status === "completed" || task?.status === "review"
}

/** The run the task was given to, then the ones a person started in its place. */
async function runsOf(task: AgentTeamTask | undefined): Promise<string[]> {
  const runs: string[] = []
  let next = task?.metadata?.squadRunId
  while (task && typeof next === "string") {
    runs.push(next)
    const replacement = await findSquadRunReplacement(agentTeamExecutionRunId(next), task.teamId)
    next = replacement?.run.id
  }
  return runs
}

export async function runTeammateStep(
  runCtx: PlanRunContext,
  step: PlanStep,
  target: { teamId: string; teammateId?: string },
  prompt: string,
  signal: AbortSignal
): Promise<TeammateStepOutput> {
  const { teamId, teammateId } = target
  const team = await squadOf(teamId)
  if (teammateId) {
    const member = board().teammates[teammateId]
    if (member?.teamId !== teamId) {
      throw stepError(`teammate '${teammateId}' is not in team '${team.name}'`, false)
    }
    // The lead hands out work and takes none, so another member would do it.
    if (member.role !== "teammate") {
      throw stepError(`'${member.name}' leads team '${team.name}' and takes no task`, false)
    }
  }

  const stepTask = () =>
    Object.values(board().tasks).find(
      (task) =>
        task.teamId === teamId &&
        task.metadata?.planId === runCtx.planId &&
        task.metadata?.planStepId === step.id
    )

  for (;;) {
    const before = stepTask()
    const runs = await runsOf(before)
    const earlier = runs.at(-1)
    if (isDone(before) && earlier) return outputOf(before, runs)

    // A stopped task needs a run of its own, even while the stopped one winds down.
    const earlierRun =
      earlier && before?.status !== "cancelled" ? await getAgentTeamRun(earlier) : undefined
    const open = earlierRun && !isTerminalTeamStatus(earlierRun.status)
    // Not on the board before its turn: whatever the team is busy with could take it.
    const busy = open ? undefined : await findLiveSquadRun(teamId)
    if (busy) {
      await waitFor(busy.id)
      continue
    }
    const runId = open ? earlierRun.id : mintSquadRunId()
    const task = open ? before! : putOnBoard(before, runId)
    try {
      return await runTask(task.id, runId)
    } catch (error) {
      if (!(error instanceof SquadRunRefusedError)) throw error
      // Nothing started, so the board is as it was.
      if (before) board().updateTask(before.id, before)
      else board().deleteTask(task.id)
      const { reason, runId: otherRunId } = error.result
      if (reason !== "already_running" || !otherRunId) {
        throw stepError(
          `team '${team.name}' could not start (${squadStartRefusalDetail(error.result)})`,
          TEMPORARY_REFUSALS.has(reason)
        )
      }
      await waitFor(otherRunId)
    }
  }

  /** The step's task, new or taken up again, ready for a run. */
  function putOnBoard(before: AgentTeamTask | undefined, runId: string): AgentTeamTask {
    const work = {
      title: step.title,
      description: prompt,
      assignedTo: teammateId,
      metadata: {
        ...before?.metadata,
        planId: runCtx.planId,
        planStepId: step.id,
        squadRunId: runId,
      },
    }
    if (!before) return board().createTask({ teamId, tags: ["plan"], ...work })
    board().updateTask(before.id, {
      ...work,
      status: "pending",
      error: undefined,
      claimedBy: undefined,
      startedAt: undefined,
      completedAt: undefined,
      actualDuration: undefined,
    })
    return board().tasks[before.id]!
  }

  async function runTask(taskId: string, runId: string): Promise<TeammateStepOutput> {
    const end = await runSquadToEnd(
      buildSquadStartInput({
        squadId: teamId,
        runId,
        // No goal: that would replace the objective the Squad was given.
        // The plan's run is the parent, so stopping the plan reaches the Squad.
        // Its gates wait for a person, as the plan's own do.
        surface: {
          kind: "child",
          origin: "interactive",
          launchedByRunId: `execution:plan:${runCtx.planId}`,
          ...(runCtx.plan.sessionId ? { sessionId: runCtx.plan.sessionId } : {}),
        },
        taskScope: [taskId],
      }),
      { signal }
    ).catch((error: unknown) => {
      if (signal.aborted) dropTask(taskId)
      throw error
    })
    const settled = board().tasks[taskId]
    if (end.outcome === "completed" && isDone(settled)) {
      return outputOf(settled, await runsOf(settled))
    }
    dropTask(taskId)
    // Somebody stopped the Squad's run: trying again would undo that.
    throw stepError(
      settled?.error ?? end.reason ?? `the team's run ended as ${end.outcome} without a result`,
      end.outcome !== "cancelled"
    )
  }

  /**
   * Work that was stopped or failed is not left for the Squad's next run to pick
   * up. Whether it is tried again is the plan's to say.
   */
  function dropTask(taskId: string): void {
    if (!isDone(board().tasks[taskId])) board().setTaskStatus(taskId, "cancelled")
  }

  /** A Squad runs one thing at a time. Its open run ends before the step has its turn. */
  async function waitFor(openRunId: string): Promise<void> {
    const openRun = agentTeamExecutionRunId(openRunId)
    const caller = runCtx.callerRunId
    if (caller && (await readRunAncestors(caller)).some((run) => run.id === openRun)) {
      throw stepError(`team '${team.name}' is itself waiting for this plan`, false)
    }
    await awaitSquadRunSettlement(openRun, { signal })
  }

  async function outputOf(
    done: AgentTeamTask,
    runs: readonly string[]
  ): Promise<TeammateStepOutput> {
    // The board keeps what the member wrote. A plan reads what its own readers may.
    const { messages } = await preparePersonalDerivedHistory(
      undefined,
      [{ id: `teammate-result:${done.id}`, content: done.result ?? "" }],
      {
        runIds: runs.map(agentTeamExecutionRunId),
        executionRunId: `execution:plan:${runCtx.planId}`,
      }
    )
    const member = done.claimedBy ?? done.assignedTo
    const name = member ? board().teammates[member]?.name : undefined
    return {
      text: messages[0]!.content,
      taskId: done.id,
      teamRunId: runs.at(-1)!,
      ...(member ? { teammateId: member } : {}),
      ...(name ? { teammateName: name } : {}),
    }
  }
}
