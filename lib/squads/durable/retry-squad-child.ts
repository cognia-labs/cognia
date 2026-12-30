/**
 * Retry one durable child of a Squad run (the Squad console's Retry, and Retry
 * on another host).
 *
 * The coordinator opens the child's next attempt, which fences out the previous
 * one and binds it to the host it goes to. The lifecycle then re-enters as a
 * resume does, past the same guards, over everything the retry frees: the
 * child's own task, the tasks that depend on it and any other work the run
 * still owes. Tasks whose child waits for another decision, and what depends on
 * those, are left alone, which keeps the run open (`tasksLeftWaiting`).
 *
 * The answer says whether the retry really started. The lifecycle itself can
 * run for minutes and is not waited for.
 */

import Dexie from "dexie"

import {
  CHILD_ADMISSION_WAITING_REASON,
  isUnfinishedChild,
} from "@cognia/agent-orchestration/replay"
import {
  isParkedTeamStatus,
  isTerminalTeamStatus,
  latestChildFor,
} from "@cognia/agent-orchestration/rules"
import type { AgentTeamTask } from "@cognia/plugin-contract/types/agent/agent-team"
import type { AgentTeamChildRun } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"

import { isUnfinishedTask } from "../squad/task-scope"

/** Why a retry did not start. Up to `uncertain_side_effect`, nothing was re-queued. */
export type SquadRetryRefusal =
  /** The child, its task, its run or its Squad has nothing left to retry. */
  | "nothing_to_retry"
  /** The Squad is still at work, or another decision is being carried out. */
  | "run_busy"
  | "squad_not_ready"
  | "missing_execution_constraints"
  | "run_stays_on_this_host"
  | "remote_dispatch_disabled"
  | "stop_unconfirmed"
  | "uncertain_side_effect"
  /** Re-queued: the child waits for its host. */
  | "pinned_host_offline"
  | "no_compatible_capacity"
  | "worker_draining"
  /** Re-queued and still on its way to an executor. */
  | "not_started_yet"
  /** The run stopped before it reached the child. */
  | "run_ended_first"

export type SquadRetryOutcome = { started: true } | { started: false; reason: SquadRetryRefusal }

const HOST_WAIT_REASONS: ReadonlySet<string> = new Set<SquadRetryRefusal>([
  "pinned_host_offline",
  "no_compatible_capacity",
  "worker_draining",
])

/** How long an answer waits for the executor. Preparing a workspace can take longer. */
const START_WAIT_MS = 20_000

/** Squads whose retry is being set up here, before their lifecycle counts as live. */
const retrying = new Set<string>()

const refused = (reason: SquadRetryRefusal): SquadRetryOutcome => ({ started: false, reason })

/** A child that goes on only after a person, or its host, answers. */
function isWaitingChild(child: AgentTeamChildRun): boolean {
  return (
    isParkedTeamStatus(child.status) ||
    (child.status === "queued" &&
      child.waitingReason !== undefined &&
      child.waitingReason !== CHILD_ADMISSION_WAITING_REASON)
  )
}

/** The tasks of the run, besides the retried one, that wait for something else. */
async function heldTaskIds(runId: string, retriedTaskId: string): Promise<Set<string>> {
  const [{ assessStoredTaskRecovery }, { dexieTeamRunStore }] = await Promise.all([
    import("@cognia/agent-orchestration/coordinator"),
    import("@/lib/db/agent-team-runtime"),
  ])
  const children = await dexieTeamRunStore.listChildren(runId)
  const held = new Set<string>()
  for (const taskId of new Set(children.map((child) => child.taskId))) {
    if (taskId === retriedTaskId) continue
    if (
      isWaitingChild(latestChildFor(children, taskId)!) ||
      !(await assessStoredTaskRecovery(dexieTeamRunStore, runId, taskId, Date.now())).eligible
    )
      held.add(taskId)
  }
  return held
}

/** Leaves held tasks alone, and whatever depends on one: asked of the live board. */
function leavesHeldTasksAlone(held: ReadonlySet<string>): (task: AgentTeamTask) => boolean {
  const waits = (task: AgentTeamTask, seen: Set<string>): boolean => {
    if (!isUnfinishedTask(task) || seen.has(task.id)) return false
    if (held.has(task.id)) return true
    seen.add(task.id)
    const { tasks } = useAgentTeamStore.getState()
    return task.dependencies.some((id) => tasks[id] !== undefined && waits(tasks[id], seen))
  }
  return (task) => isUnfinishedTask(task) && !waits(task, new Set())
}

