/**
 * What a Squad run's collaboration view is drawn from (ADR-0278): the run's
 * own durable record, read once and shipped as plain data, so this device and
 * a paired one draw the same picture.
 *
 * Everything here is keyed on the run. Two runs of one Squad never share a
 * row, except the fallback below for runs recorded before the plan was: their
 * task names come from the Squad's board and are marked as such.
 *
 * The trajectory is read behind a cursor. It is append-only and by far the
 * largest part, so a live view asks for what it has not seen; the rest is
 * small and sent whole.
 */

import {
  readCollaborationRecord,
  type CollaborationMember,
  type CollaborationRecord,
  type CollaborationTask,
} from "@cognia/agent-orchestration/collaboration-events"
import type {
  AgentTeamChildRun,
  AgentTeamChildStatus,
  AgentTeamEvidence,
  AgentTeamEvidenceKind,
  AgentTeamRunStatus,
  AgentTeamSteeringStatus,
  AgentTeamTrajectoryEvent,
} from "@cognia/agent-orchestration/records"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import {
  getAgentTeamContent,
  getAgentTeamEvidence,
  getAgentTeamRun,
  listAgentTeamChildRuns,
  listAgentTeamEvidence,
  listAgentTeamSteeringReceipts,
} from "@/lib/db/agent-team-runtime"
import { getExecutionRun } from "@/lib/db/execution-runs"
import {
  breakDownRunCalls,
  listRunModelCalls,
  type RunCallBreakdown,
} from "@/lib/db/run-model-calls"
import { listApprovedBudgetExtensions } from "@/lib/execution/budget-extensions"
import { getDb } from "@/lib/db/schema"
import { loadPort } from "@/lib/modules/ports"
import type { BotDispatchPort, BotRunExchange } from "@/types/modules/ports/bot-dispatch"

/** Trajectory rows one read scans. A longer record arrives over several reads. */
export const COLLABORATION_PAGE = 2_000
/** Materials listed for one run, newest kept. */
export const COLLABORATION_MATERIALS = 500
/** Longest material text handed out. */
export const MATERIAL_TEXT_CHARS = 60_000
/** Runs one exchange is followed through before its total is only a floor. */
const CHAIN_RUNS = 500

export type RunAttemptPhase = "queued" | "started" | "paused" | "completed" | "failed"

/** One attempt of one task by one teammate moving on. */
export interface RunAttemptEvent {
  kind: "attempt"
  sequence: number
  at: number
  attemptId: string
  phase: RunAttemptPhase
  tokens?: number
  error?: string
}

/** A person or the Host paused, resumed, stopped or instructed the run. */
export interface RunControlEvent {
  kind: "control"
  sequence: number
  at: number
  action: string
}

export type RunCollaborationEvent = CollaborationRecord | RunAttemptEvent | RunControlEvent

/** A teammate's work on a task. A retry continues the same row. */
export interface RunAttempt {
  id: string
  taskId: string
  memberId: string
  status: AgentTeamChildStatus
  attempt: number
  waitingReason?: string
  error?: string
  runtime?: string
  tokens: number
  costUsd?: number
  /** Turns that reported no tokens, so `tokens` is a floor. */
  unmeteredTurns?: number
  createdAt: number
  startedAt?: number
  completedAt?: number
}

/** What became of one instruction sent to a working teammate. */
export interface RunInstruction {
  id: string
  attemptId: string
  status: AgentTeamSteeringStatus
  reason?: string
  createdAt: number
  updatedAt: number
}

export interface RunMaterial {
  id: string
  taskId: string
  attemptId?: string
  kind: AgentTeamEvidenceKind
  title: string
  status?: "passed" | "failed" | "unknown"
  url?: string
  /** Its content is kept on the Host and can be opened. */
  hasContent: boolean
  createdAt: number
}

/** A run this one was started by or started, or a party it exchanged messages with. */
export interface RunDock {
  id: string
  side: "upstream" | "downstream"
  link: "request" | "notice" | "started"
  /** The other party's name, or the other run's title. */
  name: string
  kind: "bot" | "squad" | "run"
  subject?: string
  /** A peer message's own status, or the linked run's. */
  status: string
  at: number
  settledAt?: number
  /** The run to open. Absent until the receiver has started. */
  runId?: string
}

