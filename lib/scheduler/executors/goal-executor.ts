/**
 * `goal` scheduled-task executor.
 *
 * Creates a self-driving `/goal` (ADR-0019) in a fresh background session (or
 * a supplied one) and drives its turn loop to terminal headlessly via
 * `runGoalLoopHeadless`. Requires a host with the `sidecar` capability (the
 * desktop or the headless Node backend) — the loop drives real model turns through
 * the sidecar; the gate lives in `lib/scheduler/host-support.ts`.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type {
  GoalTaskPayload,
  ScheduledTask,
  TaskExecution,
  TaskExecutorResult,
} from "@/types/scheduler"
import { assertTaskTypeSupportedOnHost } from "../host-support"
import { SSH_WORKSPACE_SCHEDULE_REFUSAL } from "../ssh-workspace-schedule"
import { resultNotSaved, runWithAgentSend, type AgentSend } from "./agent-send"
import { inConversation } from "./conversation-turn"
import { scheduledSessionAttribution } from "./session-attribution"
import { withPlannedTime } from "../planned-time"
import { whileScheduled } from "../run-cause"
import { OpenGoalInTheWayError } from "@/lib/db/goals"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

type GoalExecutionResult = TaskExecutorResult

/** Read from Dexie: the headless Node backend has no project store. Fails open, like the budget. */
async function isOwningProjectPaused(projectId: string | undefined): Promise<boolean> {
  if (!projectId) return false
  const [{ getAllProjects }, { isProjectPausedConfig }] = await Promise.all([
    import("@/lib/db/projects"),
    import("@/lib/project-coordinator/config"),
  ])
  try {
    return isProjectPausedConfig((await getAllProjects()).find((p) => p.id === projectId))
  } catch (err) {
    log.warn("Scheduler goal task: reading the workspace failed; not treating it as paused", {
      projectId,
      err: String(err),
    })
    return false
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Stops that end the work, as opposed to a time limit or this app closing. */
const CANCELLED_BY = new Set<unknown>(["user-cancelled", "task-deleted", "overlap-cancelled"])

/**
 * Settle the goal as its run ends. Left `active`, nothing would drive it and
 * no list would show it: closed when it never came to a turn or was cancelled,
 * paused for the person when its work was interrupted.
 */
async function closeUndrivenGoal(
  goalId: string,
  started: boolean,
  signal: AbortSignal,
  error: string | undefined
) {
  const { getGoalRuntime } = await import("@/lib/goal/runtime")
  const cancelled = signal.aborted && CANCELLED_BY.has(signal.reason)
  return getGoalRuntime().endBackgroundRun(
    goalId,
    started && !cancelled ? "run_failed" : "run_cancelled",
    error ?? "The scheduled run ended"
  )
}

/** Boot recovery's half of {@link closeUndrivenGoal}: the runs died with the app. */
export async function endInterruptedGoals(executionIds: ReadonlySet<string>): Promise<void> {
  const { getGoalRuntime } = await import("@/lib/goal/runtime")
  await getGoalRuntime().endInterruptedRuns(executionIds)
}

export function executeGoalTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<GoalExecutionResult> {
  return runWithAgentSend(task, execution, signal, (send) =>
    runGoalTask(task, execution, signal, send)
  )
}

async function runGoalTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal,
  send: AgentSend
): Promise<GoalExecutionResult> {
  const refused = assertTaskTypeSupportedOnHost(task.type)
  if (refused) return refused

  const payload = (task.payload ?? {}) as Partial<GoalTaskPayload>
  if (!payload.objective || !payload.objective.trim()) {
    return { success: false, error: "goal task requires `objective` in payload" }
  }
  if (signal?.aborted) {
    return { success: false, error: "Goal task aborted before start" }
  }

  // Lazy import keeps the heavy goal/runtime + db chains out of the scheduler
  // executor module graph at load time (and out of test hoisting order).
  const [
    { createSession, getSession },
    { getSettings },
    { getGoalRuntime },
    { runGoalLoopHeadless },
  ] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/db/settings"),
    import("@/lib/goal/runtime"),
    import("./goal-headless-runner"),
  ])

  let appSettings: AppSettings | null = null
  try {
    appSettings = await getSettings()
  } catch (err) {
    log.warn("Scheduler goal task: getSettings failed; continuing with no app defaults", {
      err: String(err),
    })
  }

  // 1. Resolve / create the background session.
  let sessionId: string
  if (payload.sessionId) {
    const existing = await getSession(payload.sessionId)
    if (!existing) return { success: false, error: `Session not found: ${payload.sessionId}` }
    // A conversation in a lightweight SSH workspace (ADR-0082 D1.2) runs only
    // while this desktop holds its connection; every task write refuses it as
    // a target (`../ssh-workspace-schedule.ts`), and this catches a row
    // stored before.
    if (existing.executionContext?.workspaceBinding?.kind === "ssh") {
      return { success: false, error: SSH_WORKSPACE_SCHEDULE_REFUSAL }
    }
    // A paused project's coordinator and threads run nothing (ADR-0204). The
    // chat controller refuses their sends; this loop drives turns without it,
    // so it asks the same question of the persisted workspace row.
    if (existing.projectRole && (await isOwningProjectPaused(existing.projectId))) {
      return {
        success: false,
        error: `project-paused: the target conversation belongs to a paused project (${existing.projectId})`,
      }
    }
    sessionId = existing.id
  } else {
    const session = await createSession({
      title: payload.sessionTitle ?? `${task.name} (scheduled goal)`,
      programmaticCreator: "scheduler-goal",
      kind: "direct",
      characterId: payload.characterId,
      ...(await scheduledSessionAttribution(task, execution.id)),
    })
    sessionId = session.id
  }

  const conversationId = sessionId
  const rawObjective = withPlannedTime(payload.objective, task, execution)
  return inConversation(task, conversationId, signal, async () => {
    // 2. Create the goal row (redacts the objective, persists, logs). A goal
    // already open in the conversation is somebody's unfinished work, or a
    // result nobody has judged: this run does not end it.
    let goalId: string
    try {
      const goal = await getGoalRuntime().createGoal({
        sessionId: conversationId,
        keepOpen: true,
        signal,
        characterId: payload.characterId,
        rawObjective,
        config: payload.config,
        appSettings,
        // Headless: no operator to hold turns for (ADR-0070).
        origin: "scheduler",
        schedule: {
          executionId: execution.id,
          ...(execution.cause ? { cause: execution.cause } : {}),
        },
      })
      goalId = goal.id
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
        // It is in the way until a person settles it.
        ...(err instanceof OpenGoalInTheWayError ? { retryable: false } : {}),
      }
    }

    log.info("Scheduler goal task → headless loop", {
      taskId: task.id,
      executionId: execution.id,
      sessionId: conversationId,
      goalId,
    })

    // 3. Drive the loop to terminal. Its turns run unattended: a tool that needs
    // approval parks for a person, and one nobody answers pauses the goal
    // `needs_approval` with the tools named in the error and listed below.
    // A session created here for a task that names no workspace is only filed in
    // one (`scheduledSessionAttribution`). That is not the task's workspace, so
    // the loop resolves with none rather than with it.
    const unboundRun = !payload.sessionId && !task.projectId
    const loop = whileScheduled(conversationId, execution.cause, () =>
      runGoalLoopHeadless({
        sessionId: conversationId,
        goalId,
        appSettings,
        signal,
        send,
        ...(unboundRun ? { workspace: "none" as const } : {}),
        // Unattended (ADR-0224): requests park for a person, and every turn
        // carries the task's permission profile.
        unattended: {
          label: `Scheduled task: ${task.name}`,
          ...(payload.permissionProfile ? { permissionProfile: payload.permissionProfile } : {}),
        },
      })
    )
    const result = await loop.catch(async (error) => {
      await closeUndrivenGoal(goalId, send.sent, signal, errorText(error))
      throw error
    })
    const closed = await closeUndrivenGoal(goalId, send.sent, signal, result.error)
    if (closed.changed && !send.sent) {
      // No turn ran, so there is nothing of the goal to go on with: what failed
      // is the task, which says why and may be tried again.
      return {
        success: false,
        error: result.error ?? "The goal ended before its first turn",
        output: { sessionId: conversationId, turns: result.turns },
      }
    }
    const status = closed.goal?.status ?? result.status

    const success = status === "completed"
    // A goal paused for approval is waiting on a person. Retrying would create a
    // fresh goal and drive its loop into the same denial.
    const needsApproval =
      !success && (result.exit === "needs_approval" || result.awaitingAcceptance === true)
    const output = {
      goalId,
      sessionId: conversationId,
      status,
      turns: result.turns,
      ...(result.awaitingAcceptance ? { awaitingAcceptance: true } : {}),
      lastResponse: result.lastResponse,
      ...(result.exit ? { exit: result.exit } : {}),
      ...(result.needsApproval ? { needsApproval: result.needsApproval } : {}),
    }
    if (result.notSaved) return resultNotSaved(result.error, output)
    return {
      success,
      // Whoever stopped or paused the goal did not ask for another one.
      ...(success ? {} : { retryable: false }),
      ...(needsApproval ? { terminalReason: "needs-approval" as const } : {}),
      ...(result.awaitingAcceptance ? { acceptance: "pending" as const } : {}),
      output,
      ...(success
        ? {}
        : {
            error:
              result.error ??
              (result.awaitingAcceptance
                ? "Goal is awaiting user acceptance of its result"
                : `Goal ended with status: ${status}`),
          }),
    }
  })
}
