import Dexie, { type Subscription } from "dexie"
import type { ChatSession } from "@cognia/agent-config-types"
import { getDb, withDbReopenRetry } from "@/lib/db/schema"
import {
  appendRunEventInsideTransaction,
  appendRunEventsInsideTransaction,
  createExecutionRun,
  getExecutionRun,
  putExecutionRunBinding,
  semanticRunEvent,
  type AppendRunEventInput,
} from "@/lib/db/execution-runs"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { recordedRunMetadata } from "./acting-authority"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import type { AgentPlan, PlanStepStatus } from "@cognia/plugin-contract/types/agent/plan"
import {
  isTerminalRunStatus,
  type ExecutionRunKind,
  type ExecutionRunStatus,
  type RunEventType,
  type RunStepStatus,
} from "@cognia/plugin-contract/types/execution/run"

type AgentStateKind = Extract<ExecutionRunKind, "goal" | "plan">

export function agentStateExecutionRunId(kind: AgentStateKind, sourceId: string): string {
  return `execution:${kind}:${sourceId}`
}

function bindingId(runId: string, adapterId: string, conversationKey: string): string {
  return `execution-binding:${runId}:${adapterId}:${conversationKey}`
}

function currentDatabaseGuard(): () => boolean {
  const database = getDb()
  return () => getDb() === database
}

function assertCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new Dexie.AbortError("Execution projection database changed")
}

/**
 * Bind an execution run to the IM conversation that started it.
 *
 * Exported because the Agent Team bridge needs the identical rules — the
 * `liveActivity` opt-out, the delivery-target resolution, and the idempotent
 * id — and a second copy would drift. The opt-out hides the card
 * (`deliveryMode: "none"`), it never drops the row: `/delegate`, `/handoff`,
 * a typed stop and `callback-authorization` all find the chat's run by it.
 */
export async function ensureConnectorRunBinding(
  runId: string,
  projectId: string | undefined,
  session: ChatSession,
  isCurrent = currentDatabaseGuard()
): Promise<void> {
  const platformBinding = session.platformBinding
  if (!platformBinding) return
  const override = await readForResolution(platformBinding.conversationKey)
  assertCurrent(isCurrent)
  const deliveryTarget =
    platformBinding.deliveryTarget ??
    (await getConnectorConversationState(platformBinding.conversationKey))?.deliveryTarget
  assertCurrent(isCurrent)
  if (!deliveryTarget) return
  const id = bindingId(runId, platformBinding.adapterId, platformBinding.conversationKey)
  if (await getDb().executionRunBindings.get(id)) return
  assertCurrent(isCurrent)
  const now = Date.now()
  await putExecutionRunBinding({
    id,
    runId,
    ...(projectId ? { projectId } : {}),
    adapterId: platformBinding.adapterId,
    conversationKey: platformBinding.conversationKey,
    status: "active",
    deliveryMode: override?.liveActivity === false ? "none" : "native",
    ...(deliveryTarget.sourceMessageId ? { sourceMessageId: deliveryTarget.sourceMessageId } : {}),
    deliveryTarget,
    lastProjectedRevision: 0,
    createdAt: now,
    updatedAt: now,
  })
}

async function ensureRun(
  input: {
    kind: AgentStateKind
    sourceId: string
    session: ChatSession
    projectId?: string
    title: string
    startedAt: number
  },
  isCurrent: () => boolean
): Promise<string> {
  assertCurrent(isCurrent)
  const runId = agentStateExecutionRunId(input.kind, input.sourceId)
  if (!(await getExecutionRun(runId))) {
    assertCurrent(isCurrent)
    try {
      await createExecutionRun({
        id: runId,
        ...recordedRunMetadata(
          input.session.origin?.kind === "scheduled-task"
            ? "schedule"
            : input.session.origin?.kind === "gateway-api"
              ? "external-event"
              : input.session.platformBinding
                ? "requester"
                : "external-event",
          { runId }
        ),
        kind: input.kind,
        sourceId: input.sourceId,
        sessionId: input.session.id,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        title: input.title,
        status: "queued",
        currentRevision: 0,
        startedAt: input.startedAt,
        updatedAt: input.startedAt,
      })
    } catch (error) {
      if (!(error instanceof Error && error.name === "ConstraintError")) throw error
    }
  }
  assertCurrent(isCurrent)
  await ensureConnectorRunBinding(runId, input.projectId, input.session, isCurrent)
  return runId
}

