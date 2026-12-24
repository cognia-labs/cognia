/** One run's existing journal and approval artifacts; no secondary read store. */
import { getDb } from "@/lib/db/schema"
import { getExecutionRun, listVisibleExecutionRunEvents } from "@/lib/db/execution-runs"
import { flattenTree, readRunSubtree } from "@/lib/execution/run-tree"
import { BOT_RUN_RESULT_STEP, getBotRunStep } from "@/lib/db/bot-run-steps"
import { summarizeBotRunCost, type BotRunCostSummary } from "@/lib/bot/runtime/run-cost"
import {
  readRunCollaboration,
  readRunMaterial,
  type RunCollaborationSource,
  type RunMaterialText,
} from "@/lib/execution/run-collaboration-source"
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

export interface ExecutionRunDetailRequest {
  runId: string
  /** Read a Squad run's collaboration from this sequence on. */
  collaborationAfter?: number
  /** Read the text of one of its materials. */
  materialId?: string
}

/** What a paired device's `execution_run_detail` answers with. */
export interface ExecutionRunDetailResponse extends ExecutionRunDetailSources {
  collaboration?: RunCollaborationSource
  material?: RunMaterialText
}

/**
 * The paired device's read. A collaboration or material request returns that
 * part alone: the journal is polled by the pane around it already.
 */
export async function readExecutionRunDetailForDevice(
  request: ExecutionRunDetailRequest
): Promise<ExecutionRunDetailResponse> {
  const { runId, collaborationAfter, materialId } = request
  if (collaborationAfter === undefined && materialId === undefined)
    return readExecutionRunDetailSources(runId)
  assertRunId(runId)
  const [collaboration, material] = await Promise.all([
    collaborationAfter === undefined ? undefined : readRunCollaboration(runId, collaborationAfter),
    materialId === undefined ? undefined : readRunMaterial(runId, materialId),
  ])
  return {
    events: [],
    interrupts: [],
    ...(collaboration ? { collaboration } : {}),
    ...(material ? { material } : {}),
  }
}

function assertRunId(runId: string): void {
  if (typeof runId !== "string" || !runId.trim() || runId.length > 256) {
    throw new Error("execution_run_detail requires a valid runId")
  }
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
  assertRunId(runId)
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