export async function retrySquadChild(
  childRunId: string,
  hostRef?: string,
  options: { startWaitMs?: number } = {}
): Promise<SquadRetryOutcome> {
  const [
    { getDurableTeamCoordinator, RetryHostRefusedError },
    { dexieTeamRunStore: store },
    { getInflightTeamRunId },
    { expireTeamRecoveryInterrupts, isRecoveryUnderWay },
    { isUltracodeActive },
    runner,
    { assessStoredTaskRecovery },
  ] = await Promise.all([
    import("./durable-runtime"),
    import("@/lib/db/agent-team-runtime"),
    import("../agent-team-runtime"),
    import("./team-recovery"),
    import("../ultracode/ultracode-trigger"),
    import("../squad/squad-lifecycle-runner"),
    import("@cognia/agent-orchestration/coordinator"),
  ])
  const child = await store.getChild(childRunId)
  const run = child && (await store.getRun(child.runId))
  const team = child && useAgentTeamStore.getState().getTeam(child.teamId)
  if (!child || !isUnfinishedChild(child) || !run || !team || isTerminalTeamStatus(run.status))
    return refused("nothing_to_retry")
  const { runId, taskId } = child
  const frozenUltracode = run.executionConstraints?.ultracode
  const plansItsOwnTasks = isUltracodeActive(
    team,
    frozenUltracode === undefined ? undefined : frozenUltracode ? "force" : "off"
  )
  // An Ultracode run dispatches its plan's steps, which are not on the board.
  if (!plansItsOwnTasks && !useAgentTeamStore.getState().tasks[taskId])
    return refused("nothing_to_retry")
  if (retrying.has(team.id)) return refused("run_busy")
  retrying.add(team.id)
  let ended: Promise<"ended"> | undefined
  try {
    if (getInflightTeamRunId(team.id) !== undefined || (await isRecoveryUnderWay(runId)))
      return refused("run_busy")

    // The guards come before the child is re-queued: a retry they refuse leaves
    // the run and its open question as they were.
    const guard = await runner.guardSquadResume(team.id, runId, { park: async () => undefined })
    if (guard.blocked)
      return refused(
        guard.blockers.some(({ code }) => code === "missing_execution_constraints")
          ? "missing_execution_constraints"
          : "squad_not_ready"
      )
    const restored = await runner.restoreSquadRunInput(team.id, runId)
    if (!restored) return refused("missing_execution_constraints")

    const epochs = new Map(
      (await store.listChildren(runId)).map((row) => [row.id, row.dispatchEpoch])
    )
    /** What the children say about the retry, once they say anything. */
    const answerOf = (children: readonly AgentTeamChildRun[]): SquadRetryOutcome | undefined => {
      // Only an executor that starts advances a child's epoch. The task can go
      // to another teammate, whose child is a new row.
      if (
        children.some(
          (row) =>
            (plansItsOwnTasks || row.taskId === taskId) &&
            (row.dispatchEpoch ?? 0) > (epochs.get(row.id) ?? 0)
        )
      )
        return { started: true }
      const latest = latestChildFor(children, taskId)
      return latest?.status === "queued" && HOST_WAIT_REASONS.has(latest.waitingReason ?? "")
        ? refused(latest.waitingReason as SquadRetryRefusal)
        : undefined
    }

    try {
      await getDurableTeamCoordinator().retryChild(childRunId, hostRef)
    } catch (error) {
      if (error instanceof RetryHostRefusedError) return refused(error.reason)
      const eligibility = await assessStoredTaskRecovery(store, runId, taskId, Date.now())
      if (!eligibility.eligible) return refused(eligibility.reason)
      // The run was told to stop, and some other member is not proven to have.
      if ((await store.getRun(runId))?.stop?.state === "unconfirmed")
        return refused("stop_unconfirmed")
      throw error
    }
    const reenter = async () => {
      // The open question is about the attempt that just ended. What still
      // waits is asked again when the run parks.
      await expireTeamRecoveryInterrupts(runId)
      const taskFilter = leavesHeldTasksAlone(await heldTaskIds(runId, taskId))
      useAgentTeamStore.getState().updateTask(taskId, {
        status: "pending",
        error: undefined,
        completedAt: undefined,
      })
      await runner.prepareSquadResume(team.id, restored)
      await runner.runSquadLifecycle({ ...restored, taskFilter, resume: true })
    }
    ended = reenter()
      .catch(() => runner.parkSquadRecovery(runId, team.id, "reentry_failed"))
      .then(
        () => "ended" as const,
        () => "ended" as const
      )
    let subscription: { unsubscribe(): void } | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const first = await Promise.race([
      ended,
      new Promise<SquadRetryOutcome>((resolve) => {
        subscription = Dexie.liveQuery(() => store.listChildren(runId)).subscribe({
          next: (children) => {
            const answer = answerOf(children)
            if (answer) resolve(answer)
          },
          // The end of the lifecycle and the wait below still answer.
          error: () => undefined,
        })
      }),
      new Promise<"waited">((resolve) => {
        timer = setTimeout(() => resolve("waited"), options.startWaitMs ?? START_WAIT_MS)
      }),
    ])
    subscription?.unsubscribe()
    clearTimeout(timer)

    if (typeof first === "object") return first
    const answer = answerOf(await store.listChildren(runId))
    if (answer) return answer
    if (first === "waited") return refused("not_started_yet")
    const eligibility = await assessStoredTaskRecovery(store, runId, taskId, Date.now())
    return refused(eligibility.eligible ? "run_ended_first" : eligibility.reason)
  } finally {
    if (ended) void ended.then(() => retrying.delete(team.id))
    else retrying.delete(team.id)
  }
}
