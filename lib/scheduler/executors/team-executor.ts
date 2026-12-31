/**
 * Runs a scheduled Agent Team through the canonical durable lifecycle.
 * Each scheduler execution keeps a stable run ID and forwards cancellation to
 * that exact run. Completion reads the durable run record, since the mutable
 * team definition can already reflect a newer execution.
 */

import type {
  AgentTeamTaskPayload,
  ScheduledTask,
  TaskExecution,
  TaskExecutorResult,
} from "@/types/scheduler"
import { assertTaskTypeSupportedOnHost } from "../host-support"
import { runWithAgentSend, type AgentSend } from "./agent-send"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

type TeamExecutionResult = TaskExecutorResult

export function executeAgentTeamTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<TeamExecutionResult> {
  return runWithAgentSend(task, execution, signal, (send) =>
    runAgentTeamTask(task, execution, signal, send)
  )
}

async function runAgentTeamTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal,
  send: AgentSend
): Promise<TeamExecutionResult> {
  // Host gate: every teammate turn goes through the sidecar. A browser-only
  // shell has none, so refuse with the structured reason rather than letting
  // the team runtime fail turn by turn.
  const refused = assertTaskTypeSupportedOnHost(task.type)
  if (refused) return refused

  const payload = (task.payload ?? {}) as Partial<AgentTeamTaskPayload>
  if (!payload.teamId || !payload.teamId.trim()) {
    return { success: false, error: "agent-team task requires `teamId` in payload" }
  }

  // Lazy import keeps the heavy agent-team runtime chain out of the scheduler
  // executor module graph at load time (and out of test hoisting order).
  const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")

  const team = useAgentTeamStore.getState().teams[payload.teamId]
  if (!team) {
    return {
      success: false,
      error: `team not found: ${payload.teamId} (define or persist the team before scheduling it)`,
    }
  }

  if (signal?.aborted) {
    return { success: false, error: "Agent-team task aborted before start" }
  }

  log.info("Scheduler agent-team task → runSquadToEnd", {
    taskId: task.id,
    executionId: execution.id,
    teamId: payload.teamId,
    ultracode: payload.ultracode,
  })

  const [{ runSquadToEnd, SquadRunRefusedError }, { buildSquadStartInput }] = await Promise.all([
    import("@/lib/squads/squad/run-squad-to-end"),
    import("@/lib/squads/squad/build-start-input"),
  ])
  try {
    const runId = `run_team_scheduled_${execution.id}`
    await send.begin({ teamId: payload.teamId, runId })
    // The execution id keys the run, so a re-fired execution waits on the
    // run it already started instead of starting another.
    const end = await runSquadToEnd(
      buildSquadStartInput({
        squadId: payload.teamId,
        runId,
        ...(typeof payload.ultracode === "boolean" ? { ultracode: payload.ultracode } : {}),
        surface: {
          kind: "scheduler",
          ...(execution.cause ? { cause: execution.cause } : {}),
        },
      }),
      { ...(signal ? { signal } : {}) }
    )
    const success = end.status === "completed"
    return {
      success,
      output: {
        teamId: payload.teamId,
        runId: end.start.runId,
        executionRunId: end.start.executionRunId,
        status: end.status,
        ...(end.reason ? { reason: end.reason } : {}),
      },
      ...(success ? {} : { error: `Team ended with status: ${end.status}` }),
    }
  } catch (err) {
    if (err instanceof SquadRunRefusedError) send.withdraw()
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}
