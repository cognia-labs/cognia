/**
 * Puts a turn the lead takes for a run on that run's account (ADR-0278).
 *
 * A member's turn is accounted for by its dispatch. The lead's own turns
 * (planning, reviewing a result, picking between results) are plain model calls
 * around the dispatches, and used to reach neither the run's total nor its
 * budget, so a run that was mostly review looked cheap.
 */

import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import { endSpan, startSpan } from "@cognia/agent-trace/emitter"
import { recordLeadSpend } from "@cognia/agent-orchestration/usage"
import { toTraceparent } from "@/lib/agent-trace/trace-context"
import type { RunCallPhase } from "@/lib/db/run-model-calls"
import { recordTeamUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import { agentTeamExecutionRunId, reportTeamRunUsage } from "@/lib/execution/agent-team-bridge"
import { openTurnMeter, type TurnMeter } from "@/lib/usage/turn-meter"
import { getDurableTeamCoordinator } from "../durable/durable-runtime"
import type { TeamRunContext } from "../team-run-context"
import {
  normalizeTeammateUsage,
  teammateSpanUsage,
  teammateTurnCost,
  teammateUsageRow,
  type TeammateServedBy,
  type TeammateTurnBilling,
} from "../teammate/teammate-usage"

export interface LeadTurn {
  /** The Squad run's own id. */
  runId: string
  team: Pick<AgentTeam, "projectId">
  lead: { id: string; name: string }
  phase: RunCallPhase
  /** The task the turn is about: the result it reviews. */
  taskId?: string
  /** The run's budget, once the run has one. Planning comes before it. */
  budget?: Pick<TeamRunContext["budget"], "add">
}

/** Run a lead's turn with an account of its calls. The turn's answer and errors pass through. */
export async function accountLeadTurn<T extends { usage?: unknown; servedBy?: TeammateServedBy }>(
  turn: LeadTurn,
  run: (accounting: TurnMeter) => Promise<T>
): Promise<T> {
  const { runId, team, lead, phase, taskId, budget } = turn
  const span = startSpan({
    operationName: "invoke_agent",
    providerName: "cognia.team",
    surface: "agent-team",
    sessionId: runId,
    agentId: lead.id,
    agentName: lead.name,
  })
  const meter = openTurnMeter({
    runId: agentTeamExecutionRunId(runId),
    phase,
    memberId: lead.id,
    ...(taskId ? { taskId } : {}),
    traceparent: toTraceparent({ traceId: span.traceId, rootSpanId: span.spanId }),
    ...(budget ? { draw: (tokens) => budget.add(tokens) } : {}),
  })
  const settle = async (answer?: T, error?: unknown) => {
    const spent = meter.settle(normalizeTeammateUsage(answer?.usage))
    const billing: TeammateTurnBilling = {
      kind: "priced",
      servedBy: answer?.servedBy ?? meter.servedBy(),
    }
    endSpan(span.spanId, {
      ...(spent ? { usage: teammateSpanUsage(spent) } : {}),
      ...(billing.servedBy?.modelId ? { responseModel: billing.servedBy.modelId } : {}),
      ...(error !== undefined
        ? {
            errorType: error instanceof Error ? error.name : "Error",
            errorMessage: error instanceof Error ? error.message : String(error),
          }
        : {}),
    })
    // Nothing was sent, so there is nothing to account for.
    if (!spent && error !== undefined) return
    const cost = teammateTurnCost({ ...(spent ? { usage: spent } : {}), billing })
    const row = teammateUsageRow({ ...(spent ? { usage: spent } : {}), billing })
    if (row) {
      swallowUsageWrite(
        recordTeamUsage({
          runId,
          teammateId: lead.id,
          taskId: `lead:${phase}`,
          attemptId: span.spanId,
          usage: { ...row, ...(team.projectId ? { projectId: team.projectId } : {}) },
        })
      )
    }
    const at = Date.now()
    const usage = await recordLeadSpend(
      getDurableTeamCoordinator().store,
      runId,
      {
        ...(spent ? { tokens: spent } : {}),
        ...(spent?.incomplete ? { incomplete: true } : {}),
        ...(cost?.known ? { costUsd: cost.costUsd } : {}),
      },
      at
    )
    if (usage) await reportTeamRunUsage(runId, usage, at)
  }
  let answer: T
  try {
    answer = await run(meter)
  } catch (error) {
    // The account never replaces the failure it is about.
    await settle(undefined, error).catch(() => undefined)
    throw error
  }
  await settle(answer).catch(() => undefined)
  return answer
}