function lifecycleEvent(
  current: ExecutionRunStatus,
  desired: ExecutionRunStatus
): RunEventType | undefined {
  if (current === desired || isTerminalRunStatus(current)) {
    return undefined
  }
  switch (desired) {
    case "running":
      return current === "paused" || current === "waiting" ? "run.resumed" : "run.started"
    case "waiting":
      return "run.waiting"
    case "paused":
      return "run.paused"
    case "completed":
      return "run.completed"
    case "failed":
      return "run.failed"
    case "cancelled":
      return "run.cancelled"
    default:
      return undefined
  }
}

/** A source snapshot cannot extend a settled run, including during overlapping syncs. */
async function syncRunProjection(
  runId: string,
  events: readonly AppendRunEventInput[],
  lifecycle: { status: ExecutionRunStatus; ts: number; sourceEventId: string },
  isCurrent: () => boolean
): Promise<void> {
  const databaseName = getDb().name
  await withDbReopenRetry(
    () => {
      assertCurrent(isCurrent)
      const db = getDb()
      assertCurrent(() => db.name === databaseName)
      return db.transaction(
        "rw",
        db.executionRuns,
        db.executionRunEvents,
        db.notificationProjectionWork,
        async () => {
          const run = await db.executionRuns.get(runId)
          assertCurrent(isCurrent)
          if (run && isTerminalRunStatus(run.status)) return

          await appendRunEventsInsideTransaction(db, runId, events)
          assertCurrent(isCurrent)
          const current = (await db.executionRuns.get(runId))?.latestSnapshot?.status ?? "queued"
          assertCurrent(isCurrent)
          const type = lifecycleEvent(current, lifecycle.status)
          if (type) {
            await appendRunEventInsideTransaction(
              db,
              runId,
              semanticRunEvent(
                type,
                {},
                {
                  ts: lifecycle.ts,
                  sourceEventId: lifecycle.sourceEventId,
                }
              )
            )
            assertCurrent(isCurrent)
          }
        }
      )
    },
    undefined,
    { acrossAccounts: true }
  )
}

function goalExecutionStatus(goal: Goal): ExecutionRunStatus {
  switch (goal.status) {
    case "active":
      return "running"
    case "paused":
      return goal.awaitingAcceptance ? "waiting" : "paused"
    case "completed":
      return "completed"
    case "stopped":
    case "preempted":
      return "cancelled"
    case "budget_limited":
    case "turn_limited":
    case "timed_out":
      return "failed"
  }
}

function planExecutionStatus(plan: AgentPlan): ExecutionRunStatus {
  switch (plan.status) {
    case "draft":
    case "approved":
    case "executing":
      return "running"
    case "awaiting_approval":
      return "waiting"
    case "paused":
      return "paused"
    case "completed":
      return "completed"
    case "failed":
      return "failed"
    case "cancelled":
    // A rejected plan never ran: the run it projects was declined, which the
    // execution vocabulary spells `cancelled`.
    case "rejected":
      return "cancelled"
  }
}

function stepEventType(status: PlanStepStatus): RunEventType {
  switch (status) {
    case "pending":
    case "ready":
      return "step.added"
    case "in_progress":
      return "step.started"
    case "completed":
      return "step.completed"
    case "failed":
    case "blocked":
      return "step.failed"
    case "skipped":
      return "step.skipped"
    case "waiting":
      return "step.progress"
  }
}

function runStepStatus(status: PlanStepStatus): RunStepStatus {
  if (status === "ready") return "pending"
  // A step held for input outside the plan is still the step in progress.
  if (status === "waiting") return "in_progress"
  return status
}

export async function syncGoalExecutionRun(
  goal: Goal,
  session: ChatSession,
  isCurrent = currentDatabaseGuard()
): Promise<void> {
  const runId = await ensureRun(
    {
      kind: "goal",
      sourceId: goal.id,
      session,
      projectId: goal.projectId ?? session.projectId,
      title: goal.safeObjective || "Goal",
      startedAt: goal.createdAt,
    },
    isCurrent
  )
  assertCurrent(isCurrent)
  const steps = (goal.subgoals ?? [])
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((step) => ({
      id: step.id,
      status: step.done ? ("completed" as const) : ("pending" as const),
    }))
  const events = [
    semanticRunEvent(
      "plan.revised",
      { version: goal.updatedAt, steps },
      {
        ts: goal.updatedAt,
        sourceEventId: `goal:${goal.id}:plan:${goal.updatedAt}`,
      }
    ),
    ...steps.map((step) =>
      semanticRunEvent(
        step.status === "completed" ? "step.completed" : "step.added",
        { stepId: step.id },
        {
          ts: goal.updatedAt,
          sourceEventId: `goal:${goal.id}:step:${step.id}:${step.status}:${goal.updatedAt}`,
        }
      )
    ),
  ]
  await syncRunProjection(
    runId,
    events,
    {
      status: goalExecutionStatus(goal),
      ts: goal.updatedAt,
      sourceEventId: `goal:${goal.id}:status:${goal.status}:${goal.generationId}`,
    },
    isCurrent
  )
}