/** What a whole exchange cost: every Bot and Squad run it passed through. */
export interface RunChainUsage {
  runs: number
  tokens: number
  costUsd: number
  /** Some of it was not reported or could not be priced: the figures are a floor. */
  partial: boolean
}

export interface RunCollaborationSource {
  run: {
    id: string
    teamId: string
    objective: string
    status: AgentTeamRunStatus
    reason?: string
    tokens: number
    costUsd?: number
    unmeteredTurns?: number
    /** The token limit, with what a person has added to it since. */
    maxTokens?: number
    createdAt: number
    startedAt?: number
    completedAt?: number
    updatedAt: number
  }
  /** Oldest first, each with the sequence it was recorded under. */
  events: RunCollaborationEvent[]
  /** The last row read; pass it back to continue. */
  cursor: number
  /** False while the record goes on past this page. */
  complete: boolean
  attempts: RunAttempt[]
  instructions: RunInstruction[]
  materials: RunMaterial[]
  /** Older materials left out of the list. */
  omittedMaterials: number
  docks: RunDock[]
  chain?: RunChainUsage
  /**
   * Where the tokens went, up to this moment. Absent for a run from before its
   * calls were recorded, and once they are pruned.
   */
  calls?: RunCallBreakdown
  /**
   * Names and links from the Squad's board, for a run that recorded no plan.
   * They are today's, not necessarily what the run saw. Sent with the first
   * page only.
   */
  board?: { tasks: CollaborationTask[]; members: CollaborationMember[] }
}

const ATTEMPT_PHASES: Partial<Record<AgentTeamTrajectoryEvent["kind"], RunAttemptPhase>> = {
  child_created: "queued",
  model_turn_started: "started",
  model_turn_completed: "completed",
  child_completed: "completed",
  child_failed: "failed",
}

function attemptPhase(event: AgentTeamTrajectoryEvent): RunAttemptPhase | undefined {
  if (event.kind === "checkpoint") return event.payload?.paused === true ? "paused" : undefined
  return ATTEMPT_PHASES[event.kind]
}

/** One trajectory row as the view knows it; tool calls and checkpoints are not its business. */
export function readRunCollaborationEvent(
  event: AgentTeamTrajectoryEvent
): RunCollaborationEvent | undefined {
  const record = readCollaborationRecord(event)
  if (record) return record
  const base = { sequence: event.sequence, at: event.createdAt }
  const phase = attemptPhase(event)
  if (phase && event.childRunId) {
    const usage = event.payload?.usage as { totalTokens?: unknown } | undefined
    return {
      kind: "attempt",
      ...base,
      attemptId: event.childRunId,
      phase,
      ...(typeof usage?.totalTokens === "number" ? { tokens: usage.totalTokens } : {}),
      ...(typeof event.payload?.error === "string" ? { error: event.payload.error } : {}),
    }
  }
  if (event.kind === "run_controlled" && typeof event.payload?.action === "string") {
    return { kind: "control", ...base, action: event.payload.action }
  }
  return undefined
}

function toAttempt(child: AgentTeamChildRun): RunAttempt {
  const { resourceUsage: usage } = child
  return {
    id: child.id,
    taskId: child.taskId,
    memberId: child.teammateId,
    status: child.status,
    attempt: child.attempt,
    ...(child.waitingReason ? { waitingReason: child.waitingReason } : {}),
    ...(child.error ? { error: child.error } : {}),
    ...(child.runtime ? { runtime: child.runtime } : {}),
    tokens: usage.totalTokens,
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    ...(usage.unmeteredTurns ? { unmeteredTurns: usage.unmeteredTurns } : {}),
    createdAt: child.createdAt,
    ...(child.startedAt !== undefined ? { startedAt: child.startedAt } : {}),
    ...(child.completedAt !== undefined ? { completedAt: child.completedAt } : {}),
  }
}

