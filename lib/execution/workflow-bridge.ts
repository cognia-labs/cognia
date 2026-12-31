import Dexie, { type Subscription } from "dexie"
import { getDb } from "@/lib/db/schema"
import {
  createExecutionRun,
  getExecutionRun,
  getExecutionRunBinding,
  putExecutionRunBinding,
  runEventJournal,
  appendRunObservation,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { listForWorkflow, mirrorRun } from "@/lib/db/workflow-fanout-subscriptions"
import { listUnfinishedWorkflowRuns } from "@/lib/workflow/runtime/run-admission"
import { topoSort } from "@/lib/workflow/runtime/topo-sort"
import {
  mapWorkflowRunEvent,
  PROJECTED_WORKFLOW_EVENT_TYPES,
} from "@/lib/execution/sources/workflow"
import type { WorkflowFanoutSubscriptionRow } from "@/lib/db/connector-types"
import type {
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import {
  EXECUTION_TERMINAL_STATUSES,
  isTerminalRunStatus,
  type ExecutionRunBinding,
  type ExecutionRunKind,
  type PrincipalRefV1,
  type RunTriggerV1,
} from "@cognia/plugin-contract/types/execution/run"
import type {
  ConversationDeliveryTarget,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import { startAgentStateExecutionBridge } from "./agent-state-bridge"
import { RunAuthorityError } from "./run-authority"
import {
  recordedRunMetadata,
  requestersFromRunOrigin,
  runTriggerFromOrigin,
  connectorRequester,
} from "./acting-authority"

function recordedWorkflowTrigger(row: WorkflowRunRow): RunTriggerV1 {
  if (row.lineage?.retryOfRunId || row.lineage?.parentRunId || row.lineage?.authorityParentRunId)
    return "child"
  if (row.triggerKind === "trigger.cron") return "schedule"
  if (row.triggerKind === "trigger.connector.inbound") return "requester"
  if (["trigger.manual", "trigger.team", "trigger.chat.message"].includes(row.triggerKind)) {
    // triggeredBySource defaults to "ui" even for automatic events; it is an
    // index value, not evidence that a person started this run.
    const origin = row.triggeredBy
    return runTriggerFromOrigin(origin)
  }
  // Webhooks, integration/system events and unknown automatic trigger kinds.
  return "external-event"
}

function workflowEventActors(row: WorkflowRunRow): PrincipalRefV1[] {
  const payload = row.triggerPayload as {
    actor?: { id?: unknown; label?: unknown; displayName?: unknown }
    event?: { actor?: { id?: unknown; label?: unknown; displayName?: unknown } }
    sender?: { remoteUserId?: unknown; displayName?: unknown }
  } | null
  const actor =
    row.triggerKind === "trigger.integration.event"
      ? (payload?.actor ?? payload?.event?.actor)
      : undefined
  const sender = row.triggerKind === "trigger.connector.system" ? payload?.sender : undefined
  const initiator = row.triggeredBy?.initiator
  const id =
    actor?.id ?? sender?.remoteUserId ?? initiator?.remoteUserId ?? initiator?.platformIdentityId
  const name = actor?.label ?? actor?.displayName ?? sender?.displayName ?? initiator?.displayName
  if (typeof id !== "string" && typeof name !== "string") return []
  return [
    {
      kind: "event-actor",
      source: row.triggerKind,
      ...(typeof id === "string" ? { externalId: id } : {}),
      ...(typeof name === "string" ? { displayName: name } : {}),
    },
  ]
}

function workflowRequesters(row: WorkflowRunRow): PrincipalRefV1[] {
  const known = requestersFromRunOrigin(row.triggeredBy)
  if (known.length || row.triggerKind !== "trigger.connector.inbound") return known
  const event = row.triggerPayload as NormalizedInboundEvent | null
  return event &&
    typeof event.platform === "string" &&
    typeof event.adapterId === "string" &&
    typeof event.sender?.remoteUserId === "string"
    ? [connectorRequester(event)]
    : []
}

export function workflowExecutionRunId(sourceRunId: string): string {
  return `execution:workflow:${sourceRunId}`
}

function bindingId(runId: string, adapterId: string, conversationKey: string): string {
  return `execution-binding:${runId}:${adapterId}:${conversationKey}`
}

export function executionKindForWorkflowRun(sourceRun: WorkflowRunRow): ExecutionRunKind {
  if (sourceRun.triggerKind === "trigger.team") return "team"
  if (sourceRun.triggerKind === "trigger.cron") return "scheduled"
  return "workflow"
}

function stepPlan(row: WorkflowRunRow): Array<{ id: string; title: string }> {
  const labels = new Map(row.workflowSnapshot.nodes.map((node) => [node.id, node.data.label]))
  return topoSort(row.workflowSnapshot)
    .order.filter((id) => {
      const node = row.workflowSnapshot.nodes.find((candidate) => candidate.id === id)
      return node && !node.type.startsWith("trigger.")
    })
    .map((id) => ({ id, title: labels.get(id) ?? id }))
}

/**
 * Whether a subscription mirrors this run: it was switched on before the run
 * ended. Subscribing a group does not send it the runs that are already over.
 */
function mirrorsRun(subscription: WorkflowFanoutSubscriptionRow, run: WorkflowRunRow): boolean {
  return subscription.enabled && (run.completedAt ?? Infinity) >= subscription.updatedAt
}

export async function syncWorkflowExecutionRun(
  sourceRun: WorkflowRunRow,
  sourceEvents: readonly WorkflowRunEventRow[],
  subscriptions: readonly WorkflowFanoutSubscriptionRow[]
): Promise<void> {
  const runId = workflowExecutionRunId(sourceRun.id)
  let run = await getExecutionRun(runId)
  const claimedLineage = Boolean(
    sourceRun.lineage?.authorityParentRunId ||
    sourceRun.lineage?.parentRunId ||
    sourceRun.lineage?.retryOfRunId ||
    sourceRun.lineage?.rootRunId
  )
  const recordedTrigger = recordedWorkflowTrigger(sourceRun)
  const trigger =
    recordedTrigger === "child" && !claimedLineage ? "external-event" : recordedTrigger
  if (
    !run &&
    sourceRun.lineage &&
    [
      sourceRun.lineage.rootRunId,
      sourceRun.lineage.authorityParentRunId,
      sourceRun.lineage.parentRunId,
      sourceRun.lineage.retryOfRunId,
    ].some((id) => id !== undefined && !id.trim())
  )
    throw new RunAuthorityError("identity_mismatch", "workflow lineage contains an empty run id")
  const parentSourceId = sourceRun.lineage?.retryOfRunId ?? sourceRun.lineage?.parentRunId
  const parentSource = parentSourceId ? await getDb().workflowRuns.get(parentSourceId) : undefined
  const candidateParent = parentSourceId
    ? await getExecutionRun(workflowExecutionRunId(parentSourceId))
    : undefined
  const prunedRetry = Boolean(sourceRun.lineage?.retryOfRunId && !parentSource && !candidateParent)
  // Lineage is routing data, not permission to inherit another workflow's
  // identity. Use the same verified parent for both metadata and the link.
  const verifiedParent =
    parentSource &&
    candidateParent?.sourceId === parentSource.id &&
    candidateParent.kind === executionKindForWorkflowRun(parentSource) &&
    candidateParent.sessionId === parentSource.triggeredBy?.sessionId &&
    candidateParent.projectId === parentSource.projectId &&
    (!sourceRun.lineage?.rootRunId ||
      sourceRun.lineage.rootRunId === (parentSource.lineage?.rootRunId ?? parentSource.id) ||
      // Legacy Host retries start a fresh workflow lineage. Their execution
      // identity and caps still inherit the verified canonical parent below.
      (sourceRun.lineage.retryOfRunId !== undefined &&
        sourceRun.lineage.rootRunId === sourceRun.id)) &&
    (!sourceRun.lineage?.retryOfRunId || parentSource.workflowId === sourceRun.workflowId)
      ? candidateParent
      : undefined
  if (!run && parentSource && candidateParent && (!verifiedParent || candidateParent.id === runId))
    throw new RunAuthorityError("identity_mismatch", `invalid workflow lineage ${parentSourceId}`)
  // Cross-project workflows and unverifiable legacy lineage retain HEAD's root
  // admission. A known contradictory claim is the only lineage refusal above.
  const callerParentId = sourceRun.lineage?.authorityParentRunId
  const callerParent = callerParentId ? await getExecutionRun(callerParentId) : undefined
  if (!run && callerParentId && !callerParent)
    throw new RunAuthorityError("parent_not_found", `workflow caller ${callerParentId}`)
  const parent =
    callerParent ?? (parentSource?.projectId === sourceRun.projectId ? verifiedParent : undefined)
  // Workspace isolation keeps its own identity root; an explicit inherited
  // ceiling still binds the nested workflow and every node it launches.
  const crossProjectAuthority =
    !parent && verifiedParent?.authority?.caps === "explicit-v1"
      ? verifiedParent.authority
      : undefined
  if (run && (run.parentRunId !== parent?.id || (parentSourceId && !parentSource)))
    await appendRunObservation(run.id, {
      operation: "workflow-lineage-observed",
      parentRunId: run.parentRunId,
      observedParentRunId: parentSourceId,
      parentSourceMissing: !parentSource,
    })
  if (!run) {
    try {
      await createExecutionRun({
        id: runId,
        ...recordedRunMetadata(trigger, {
          runId,
          requesters: trigger === "requester" ? workflowRequesters(sourceRun) : [],
          ...(trigger === "external-event" ? { eventActors: workflowEventActors(sourceRun) } : {}),
          parent,
          ...(crossProjectAuthority ? { authority: crossProjectAuthority } : {}),
        }),
        kind: executionKindForWorkflowRun(sourceRun),
        // A retry is a REPLACEMENT, not a stranger: `lineage.retryOfRunId` is
        // already persisted on the new workflow row, so the parent link is
        // derived here rather than coordinated with whoever pressed the button.
        // That also makes a retry started from the desktop history view join
        // the same chain as one driven through the run-control gate.
        ...(parent ? { parentRunId: parent.id } : {}),
        sourceId: sourceRun.id,
        sessionId: sourceRun.triggeredBy?.sessionId,
        projectId: sourceRun.projectId,
        title: sourceRun.title ?? sourceRun.workflowSnapshot.name,
        initiator: sourceRun.triggeredBy?.initiator,
        status: "running",
        currentRevision: 0,
        startedAt: sourceRun.startedAt,
        updatedAt: sourceRun.startedAt,
      })
      await runEventJournal.appendBatch(runId, [
        semanticRunEvent(
          "plan.created",
          {
            version: 1,
            steps: stepPlan(sourceRun),
            workflowGraph: {
              workflowId: sourceRun.workflowId,
              sourceRunId: sourceRun.id,
              edges: sourceRun.workflowSnapshot.edges.map(({ source, target }) => ({
                source,
                target,
              })),
            },
          },
          { ts: sourceRun.startedAt, sourceEventId: `workflow:${sourceRun.id}:plan` }
        ),
        semanticRunEvent(
          "run.started",
          {},
          { ts: sourceRun.startedAt, sourceEventId: `workflow:${sourceRun.id}:started` }
        ),
      ])
    } catch (error) {
      if (!(error instanceof Error && error.name === "ConstraintError")) throw error
    }
    run = await getExecutionRun(runId)
    if (
      run &&
      !parent &&
      (parentSourceId ||
        (sourceRun.lineage?.rootRunId && sourceRun.lineage.rootRunId !== sourceRun.id))
    )
      await appendRunObservation(run.id, {
        operation: "workflow-lineage-observed",
        observedParentRunId: parentSourceId,
        parentSourceMissing: !parentSource,
        parentExecutionMissing: !candidateParent,
        projectMismatch: Boolean(parentSource && parentSource.projectId !== sourceRun.projectId),
        inheritedAuthorityUnavailable: !crossProjectAuthority,
        ...(prunedRetry ? { ownNodeCapsReapplied: true } : {}),
      })
  }
  if (!run) throw new Error(`Failed to create execution run ${runId}`)

  const origin = sourceRun.triggeredBy
  const bindingFor = async (target: {
    adapterId: string
    conversationKey: string
    sourceMessageId?: string
    deliveryTarget?: ConversationDeliveryTarget
  }): Promise<ExecutionRunBinding> => {
    const deliveryTarget =
      target.deliveryTarget ??
      (await getConnectorConversationState(target.conversationKey))?.deliveryTarget
    return {
      id: bindingId(runId, target.adapterId, target.conversationKey),
      runId,
      projectId: sourceRun.projectId,
      adapterId: target.adapterId,
      conversationKey: target.conversationKey,
      status: "active",
      deliveryMode: "native",
      ...(target.sourceMessageId ? { sourceMessageId: target.sourceMessageId } : {}),
      ...(deliveryTarget ? { deliveryTarget } : {}),
      lastProjectedRevision: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  }
  let originBindingId: string | undefined
  if (origin?.adapterId && origin.conversationKey) {
    originBindingId = bindingId(runId, origin.adapterId, origin.conversationKey)
    if (!(await getExecutionRunBinding(originBindingId)))
      await putExecutionRunBinding(
        await bindingFor({
          adapterId: origin.adapterId,
          conversationKey: origin.conversationKey,
          sourceMessageId: origin.sourceMessageId,
          deliveryTarget: origin.deliveryTarget,
        })
      )
  }
  for (const subscription of subscriptions) {
    if (!mirrorsRun(subscription, sourceRun)) continue
    const binding = await bindingFor(subscription)
    // The run already answers there, on the message that started it.
    if (binding.id !== originBindingId) await mirrorRun(subscription.id, binding)
  }

  // The `runId` index groups rows but does not preserve their append order;
  // IndexedDB breaks equal index keys by primary key, and workflow event ids
  // are random. Always replay the durable cursor (or the legacy timestamp
  // order) so a terminal event cannot close the shared journal before its
  // preceding step events are projected.
  const orderedSourceEvents = [...sourceEvents]
  const hasCompleteSequence = orderedSourceEvents.every(
    (event) => typeof event.sequence === "number"
  )
  orderedSourceEvents.sort((left, right) =>
    hasCompleteSequence
      ? left.sequence! - right.sequence!
      : left.ts - right.ts || left.id.localeCompare(right.id)
  )

  // A terminal shared journal is immutable. Normal redelivery is already
  // idempotent, but no newly discovered source event may be appended after the
  // terminal boundary.
  if (isTerminalRunStatus(run.status)) return

  const labels = new Map(sourceRun.workflowSnapshot.nodes.map((node) => [node.id, node.data.label]))
  const mapped = orderedSourceEvents
    .map((event) =>
      mapWorkflowRunEvent(event, { stepTitle: event.stepId ? labels.get(event.stepId) : undefined })
    )
    .filter((event): event is NonNullable<typeof event> => event !== null)
  if (mapped.length > 0) await runEventJournal.appendBatch(runId, mapped)
}

let subscriptions: Subscription[] = []
let stopAgentStateBridge: (() => void) | null = null

interface WorkflowRunSource {
  run: WorkflowRunRow
  events: WorkflowRunEventRow[]
  subscriptions: WorkflowFanoutSubscriptionRow[]
}

const FINISHED_WORKFLOW_RUN_STATUSES = ["succeeded", "failed", "cancelled"] as const

/** What {@link syncWorkflowExecutionRun} needs of these runs. */
async function readRunSources(runs: readonly WorkflowRunRow[]): Promise<WorkflowRunSource[]> {
  const byWorkflow = new Map(
    await Promise.all(
      [...new Set(runs.map((run) => run.workflowId))].map(
        async (workflowId) => [workflowId, await listForWorkflow(workflowId)] as const
      )
    )
  )
  return Promise.all(
    runs.map(async (run) => ({
      run,
      events: await getDb()
        .workflowRunEvents.where("[runId+type]")
        .anyOf(PROJECTED_WORKFLOW_EVENT_TYPES.map((type) => [run.id, type]))
        .toArray(),
      subscriptions: byWorkflow.get(run.workflowId) ?? [],
    }))
  )
}

/**
 * Put one workflow run in the shared journal now. The subscription does it
 * too, a moment later; a caller that links the new run needs its row first.
 */
export async function projectWorkflowRun(workflowRunId: string): Promise<void> {
  if (await getExecutionRun(workflowExecutionRunId(workflowRunId))) return
  const run = await getDb().workflowRuns.get(workflowRunId)
  if (!run) throw new Error(`Workflow run not found: ${workflowRunId}`)
  const [source] = await readRunSources([run])
  await syncWorkflowExecutionRun(source.run, source.events, source.subscriptions)
}

async function readUnfinishedRuns(): Promise<WorkflowRunSource[]> {
  return readRunSources(await listUnfinishedWorkflowRuns())
}

/**
 * The finished runs whose shared run has not ended yet: the outcome is committed
 * before its last event, and a restart can fall between the two. History is
 * compared by key alone; a run row holds a whole workflow snapshot.
 */
async function readUnprojectedFinishedRuns(projected: Set<string>): Promise<WorkflowRunSource[]> {
  const { workflowRuns, executionRuns } = getDb()
  const finished = await Promise.all(
    FINISHED_WORKFLOW_RUN_STATUSES.map((status) =>
      workflowRuns.where("status").equals(status).primaryKeys()
    )
  )
  const unknown = finished.flat().filter((id) => !projected.has(id))
  if (unknown.length === 0) return []
  const ended = await Promise.all(
    EXECUTION_TERMINAL_STATUSES.map((status) =>
      executionRuns.where("status").equals(status).primaryKeys()
    )
  )
  const endedIds = new Set(ended.flat())
  const open = unknown.filter((id) => {
    if (!endedIds.has(workflowExecutionRunId(id))) return true
    projected.add(id)
    return false
  })
  const rows = await workflowRuns.bulkGet(open)
  return readRunSources(rows.filter((row) => row !== undefined))
}

export function startWorkflowExecutionBridge(): () => void {
  if (subscriptions.length > 0) return stopWorkflowExecutionBridge
  stopAgentStateBridge = startAgentStateExecutionBridge()
  /** Finished runs already seen to have ended in the shared journal, which is final. */
  const projected = new Set<string>()
  // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
  // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
  // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
  subscriptions = [readUnfinishedRuns, () => readUnprojectedFinishedRuns(projected)].map((read) =>
    Dexie.liveQuery(read).subscribe({
      next(sources) {
        for (const { run, events, subscriptions } of sources) {
          void syncWorkflowExecutionRun(run, events, subscriptions).catch((error) => {
            console.error(`[workflow-execution-bridge] sync failed for run=${run.id}`, error)
          })
        }
      },
      error(error) {
        console.error("[workflow-execution-bridge] subscription failed", error)
      },
    })
  )
  return stopWorkflowExecutionBridge
}

function stopWorkflowExecutionBridge(): void {
  for (const subscription of subscriptions) subscription.unsubscribe()
  subscriptions = []
  stopAgentStateBridge?.()
  stopAgentStateBridge = null
}

export function __resetWorkflowExecutionBridgeForTesting(): void {
  stopWorkflowExecutionBridge()
}