export async function syncPlanExecutionRun(
  plan: AgentPlan,
  session: ChatSession | undefined,
  isCurrent = currentDatabaseGuard()
): Promise<void> {
  session ??= {
    id: plan.sessionId,
    title: plan.title,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  }
  const runId = await ensureRun(
    {
      kind: "plan",
      sourceId: plan.id,
      session,
      projectId: plan.projectId ?? session.projectId,
      title: plan.title || "Plan",
      startedAt: plan.createdAt,
    },
    isCurrent
  )
  assertCurrent(isCurrent)
  const steps = plan.steps
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((step) => ({
      id: step.id,
      sourceStatus: step.status,
      status: runStepStatus(step.status),
    }))
  const events = [
    semanticRunEvent(
      "plan.revised",
      { version: plan.updatedAt, steps },
      {
        ts: plan.updatedAt,
        sourceEventId: `plan:${plan.id}:revision:${plan.updatedAt}`,
      }
    ),
    ...steps.map((step) =>
      semanticRunEvent(
        stepEventType(step.sourceStatus),
        { stepId: step.id },
        {
          ts: plan.updatedAt,
          sourceEventId: `plan:${plan.id}:step:${step.id}:${step.status}:${plan.updatedAt}`,
        }
      )
    ),
  ]
  await syncRunProjection(
    runId,
    events,
    {
      status: planExecutionStatus(plan),
      ts: plan.updatedAt,
      sourceEventId: `plan:${plan.id}:status:${plan.status}:${plan.generationId}`,
    },
    isCurrent
  )
}

type BridgeOwner = {
  databaseName: string
  subscription: Subscription | null
  references: number
}
let activeBridge: BridgeOwner | null = null

function releaseBridge(owner: BridgeOwner): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    owner.references -= 1
    if (owner.references === 0) {
      owner.subscription?.unsubscribe()
      if (activeBridge === owner) activeBridge = null
    }
  }
}

export function startAgentStateExecutionBridge(): () => void {
  const databaseName = getDb().name
  if (activeBridge?.databaseName === databaseName) {
    activeBridge.references += 1
    return releaseBridge(activeBridge)
  }
  stopAgentStateExecutionBridge()
  const owner: BridgeOwner = { databaseName, subscription: null, references: 1 }
  activeBridge = owner
  const isCurrent = () => activeBridge === owner && getDb().name === databaseName
  // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
  // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
  // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
  owner.subscription = Dexie.liveQuery(async () => {
    assertCurrent(isCurrent)
    // Schema upgrades can replace the Dexie connection without changing scope.
    const database = getDb()
    const [goals, plans] = await Promise.all([
      database.chatGoals.toArray(),
      database.agentPlans.toArray(),
    ])
    const sessionIds = [
      ...new Set([...goals.map((goal) => goal.sessionId), ...plans.map((plan) => plan.sessionId)]),
    ]
    const sessionRows = sessionIds.length > 0 ? await database.sessions.bulkGet(sessionIds) : []
    const sessionsById = new Map<string, (typeof sessionRows)[number]>()
    for (let i = 0; i < sessionIds.length; i += 1) {
      const session = sessionRows[i]
      if (session) sessionsById.set(sessionIds[i]!, session)
    }
    return {
      goals: goals.flatMap((goal) => {
        const session = sessionsById.get(goal.sessionId)
        return session ? [{ goal, session }] : []
      }),
      plans: plans.flatMap((plan) => {
        const session = sessionsById.get(plan.sessionId)
        return session ? [{ plan, session }] : []
      }),
    }
  }).subscribe({
    next(rows) {
      if (!isCurrent()) return
      for (const { goal, session } of rows.goals) {
        void syncGoalExecutionRun(goal, session, isCurrent).catch((error) => {
          if (!isCurrent()) return
          console.error(
            `[agent-state-execution-bridge] goal sync failed for goal=${goal.id}`,
            error
          )
        })
      }
      for (const { plan, session } of rows.plans) {
        void syncPlanExecutionRun(plan, session, isCurrent).catch((error) => {
          if (!isCurrent()) return
          console.error(
            `[agent-state-execution-bridge] plan sync failed for plan=${plan.id}`,
            error
          )
        })
      }
    },
    error(error) {
      if (!isCurrent()) return
      console.error("[agent-state-execution-bridge] subscription failed", error)
    },
  })
  return releaseBridge(owner)
}

function stopAgentStateExecutionBridge(): void {
  activeBridge?.subscription?.unsubscribe()
  activeBridge = null
}

export function __resetAgentStateExecutionBridgeForTesting(): void {
  stopAgentStateExecutionBridge()
}