/** Every tool call leaves an activity or command row; those are steps, not results. */
function isMaterial(evidence: AgentTeamEvidence): boolean {
  return evidence.kind !== "activity" && evidence.kind !== "command"
}

function toMaterial(evidence: AgentTeamEvidence): RunMaterial {
  return {
    id: evidence.id,
    taskId: evidence.taskId,
    ...(evidence.childRunId ? { attemptId: evidence.childRunId } : {}),
    kind: evidence.kind,
    title: evidence.title,
    ...(evidence.status ? { status: evidence.status } : {}),
    ...(evidence.url ? { url: evidence.url } : {}),
    hasContent: Boolean(evidence.contentHash),
    createdAt: evidence.createdAt,
  }
}

async function readEvents(runId: string, after: number) {
  const rows = await getDb()
    .agentTeamTrajectory.where("[runId+sequence]")
    .between([runId, after], [runId, Infinity], false, true)
    .limit(COLLABORATION_PAGE)
    .toArray()
  return {
    events: rows.flatMap((row) => readRunCollaborationEvent(row) ?? []),
    cursor: rows.at(-1)?.sequence ?? after,
    complete: rows.length < COLLABORATION_PAGE,
  }
}

async function readBoard(
  teamId: string,
  attempts: readonly RunAttempt[]
): Promise<RunCollaborationSource["board"]> {
  const db = getDb()
  const worked = new Set(attempts.map((attempt) => attempt.taskId))
  const present = new Set(attempts.map((attempt) => attempt.memberId))
  const [tasks, members] = await Promise.all([
    db.agentTeamTasks.bulkGet([...worked]),
    db.agentTeammates.where("teamId").equals(teamId).toArray(),
  ])
  return {
    tasks: tasks.flatMap((task) =>
      task
        ? [
            {
              id: task.id,
              title: task.title,
              dependencies: task.dependencies.filter((id) => worked.has(id)),
              status: task.status,
              order: task.order,
              ...(task.stage ? { stage: task.stage } : {}),
              ...(task.assignedTo ? { assignedTo: task.assignedTo } : {}),
            },
          ]
        : []
    ),
    members: members
      .filter((member) => present.has(member.id))
      .map((member) => ({ id: member.id, name: member.name, role: member.role })),
  }
}

/** What the Bot plane knows of the runs around this one. No Bots, nothing to ask. */
type Bots = Pick<BotDispatchPort, "runExchanges" | "runSpend">
const NO_BOTS: Bots = {
  runExchanges: async () => [],
  runSpend: async () => ({ tokens: 0, costUsd: 0, partial: true }),
}

function exchangeDock(exchange: BotRunExchange, executionRunId: string): RunDock {
  const sent = exchange.sourceRunId === executionRunId
  const other = sent ? exchange.to : exchange.from
  const runId = sent ? (exchange.targetRunId ?? exchange.delegationRunId) : exchange.sourceRunId
  return {
    id: exchange.id,
    side: sent ? "downstream" : "upstream",
    link: exchange.kind,
    ...other,
    ...(exchange.subject ? { subject: exchange.subject } : {}),
    status: exchange.status,
    at: exchange.createdAt,
    ...(exchange.settledAt !== undefined ? { settledAt: exchange.settledAt } : {}),
    ...(runId ? { runId } : {}),
  }
}

const RUN_DOCK_KINDS: Partial<Record<ExecutionRun["kind"], RunDock["kind"]>> = {
  bot: "bot",
  team: "squad",
}

function runDock(run: ExecutionRun, side: RunDock["side"]): RunDock {
  return {
    id: `${side}:${run.id}`,
    side,
    link: "started",
    name: run.title,
    kind: RUN_DOCK_KINDS[run.kind] ?? "run",
    status: run.status,
    at: run.startedAt,
    ...(run.endedAt !== undefined ? { settledAt: run.endedAt } : {}),
    runId: run.id,
  }
}

