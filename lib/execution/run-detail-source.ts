/** One run's existing journal and approval artifacts; no secondary read store. */
import { getDb } from "@/lib/db/schema"
import { getExecutionRun, listVisibleExecutionRunEvents } from "@/lib/db/execution-runs"
import { flattenTree, readRunSubtree } from "@/lib/execution/run-tree"
import { BOT_RUN_RESULT_STEP, getBotRunStep } from "@/lib/db/bot-run-steps"
import { summarizeBotRunCost, type BotRunCostSummary } from "@/lib/bot/runtime/run-cost"
import type {
  ExecutionRun,
  ExecutionRunInterrupt,
  RunEvent,
} from "@cognia/plugin-contract/types/execution/run"
import type { BotHandlerResultV1 } from "@cognia/plugin-contract/types/bot/run"

export interface ExecutionRunDetailSources {
  run?: ExecutionRun
  events: RunEvent[]
  interrupts: ExecutionRunInterrupt[]
  botResult?: BotHandlerResultV1
  /** A Bot run's model spend from its cost ledger; absent when it made no model call. */
  botCost?: BotRunCostSummary
}

async function readBotChildToolApprovals(botRunId: string): Promise<ExecutionRunInterrupt[]> {
  const subtree = await readRunSubtree(botRunId)
  if (!subtree || subtree.children.length === 0) return []
  const agentTurnChildIds = flattenTree(subtree.children)
    .map((node) => node.item)
    .filter((child) => child.kind === "agent-turn")
    .map((child) => child.id)
  if (agentTurnChildIds.length === 0) return []
  const rows = await getDb()
    .executionRunInterrupts.where("runId")
    .anyOf(agentTurnChildIds)
    .toArray()
  return rows.filter((row) => row.type === "tool_approval")
}

export async function readExecutionRunDetailSources(
  runId: string,
  includePrivate = false
): Promise<ExecutionRunDetailSources> {
  if (typeof runId !== "string" || !runId.trim() || runId.length > 256) {
    throw new Error("execution_run_detail requires a valid runId")
  }
  const run = await getExecutionRun(runId)
  if (!run) return { events: [], interrupts: [] }
  const [events, ownInterrupts, result, cost, childInterrupts] = await Promise.all([
    listVisibleExecutionRunEvents(runId, includePrivate),
    getDb().executionRunInterrupts.where("runId").equals(runId).toArray(),
    run.kind === "bot" ? getBotRunStep(runId, BOT_RUN_RESULT_STEP) : undefined,
    run.kind === "bot" ? summarizeBotRunCost(runId) : undefined,
    run.kind === "bot" ? readBotChildToolApprovals(runId) : Promise.resolve([]),
  ])
  const interrupts = [...ownInterrupts, ...childInterrupts].sort(
    (left, right) => right.createdAt - left.createdAt
  )
  return {
    run,
    events,
    interrupts,
    ...(result?.status === "completed" ? { botResult: result.output as BotHandlerResultV1 } : {}),
    ...(cost && cost.invocations > 0 ? { botCost: cost } : {}),
  }
}