/** The run at the head of the exchange, across the requests that link runs of different parties. */
async function chainRoot(start: ExecutionRun, bots: Bots): Promise<ExecutionRun> {
  const seen = new Set<string>()
  let current = start
  while (!seen.has(current.id) && seen.size < CHAIN_RUNS) {
    seen.add(current.id)
    const { id } = current
    const request =
      current.kind === "delegation" && !current.parentRunId
        ? (await bots.runExchanges([id])).find((item) => item.delegationRunId === id)
        : undefined
    const above = current.parentRunId ?? request?.sourceRunId
    const parent = above ? await getExecutionRun(above) : undefined
    if (!parent) break
    current = parent
  }
  return current
}

interface ChainRun {
  run: ExecutionRun
  /** The nearest Bot or Squad run above it that is not itself. */
  under?: string
}

async function chainRuns(
  root: ExecutionRun,
  bots: Bots
): Promise<{ runs: ChainRun[]; truncated: boolean }> {
  const db = getDb()
  const runs: ChainRun[] = [{ run: root }]
  const seen = new Set([root.id])
  for (let start = 0; start < runs.length && runs.length < CHAIN_RUNS;) {
    const level = runs.slice(start)
    start = runs.length
    const ids = level.map(({ run }) => run.id)
    const byId = new Map(level.map((entry) => [entry.run.id, entry]))
    const [children, exchanges] = await Promise.all([
      db.executionRuns.where("parentRunId").anyOf(ids).toArray(),
      bots.runExchanges(ids),
    ])
    const requests = exchanges.filter(
      (item) => item.delegationRunId && item.sourceRunId && byId.has(item.sourceRunId)
    )
    const carried = await db.executionRuns.bulkGet(requests.map((item) => item.delegationRunId!))
    const add = (run: ExecutionRun | undefined, parentId: string | undefined) => {
      if (!run || seen.has(run.id)) return
      seen.add(run.id)
      const parent = parentId ? byId.get(parentId) : undefined
      const party = parent && (parent.run.kind === "bot" || parent.run.kind === "team")
      const under = party ? parent.run.id : parent?.under
      runs.push({ run, ...(under ? { under } : {}) })
    }
    for (const child of children) add(child, child.parentRunId)
    carried.forEach((run, index) => add(run, requests[index].sourceRunId))
  }
  return { runs, truncated: runs.length >= CHAIN_RUNS }
}

async function chainUsage(
  runs: readonly ChainRun[],
  truncated: boolean,
  bots: Bots
): Promise<RunChainUsage> {
  const total: RunChainUsage = { runs: 0, tokens: 0, costUsd: 0, partial: truncated }
  for (const { run } of runs) {
    if (run.kind === "team") {
      total.runs += 1
      const usage = run.latestSnapshot?.usage
      total.tokens += usage?.totalTokens ?? 0
      total.costUsd += usage?.costUsd ?? 0
      if (usage?.unmeteredTurns || usage?.unpricedTurns) total.partial = true
    } else if (run.kind === "bot") {
      total.runs += 1
      const spend = await bots.runSpend(run.id)
      total.tokens += spend.tokens
      total.costUsd += spend.costUsd
      if (spend.partial) total.partial = true
    }
  }
  return total
}

async function readNeighbours(
  self: ExecutionRun
): Promise<Pick<RunCollaborationSource, "docks" | "chain">> {
  // Wrapped, as Dexie asks of any promise that is not its own: a live query
  // loses track of what it reads after awaiting one directly.
  const bots = (await Promise.resolve(loadPort("bot-dispatch"))) ?? NO_BOTS
  const [parent, exchanges, root] = await Promise.all([
    self.parentRunId ? getExecutionRun(self.parentRunId) : undefined,
    bots.runExchanges([self.id]),
    chainRoot(self, bots),
  ])
  const { runs, truncated } = await chainRuns(root, bots)
  const docks = exchanges.map((exchange) => exchangeDock(exchange, self.id))
  // A request already names who asked; its commitment row would say it twice.
  const asked = docks.some((dock) => dock.side === "upstream" && dock.link === "request")
  if (parent && !(asked && parent.kind === "delegation")) docks.unshift(runDock(parent, "upstream"))
  const carried = new Set(exchanges.flatMap((exchange) => exchange.targetRunId ?? []))
  for (const { run, under } of runs) {
    if (under === self.id && RUN_DOCK_KINDS[run.kind] && !carried.has(run.id))
      docks.push(runDock(run, "downstream"))
  }
  const chain = await chainUsage(runs, truncated, bots)
  return { docks, ...(chain.runs > 1 ? { chain } : {}) }
}

/**
 * A Squad run's collaboration, or `undefined` when `executionRunId` names no
 * Squad run this device holds. `after` is the cursor of an earlier read.
 */
export async function readRunCollaboration(
  executionRunId: string,
  after = 0
): Promise<RunCollaborationSource | undefined> {
  const self = await getExecutionRun(executionRunId)
  const run = self?.kind === "team" ? await getAgentTeamRun(self.sourceId) : undefined
  if (!self || !run) return undefined
  const [page, children, receipts, evidence, neighbours, calls, extensions] = await Promise.all([
    readEvents(run.id, after),
    listAgentTeamChildRuns(run.id),
    listAgentTeamSteeringReceipts(run.id),
    listAgentTeamEvidence(run.id),
    readNeighbours(self),
    listRunModelCalls(self.id),
    listApprovedBudgetExtensions(self.id),
  ])
  const breakdown = breakDownRunCalls(calls)
  const attempts = children.map(toAttempt)
  // A run records its plan before anything else, so the first page settles it.
  const planned = after > 0 || page.events.some((event) => event.kind === "plan_recorded")
  const materials = evidence.filter(isMaterial).map(toMaterial)
  const usage = run.resourceUsage
  const maxTokens = run.executionConstraints?.teamConfig?.tokenBudget
  return {
    run: {
      id: run.id,
      teamId: run.teamId,
      objective: run.objective,
      status: run.status,
      ...(run.recoveryReason ? { reason: run.recoveryReason } : {}),
      tokens: usage?.totalTokens ?? 0,
      ...(usage?.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
      ...(usage?.unmeteredTurns ? { unmeteredTurns: usage.unmeteredTurns } : {}),
      ...(maxTokens
        ? { maxTokens: extensions.reduce((sum, item) => sum + item.extraTokens, maxTokens) }
        : {}),
      createdAt: run.createdAt,
      ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
      ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
      updatedAt: run.updatedAt,
    },
    ...page,
    attempts,
    instructions: receipts.map((receipt) => ({
      id: receipt.id,
      attemptId: receipt.childRunId,
      status: receipt.status,
      ...(receipt.reason ? { reason: receipt.reason } : {}),
      createdAt: receipt.createdAt,
      updatedAt: receipt.updatedAt,
    })),
    materials: materials.slice(-COLLABORATION_MATERIALS),
    omittedMaterials: Math.max(0, materials.length - COLLABORATION_MATERIALS),
    ...neighbours,
    ...(breakdown ? { calls: breakdown } : {}),
    ...(planned ? {} : { board: await readBoard(run.teamId, attempts) }),
  }
}

export interface RunMaterialText {
  text: string
  /** Shortened to `MATERIAL_TEXT_CHARS`. */
  truncated: boolean
}

/** The text of one of the run's materials; `undefined` for a picture, or once it was pruned. */
export async function readRunMaterial(
  executionRunId: string,
  materialId: string
): Promise<RunMaterialText | undefined> {
  const [self, [evidence]] = await Promise.all([
    getExecutionRun(executionRunId),
    getAgentTeamEvidence([materialId]),
  ])
  if (!evidence?.contentHash || self?.kind !== "team" || evidence.runId !== self.sourceId)
    return undefined
  const content = await getAgentTeamContent(evidence.contentHash)
  if (!content || !/^(text\/|application\/json)/.test(content.mimeType)) return undefined
  const text = new TextDecoder().decode(content.data)
  return {
    text: text.slice(0, MATERIAL_TEXT_CHARS),
    truncated: text.length > MATERIAL_TEXT_CHARS,
  }
}
