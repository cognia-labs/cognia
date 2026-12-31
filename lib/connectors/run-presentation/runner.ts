/**
 * Connector run-presentation runner that observes execution runs in Dexie,
 * coalesces progress updates, and delivers native card projections or fallback
 * text summaries across bound messaging adapters with PII redaction checks.
 */
import { connectorVendor } from "@/lib/connectors/vendor-contribution"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import Dexie, { type Subscription } from "dexie"
import { getDb } from "@/lib/db/schema"
import { waitForOutboundTerminal } from "@/lib/db/outbound-jobs"
import { enqueueGoverned as enqueueOutbound } from "@/lib/connectors/delivery-gateway"
import { listExecutionRunBindings, updateExecutionRunBinding } from "@/lib/db/execution-runs"
import { getRunningAdapter } from "@/lib/connectors/lifecycle"
import type {
  ExecutionRun,
  ExecutionRunBinding,
  RunPresentationDriver,
  RunPresentationRef,
  RunProjectionSnapshot,
  RunEventType,
} from "@cognia/plugin-contract/types/execution/run"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { appendAudit } from "@/lib/connectors/audit"
import { buildA2UISegment } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import { buildFollowUpItems, FOLLOW_UP_TTL_MS } from "./follow-up-items"
import { countPendingConnectorInboundJobs } from "@/lib/db/connector-inbound-jobs"
import { readForResolution } from "@/lib/db/conversation-overrides"
import { checkConnectorPersonalSink } from "@/lib/connectors/personal-delivery"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import { resolveScheduledNoticeI18n } from "@/lib/connectors/scheduled-notice-i18n"
import {
  buildRunActivitySurface,
  formatRunActivityTimeline,
  runActivitiesForPresentation,
  runTitleForPresentation,
} from "@/lib/connectors/activity/activity-to-a2ui"
import { resolveActivityI18n } from "@/lib/connectors/activity/i18n"
import {
  safeStableActivityId,
  safeStepActivityId,
  sanitizeActivityLabel,
} from "@/lib/execution/run-activity"
import { readRunAncestors } from "@/lib/execution/run-tree"

const TERMINAL = new Set<RunProjectionSnapshot["status"]>(["completed", "failed", "cancelled"])
const COALESCE_MS = 2_000
const APPEND_UPDATE_INTERVAL_MS = 30_000
const ONEBOT_GROUP_PROGRESS_GRACE_MS = 8_000
const NATIVE_KILL_SWITCH_KEY = "cognia-run-presentation-native-disabled"
const IMMEDIATE_EVENT_TYPES = new Set<RunEventType>([
  "run.started",
  "run.waiting",
  "run.paused",
  "run.resumed",
  "run.recovery_required",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "step.started",
  "interrupt.requested",
  "interrupt.resolved",
  "interrupt.expired",
  "control.accepted",
  "control.rejected",
])

export interface ProjectionDependencies {
  checkPersonal(binding: ExecutionRunBinding, snapshot: RunProjectionSnapshot): Promise<boolean>
  deliverPersonalNotice?(binding: ExecutionRunBinding): Promise<void>
  resolveDriver(binding: ExecutionRunBinding): RunPresentationDriver | undefined
  deliverFallback(
    binding: ExecutionRunBinding,
    snapshot: RunProjectionSnapshot
  ): Promise<FallbackDeliveryResult>
  saveBinding(binding: ExecutionRunBinding): Promise<void>
  deliverMilestone?(binding: ExecutionRunBinding, snapshot: RunProjectionSnapshot): Promise<void>
  recordDegraded(binding: ExecutionRunBinding, reason: string): Promise<void> | void
  nativeEnabled(binding: ExecutionRunBinding): boolean
  /** Whether the card of the delegation this run works for is in the same conversation. */
  isCarriedByDelegation?(binding: ExecutionRunBinding): Promise<boolean>
  resolveQueueDepth?(binding: ExecutionRunBinding): Promise<number>
}

type FallbackDeliveryMode = Exclude<ExecutionRunBinding["deliveryMode"], "native" | "none">

export interface FallbackDeliveryResult {
  ref: RunPresentationRef
  deliveryMode: FallbackDeliveryMode
  delivered: boolean
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function presentationRef(binding: ExecutionRunBinding): RunPresentationRef {
  const opaqueState = binding.presentationState
    ? {
        ...binding.presentationState,
        ...(binding.deliveryTarget
          ? {
              target: {
                adapterId: binding.adapterId,
                conversationKey: binding.conversationKey,
                sourceMessageId: binding.sourceMessageId,
                deliveryTarget: binding.deliveryTarget,
                recipientUserId: binding.recipientUserId,
                recipientTeamId: binding.recipientTeamId,
              },
            }
          : {}),
      }
    : undefined
  return {
    ...(binding.platformMessageId ? { platformMessageId: binding.platformMessageId } : {}),
    ...(opaqueState ? { opaqueState } : {}),
  }
}

function deliveryConversationRef(binding: ExecutionRunBinding) {
  const ref = binding.deliveryTarget?.conversationRef
  if (!ref) {
    throw new Error("Execution presentation binding has no persisted delivery target")
  }
  return ref
}

interface ImSafeProjection {
  snapshot: RunProjectionSnapshot
  redacted: boolean
}

function imSafeSnapshot(snapshot: RunProjectionSnapshot): RunProjectionSnapshot {
  const safeStep = (step: RunProjectionSnapshot["activeSteps"][number]) => ({
    id: safeStepActivityId(step.id),
    title: sanitizeActivityLabel(step.title, "Step"),
    status: step.status,
    ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
    ...(step.completedAt !== undefined ? { completedAt: step.completedAt } : {}),
  })
  const safeActivities = runActivitiesForPresentation(snapshot)
  const safeRunId = safeStableActivityId(snapshot.runId)
  return {
    runId: safeRunId,
    kind: snapshot.kind,
    title: runTitleForPresentation(snapshot),
    status: snapshot.status,
    revision: snapshot.revision,
    startedAt: snapshot.startedAt,
    updatedAt: snapshot.updatedAt,
    ...(snapshot.endedAt !== undefined ? { endedAt: snapshot.endedAt } : {}),
    ...(snapshot.planVersion !== undefined ? { planVersion: snapshot.planVersion } : {}),
    progress: {
      completed: snapshot.progress.completed,
      total: snapshot.progress.total,
      ...(snapshot.progress.ratio !== undefined ? { ratio: snapshot.progress.ratio } : {}),
      trustworthy: snapshot.progress.trustworthy,
    },
    summary: snapshot.status === "completed" ? "Run completed" : undefined,
    error: snapshot.status === "failed" ? "Run failed; sensitive details are hidden." : undefined,
    waitingReason: snapshot.status === "waiting" ? "Waiting for a local review." : undefined,
    ...(snapshot.workflowGraph
      ? {
          workflowGraph: {
            workflowId: safeStableActivityId(snapshot.workflowGraph.workflowId),
            sourceRunId: safeStableActivityId(snapshot.workflowGraph.sourceRunId),
            nodes: snapshot.workflowGraph.nodes.map(safeStep),
            edges: snapshot.workflowGraph.edges.map(({ source, target }) => ({
              source: safeStableActivityId(source),
              target: safeStableActivityId(target),
            })),
          },
        }
      : {}),
    activeSteps: snapshot.activeSteps.map(safeStep),
    recentSteps: snapshot.recentSteps.map(safeStep),
    pendingSteps: snapshot.pendingSteps.map(safeStep),
    pendingStepCount: snapshot.pendingStepCount,
    activities: safeActivities,
    ...(snapshot.toolCount !== undefined ? { toolCount: snapshot.toolCount } : {}),
    ...(snapshot.failedToolCount !== undefined
      ? { failedToolCount: snapshot.failedToolCount }
      : {}),
    activityCount: snapshot.activityCount ?? safeActivities.length,
    omittedActivityCount: snapshot.omittedActivityCount ?? 0,
    ...(snapshot.connectorQueueDepth !== undefined
      ? { connectorQueueDepth: snapshot.connectorQueueDepth }
      : {}),
    elapsedMs: snapshot.elapsedMs,
    detailsUrl: `/agent-runs?run=${encodeURIComponent(safeRunId)}`,
    pendingInterrupt:
      snapshot.pendingInterrupt && !TERMINAL.has(snapshot.status)
        ? {
            id: safeStableActivityId(snapshot.pendingInterrupt.id),
            ...(snapshot.pendingInterrupt.requestId
              ? { requestId: safeStableActivityId(snapshot.pendingInterrupt.requestId) }
              : {}),
            title: "Approval required",
            ...(snapshot.pendingInterrupt.expiresAt !== undefined
              ? { expiresAt: snapshot.pendingInterrupt.expiresAt }
              : {}),
          }
        : undefined,
    artifacts: snapshot.artifacts.map((artifact) => ({
      id: safeStableActivityId(artifact.id),
      title: "Artifact created",
      ...(artifact.mimeType ? { mimeType: sanitizeActivityLabel(artifact.mimeType, "") } : {}),
    })),
    allowedActions: [...snapshot.allowedActions],
    ...(snapshot.locale && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(snapshot.locale)
      ? { locale: snapshot.locale }
      : {}),
  }
}

/**
 * The final outbound boundary. Projection is intentionally explicit instead
 * of spreading the source snapshot so unknown legacy fields cannot cross an
 * IM connector. If the normal safe projection ever still trips the shared PII
 * detector, replace all descriptive content with a constant-safe shell.
 */
export function projectImSafeSnapshot(snapshot: RunProjectionSnapshot): ImSafeProjection {
  const projected = imSafeSnapshot(snapshot)
  const sourceSafe = hasNoLeakingPiiDeep(snapshot)
  if (hasNoLeakingPiiDeep(projected)) {
    return { snapshot: projected, redacted: !sourceSafe }
  }

  const safeRunId = safeStableActivityId(snapshot.runId)
  const opaque: RunProjectionSnapshot = {
    runId: safeRunId,
    kind: snapshot.kind,
    title: "Execution run",
    ...(projected.locale ? { locale: projected.locale } : {}),
    status: snapshot.status,
    revision: snapshot.revision,
    startedAt: snapshot.startedAt,
    updatedAt: snapshot.updatedAt,
    ...(snapshot.endedAt !== undefined ? { endedAt: snapshot.endedAt } : {}),
    progress: { completed: 0, total: 0, trustworthy: false },
    activeSteps: [],
    recentSteps: [],
    pendingSteps: [],
    pendingStepCount: 0,
    activities: [],
    activityCount: 0,
    omittedActivityCount: Math.max(0, snapshot.activityCount ?? snapshot.activities?.length ?? 0),
    elapsedMs: snapshot.elapsedMs,
    detailsUrl: `/agent-runs?run=${encodeURIComponent(safeRunId)}`,
    artifacts: [],
    allowedActions: [...snapshot.allowedActions],
  }
  if (!hasNoLeakingPiiDeep(opaque)) {
    throw new Error("Unsafe execution projection blocked")
  }
  return { snapshot: opaque, redacted: true }
}

export function resolveFallbackDeliveryMode(input: {
  canEdit: boolean
  appendActivity: boolean
}): FallbackDeliveryMode {
  if (input.canEdit) return "card-edit"
  return input.appendActivity ? "append" : "final-only"
}

export function resolveCapabilityAwareFallbackDeliveryMode(input: {
  hasEditMethod: boolean
  messageEditing?: boolean | undefined
  appendActivity: boolean
  appendFallback?: boolean | undefined
}): FallbackDeliveryMode {
  return resolveFallbackDeliveryMode({
    canEdit: input.hasEditMethod && input.messageEditing !== false,
    appendActivity: input.appendActivity && input.appendFallback !== false,
  })
}

export function shouldDeliverFallbackUpdate(
  binding: ExecutionRunBinding,
  snapshot: RunProjectionSnapshot,
  mode: FallbackDeliveryMode,
  now: number = Date.now()
): boolean {
  const quietGroupTurn = isOneBotGroupAgentTurn(binding, snapshot)
  // The Agent route delivers its authoritative answer separately after the
  // presentation freezes. A second "completed" timeline only duplicates it.
  if (quietGroupTurn && snapshot.status === "completed") return false
  if (TERMINAL.has(snapshot.status)) return true
  if (quietGroupTurn) {
    const critical = ["waiting", "paused", "recovery_required"]
    const resumed =
      snapshot.status === "running" &&
      critical.includes(String(binding.presentationState?.lastProjectedStatus))
    if (critical.includes(snapshot.status) || snapshot.pendingInterrupt || resumed) return true
    // Keep append mode even when suppressed: the existing heartbeat can emit
    // progress after this grace period without needing another run revision.
    if (now - snapshot.startedAt < ONEBOT_GROUP_PROGRESS_GRACE_MS) return false
  }
  if (mode === "final-only") return false
  if (mode === "card-edit" || binding.lastProjectedRevision === 0) return true
  if (
    snapshot.status === "waiting" ||
    snapshot.status === "paused" ||
    snapshot.status === "recovery_required"
  ) {
    return true
  }
  const lastProjectedStatus = binding.presentationState?.lastProjectedStatus
  if (
    snapshot.status === "running" &&
    (lastProjectedStatus === "waiting" ||
      lastProjectedStatus === "paused" ||
      lastProjectedStatus === "recovery_required")
  ) {
    return true
  }
  const lastAppendAt = binding.presentationState?.lastAppendAt
  return typeof lastAppendAt !== "number" || now - lastAppendAt >= APPEND_UPDATE_INTERVAL_MS
}

function isOneBotGroupAgentTurn(
  binding: ExecutionRunBinding,
  snapshot: RunProjectionSnapshot
): boolean {
  return (
    binding.deliveryTarget?.address.platform === "onebot" &&
    binding.deliveryTarget.address.scopeKind === "group" &&
    snapshot.kind === "agent-turn"
  )
}

/** The last word on the card of a run whose delegation reports from now on. */
async function foldCard(
  binding: ExecutionRunBinding,
  snapshot: RunProjectionSnapshot,
  deps: ProjectionDependencies
): Promise<void> {
  const locale = snapshot.locale ?? binding.locale
  if (!(await deps.checkPersonal(binding, snapshot))) return
  const projection = projectImSafeSnapshot({ ...snapshot, ...(locale ? { locale } : {}) })
  const last: RunProjectionSnapshot = {
    ...projection.snapshot,
    summary: locale?.toLowerCase().startsWith("zh")
      ? "已并入委派任务，后续进度见该任务的卡片"
      : "Part of a delegated task now. Its card has the progress.",
    allowedActions: [],
  }
  try {
    const driver =
      binding.deliveryMode === "native" && deps.nativeEnabled(binding)
        ? deps.resolveDriver(binding)
        : undefined
    if (driver) await driver.update(presentationRef(binding), last)
    else if (binding.deliveryMode === "card-edit") await deps.deliverFallback(binding, last)
  } catch (error) {
    await deps.recordDegraded(binding, errorMessage(error))
  }
}

function isRetryProjectionPending(
  binding: ExecutionRunBinding,
  retry: ExecutionRun["retry"]
): boolean {
  if (binding.status === "disabled" || !retry) return false
  const projectedRetryAt = binding.presentationState?.projectedRetryAt
  return typeof projectedRetryAt !== "number" || retry.at > projectedRetryAt
}

export async function projectExecutionRunBinding(
  binding: ExecutionRunBinding,
  snapshot: RunProjectionSnapshot,
  deps: ProjectionDependencies,
  options?: { retry?: ExecutionRun["retry"] }
): Promise<ExecutionRunBinding> {
  const retry = options?.retry
  const retryUpdate = isRetryProjectionPending(binding, retry)
  if (
    binding.status === "disabled" ||
    (!retryUpdate && snapshot.revision <= binding.lastProjectedRevision)
  ) {
    return binding
  }
  // Nothing to show here: the reply streams by itself (QQ C2C), or the chat
  // turned its card off. The binding only routes controls to the run.
  const isTerminalSnapshot = TERMINAL.has(snapshot.status)
  // One delegation is one card. A run under it that has a card from before it
  // was delegated ends that card itself, or says there where the work went.
  const carried =
    binding.deliveryMode !== "none" && (await deps.isCarriedByDelegation?.(binding)) === true
  const foldsCard = carried && !isTerminalSnapshot && binding.platformMessageId !== undefined
  if (foldsCard) await foldCard(binding, snapshot, deps)
  if (
    binding.deliveryMode === "none" ||
    (carried && (foldsCard || binding.platformMessageId === undefined))
  ) {
    const control: ExecutionRunBinding = {
      ...binding,
      deliveryMode: "none",
      status: TERMINAL.has(snapshot.status) ? "finished" : "active",
      lastProjectedRevision: snapshot.revision,
      presentationState: {
        ...binding.presentationState,
        lastProjectedStatus: snapshot.status,
        ...(retry ? { projectedRetryAt: retry.at } : {}),
      },
      updatedAt: Date.now(),
    }
    await deps.saveBinding(control)
    return control
  }
  const withholdPersonal = async (): Promise<ExecutionRunBinding> => {
    if (!binding.presentationState?.personalWithheld) await deps.deliverPersonalNotice?.(binding)
    const withheld: ExecutionRunBinding = {
      ...binding,
      lastProjectedRevision: snapshot.revision,
      status: TERMINAL.has(snapshot.status) ? "finished" : "degraded",
      presentationState: { ...binding.presentationState, personalWithheld: true },
      updatedAt: Date.now(),
    }
    await deps.saveBinding(withheld)
    return withheld
  }
  if (!(await deps.checkPersonal(binding, snapshot))) return withholdPersonal()
  const contextualSnapshot: RunProjectionSnapshot = {
    ...snapshot,
    ...(!snapshot.locale && binding.locale ? { locale: binding.locale } : {}),
    elapsedMs: Math.max(0, (snapshot.endedAt ?? Date.now()) - snapshot.startedAt),
    ...(deps.resolveQueueDepth
      ? { connectorQueueDepth: await deps.resolveQueueDepth(binding) }
      : {}),
  }
  const projection = projectImSafeSnapshot(contextualSnapshot)
  let projectedSnapshot = projection.snapshot
  if (retry) {
    const isZh = projectedSnapshot.locale?.toLowerCase().startsWith("zh")
    const retryNote = isZh ? `已重试，新运行：${retry.runId}` : `Retried as ${retry.runId}`
    projectedSnapshot = {
      ...projectedSnapshot,
      summary: projectedSnapshot.summary
        ? projectedSnapshot.summary.includes(retry.runId)
          ? projectedSnapshot.summary
          : `${projectedSnapshot.summary} · ${retryNote}`
        : retryNote,
    }
  }
  if (projection.redacted) {
    await deps.recordDegraded(binding, "pii_gate_blocked")
  }

  const driver = deps.nativeEnabled(binding) ? deps.resolveDriver(binding) : undefined
  let latestBinding = binding
  const hasPendingNativeMutation = Boolean(binding.presentationState?.pendingMutation)
  if (driver && (binding.deliveryMode === "native" || hasPendingNativeMutation)) {
    try {
      const checkpoint = async (checkpointRef: RunPresentationRef) => {
        latestBinding = {
          ...latestBinding,
          ...(checkpointRef.platformMessageId
            ? { platformMessageId: checkpointRef.platformMessageId }
            : {}),
          ...(checkpointRef.opaqueState ? { presentationState: checkpointRef.opaqueState } : {}),
          updatedAt: Date.now(),
        }
        await deps.saveBinding(latestBinding)
      }
      if (!(await deps.checkPersonal(binding, snapshot))) return withholdPersonal()
      const ref = binding.platformMessageId
        ? TERMINAL.has(snapshot.status)
          ? await driver.finish(presentationRef(binding), projectedSnapshot, { checkpoint })
          : await driver.update(presentationRef(binding), projectedSnapshot, { checkpoint })
        : await driver.open(
            {
              adapterId: binding.adapterId,
              conversationKey: binding.conversationKey,
              sourceMessageId: binding.sourceMessageId,
              deliveryTarget: binding.deliveryTarget,
              recipientUserId: binding.recipientUserId,
              recipientTeamId: binding.recipientTeamId,
            },
            projectedSnapshot,
            {
              previousRef: presentationRef(binding),
              checkpoint,
            }
          )
      if (TERMINAL.has(snapshot.status) && snapshot.kind !== "agent-turn") {
        if (!(await deps.checkPersonal(binding, snapshot))) return withholdPersonal()
        await deps.deliverMilestone?.(binding, projectedSnapshot)
      }
      const cleanedState = ref.opaqueState
        ? {
            ...ref.opaqueState,
            terminalFallbackDelivered: undefined,
            terminalReplayAttempts: undefined,
            ...(retry ? { projectedRetryAt: retry.at, retryRunId: retry.runId } : {}),
          }
        : retry
          ? {
              ...latestBinding.presentationState,
              projectedRetryAt: retry.at,
              retryRunId: retry.runId,
            }
          : latestBinding.presentationState
      const next: ExecutionRunBinding = {
        ...latestBinding,
        deliveryMode: "native",
        ...(ref.platformMessageId ? { platformMessageId: ref.platformMessageId } : {}),
        ...(cleanedState ? { presentationState: cleanedState } : {}),
        lastProjectedRevision: snapshot.revision,
        status: TERMINAL.has(snapshot.status) ? "finished" : "active",
        updatedAt: Date.now(),
      }
      await deps.saveBinding(next)
      return next
    } catch (error) {
      await deps.recordDegraded(latestBinding, errorMessage(error))
    }
  }

  // A failed native call may have awaited while a parallel read marked the run.
  if (!(await deps.checkPersonal(binding, snapshot))) {
    await deps.deliverPersonalNotice?.(binding)
    return latestBinding
  }
  const fallback = await deps.deliverFallback(
    retry
      ? {
          ...latestBinding,
          presentationState: {
            ...latestBinding.presentationState,
            pendingRetryProjectionAt: retry.at,
            retryRunId: retry.runId,
          },
        }
      : latestBinding,
    projectedSnapshot
  )
  const fallbackRef = fallback.ref
  const isTerminal = TERMINAL.has(snapshot.status)
  const needsTerminalNativeReplay =
    isTerminal && Boolean(latestBinding.presentationState?.pendingMutation)
  const mergedState = {
    ...latestBinding.presentationState,
    ...fallbackRef.opaqueState,
    pendingRetryProjectionAt: undefined,
    ...(retry ? { projectedRetryAt: retry.at, retryRunId: retry.runId } : {}),
    ...(needsTerminalNativeReplay
      ? {
          terminalFallbackDelivered: true,
          terminalReplayAttempts:
            typeof latestBinding.presentationState?.terminalReplayAttempts === "number"
              ? latestBinding.presentationState.terminalReplayAttempts
              : 0,
        }
      : {}),
  }
  const next: ExecutionRunBinding = {
    ...latestBinding,
    ...(!needsTerminalNativeReplay && fallbackRef.platformMessageId
      ? { platformMessageId: fallbackRef.platformMessageId }
      : {}),
    presentationState: mergedState,
    deliveryMode: fallback.deliveryMode,
    lastProjectedRevision: snapshot.revision,
    // The fallback lets freeze proceed while the heartbeat retries the native mutation.
    status: isTerminal && !needsTerminalNativeReplay ? "finished" : "degraded",
    updatedAt: Date.now(),
  }
  await deps.saveBinding(next)
  return next
}

function formatFollowUpControlHint(
  items: readonly ReturnType<typeof buildFollowUpItems>[number][],
  locale?: string
): string | undefined {
  if (items.length === 0) return undefined
  const isZh = locale?.toLowerCase().startsWith("zh")
  const labels = items.map((item) => (isZh ? item.localizedContent : item.content))
  return isZh ? `回复控制：${labels.join(" / ")}` : `Reply to control: ${labels.join(" / ")}`
}

function markdown(
  snapshot: RunProjectionSnapshot,
  options?: { controlHint?: string; retryRunId?: string }
): string {
  return formatRunActivityTimeline(snapshot, resolveActivityI18n(snapshot.locale), options)
}

async function deliverMilestone(
  binding: ExecutionRunBinding,
  snapshot: RunProjectionSnapshot
): Promise<void> {
  // A vendor may draw the milestone as a result card; elsewhere it is markdown.
  const vendorCards = connectorVendor(deliveryConversationRef(binding).platform)?.runPresentation
  const segments: MessageSegment[] = vendorCards
    ? [
        await vendorCards.milestone(snapshot, {
          adapter: await getDb().adapterInstances.get(binding.adapterId),
          timeline: markdown(snapshot),
        }),
      ]
    : [{ type: "markdown", md: markdown(snapshot) }]
  const job = await enqueueOutbound(
    {
      personalContext: { executionRunId: binding.runId },
      adapterId: binding.adapterId,
      conversationKey: binding.conversationKey,
      request: {
        conversationRef: deliveryConversationRef(binding),
        deliveryTarget: binding.deliveryTarget,
        segments,
        metadata: {
          idempotencyKey: `execution-run:${binding.id}:${snapshot.revision}:final`,
          ...(binding.sourceMessageId ? { sourceMessageId: binding.sourceMessageId } : {}),
          // Terminal-card marker for the `onConnectorOutbound` result-card seam.
          ...(vendorCards
            ? {
                resultCard: {
                  runId: snapshot.runId,
                  status:
                    snapshot.status === "completed"
                      ? ("done" as const)
                      : snapshot.status === "cancelled"
                        ? ("interrupted" as const)
                        : ("error" as const),
                  ...(binding.sourceMessageId ? { sourceMessageId: binding.sourceMessageId } : {}),
                },
              }
            : {}),
        },
      },
      source: snapshot.kind === "workflow" ? "workflow" : "ai-run",
      // A binding is where this run reports: the conversation it was started
      // from, or one a person subscribed to its progress (ADR-0239).
      authorization: { kind: "system-notice", inboundConversationKey: binding.conversationKey },
    },
    { executionContext: { executionRunId: binding.runId } }
  )
  const terminal = await waitForOutboundTerminal(job.id, 30_000)
  if (terminal?.status !== "sent") {
    throw new Error(`Execution run milestone delivery failed: ${terminal?.status ?? "missing"}`)
  }
}

async function deliverFallback(
  binding: ExecutionRunBinding,
  snapshot: RunProjectionSnapshot
): Promise<FallbackDeliveryResult> {
  const adapter = getRunningAdapter(binding.adapterId)?.adapter
  const override = await readForResolution(binding.conversationKey).catch(() => undefined)
  const deliveryMode = resolveCapabilityAwareFallbackDeliveryMode({
    hasEditMethod: typeof adapter?.edit === "function",
    messageEditing: adapter?.runtimeCapabilities?.messageEditing,
    appendActivity: override?.appendActivity !== false,
    appendFallback: adapter?.runtimeCapabilities?.appendFallback,
  })
  if (!shouldDeliverFallbackUpdate(binding, snapshot, deliveryMode)) {
    return {
      ref: {
        ...(binding.platformMessageId ? { platformMessageId: binding.platformMessageId } : {}),
        ...(binding.presentationState ? { opaqueState: binding.presentationState } : {}),
      },
      deliveryMode,
      delivered: false,
    }
  }
  const editTargetMessageId = deliveryMode === "card-edit" ? binding.platformMessageId : undefined
  const readableGroupTurn = isOneBotGroupAgentTurn(binding, snapshot)
  const readableGroupProgress =
    readableGroupTurn && snapshot.status === "running" && !snapshot.pendingInterrupt
  const retryProjectionAt =
    typeof binding.presentationState?.pendingRetryProjectionAt === "number"
      ? binding.presentationState.pendingRetryProjectionAt
      : undefined
  const retryRunId =
    typeof binding.presentationState?.retryRunId === "string"
      ? binding.presentationState.retryRunId
      : undefined

  // Register the run-control verbs on the generic path too.
  //
  // Only the Feishu driver ever wrote a `followUpControl` registration, so run
  // control existed on exactly one platform of twelve — even though the matcher
  // that consumes it was already platform-neutral. Registering here gives every
  // card-edit and append platform the same verbs; where the platform has no
  // native follow-up bubbles the labels are printed in the card body and typing
  // one back matches this registration.
  //
  // Direct chats only, matching the consumer: in a group a bare "stop" is a
  // plausible thing to say for reasons unrelated to a run, and the match is by
  // exact label. Groups keep the card buttons, which carry an explicit action id.
  const followUpEligible =
    binding.deliveryTarget?.address.scopeKind === "private" && snapshot.allowedActions.length > 0
  const followUpItems = followUpEligible ? buildFollowUpItems(snapshot) : []
  // Print the accepted follow-up text verbs on generic fallback cards so
  // users on non-native / degraded channels know how to stop or control the run.
  const controlHint = formatFollowUpControlHint(followUpItems, snapshot.locale)
  const formatOptions = {
    ...(controlHint ? { controlHint } : {}),
    ...(retryRunId ? { retryRunId } : {}),
  }
  const surface = buildRunActivitySurface(
    snapshot,
    resolveActivityI18n(snapshot.locale),
    formatOptions
  )
  const vendorCards = connectorVendor(deliveryConversationRef(binding).platform)?.runPresentation
  const vendorFallback = vendorCards
    ? await vendorCards.fallback(snapshot, await getDb().adapterInstances.get(binding.adapterId))
    : undefined
  const job = await enqueueOutbound(
    {
      personalContext: { executionRunId: binding.runId },
      adapterId: binding.adapterId,
      conversationKey: binding.conversationKey,
      request: {
        conversationRef: deliveryConversationRef(binding),
        deliveryTarget: binding.deliveryTarget,
        segments: [
          vendorFallback
            ? vendorFallback
            : readableGroupProgress
              ? { type: "markdown", md: markdown(snapshot, formatOptions) }
              : buildA2UISegment(`execution-run:${snapshot.runId}`, surface),
        ],
        ...(readableGroupTurn && binding.sourceMessageId
          ? { replyTo: { messageId: binding.sourceMessageId } }
          : {}),
        ...(editTargetMessageId ? { editTargetMessageId } : {}),
        metadata: {
          // Heartbeats need distinct, retry-stable slots even without a new revision.
          idempotencyKey: `execution-run:${binding.id}:${snapshot.revision}${
            retryProjectionAt !== undefined ? `:retry:${retryProjectionAt}` : ""
          }${
            readableGroupProgress
              ? `:progress:${Math.floor(snapshot.elapsedMs / APPEND_UPDATE_INTERVAL_MS)}`
              : ""
          }`,
          ...(binding.sourceMessageId ? { sourceMessageId: binding.sourceMessageId } : {}),
        },
      },
      source: snapshot.kind === "workflow" ? "workflow" : "ai-run",
      // A binding is where this run reports: the conversation it was started
      // from, or one a person subscribed to its progress (ADR-0239).
      authorization: { kind: "system-notice", inboundConversationKey: binding.conversationKey },
      ...(snapshot.kind === "workflow"
        ? {
            sourceWorkflow: {
              workflowId: snapshot.runId,
              runId: snapshot.runId,
              nodeId: "run-projection",
            },
          }
        : {}),
    },
    { executionContext: { executionRunId: binding.runId } }
  )
  const terminal = await waitForOutboundTerminal(job.id, 30_000)
  if (terminal?.status !== "sent") {
    throw new Error(
      `Execution run fallback delivery did not complete: ${terminal?.status ?? "missing"}`
    )
  }
  const platformMessageId = terminal.platformMessageId ?? binding.platformMessageId
  const registeredAt = Date.now()
  return {
    ref: {
      ...(platformMessageId ? { platformMessageId } : {}),
      opaqueState: {
        ...binding.presentationState,
        ...(deliveryMode === "append" ? { lastAppendAt: registeredAt } : {}),
        lastProjectedStatus: snapshot.status,
        // Re-registered on every delivery so the 600s window tracks the message
        // the user is actually looking at, and so the verbs match the run's
        // CURRENT allowedActions rather than the ones it had when it started.
        // Always persist the canonical `binding.runId` (never the display-hashed
        // `snapshot.runId`) so text follow-up control matches the real run row.
        ...(followUpItems.length > 0 && platformMessageId
          ? {
              followUpControl: {
                platformMessageId,
                runId: binding.runId,
                revision: snapshot.revision,
                createdAt: registeredAt,
                expiresAt: registeredAt + FOLLOW_UP_TTL_MS,
                items: followUpItems,
              },
            }
          : {}),
      },
    },
    deliveryMode,
    delivered: true,
  }
}

function nativeEnabled(): boolean {
  if (process.env.NEXT_PUBLIC_COGNIA_NATIVE_RUN_PRESENTATION === "0") return false
  try {
    return globalThis.localStorage?.getItem(NATIVE_KILL_SWITCH_KEY) !== "true"
  } catch {
    return true
  }
}

/** Whether the people in the binding's chat may see what its run found (ADR-0243). */
export async function mayShowRunCard(binding: ExecutionRunBinding): Promise<boolean> {
  const result = await checkConnectorPersonalSink(
    { executionRunId: binding.runId },
    binding.adapterId,
    binding.conversationKey,
    // Native drivers generate vendor payloads internally; no exact bytes are
    // available here. A refusal is deliberately not disclosable.
    undefined,
    { adapter: getRunningAdapter(binding.adapterId)?.adapter }
  )
  return result.outcome === "allow"
}

const defaultDependencies: ProjectionDependencies = {
  checkPersonal: mayShowRunCard,
  async deliverPersonalNotice(binding) {
    if (!binding.deliveryTarget) return
    await enqueueOutbound(
      {
        adapterId: binding.adapterId,
        conversationKey: binding.conversationKey,
        source: "ai-run",
        authorization: { kind: "system-notice", inboundConversationKey: binding.conversationKey },
        personalContext: explicitHostPersonalSinkContext("fixed-notice"),
        request: {
          conversationRef: deliveryConversationRef(binding),
          deliveryTarget: binding.deliveryTarget,
          segments: [
            {
              type: "text",
              text: resolveScheduledNoticeI18n(binding.locale).personalDelivery(false),
            },
          ],
          metadata: { idempotencyKey: `execution-run:${binding.id}:personal-notice` },
        },
      },
      { executionContext: { automation: "service" } }
    )
  },
  resolveDriver(binding) {
    return getRunningAdapter(binding.adapterId)?.adapter.runPresentation
  },
  deliverFallback,
  deliverMilestone,
  async isCarriedByDelegation(binding) {
    for (const ancestor of await readRunAncestors(binding.runId)) {
      if (ancestor.kind !== "delegation") continue
      const bindings = await listExecutionRunBindings(ancestor.id)
      if (
        bindings.some(
          (row) => row.conversationKey === binding.conversationKey && row.status !== "disabled"
        )
      )
        return true
    }
    return false
  },
  async saveBinding(binding) {
    const current = await getDb().executionRunBindings.get(binding.id)
    if (current?.status === "disabled" && binding.status !== "disabled") return
    await getDb().executionRunBindings.put(binding)
  },
  async recordDegraded(binding, reason) {
    const current = await getDb().executionRunBindings.get(binding.id)
    if (current?.status === "disabled") return
    await updateExecutionRunBinding(binding.id, {
      status: "degraded",
      presentationState: {
        ...binding.presentationState,
        degradedReason: reason.slice(0, 500),
      },
      updatedAt: Date.now(),
    })
    await appendAudit({
      adapterId: binding.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: binding.conversationKey,
      reason: "run_projection_degraded",
      message: reason.slice(0, 500),
      fields: { runId: binding.runId, bindingId: binding.id },
    })
  },
  nativeEnabled,
  resolveQueueDepth(binding) {
    return countPendingConnectorInboundJobs(binding.conversationKey)
  },
}

let subscription: Subscription | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; immediate: boolean }>()
const projecting = new Map<string, Promise<void>>()

async function projectLatest(bindingId: string): Promise<void> {
  const existing = projecting.get(bindingId)
  if (existing) return existing
  const projection = (async () => {
    try {
      while (true) {
        const binding = await getDb().executionRunBindings.get(bindingId)
        if (!binding || binding.status === "disabled") return
        const run = await getDb().executionRuns.get(binding.runId)
        const snapshot = run?.latestSnapshot
        const retryUpdate = isRetryProjectionPending(binding, run?.retry)
        if (binding.status === "finished" && !retryUpdate) return
        if (!snapshot || (!retryUpdate && snapshot.revision <= binding.lastProjectedRevision)) {
          return
        }
        await projectExecutionRunBinding(binding, snapshot, defaultDependencies, {
          ...(run?.retry ? { retry: run.retry } : {}),
        })
      }
    } catch (error) {
      console.error(`[run-presentation] projection failed for binding=${bindingId}`, error)
    } finally {
      projecting.delete(bindingId)
    }
  })()
  projecting.set(bindingId, projection)
  return projection
}

const MAX_TERMINAL_NATIVE_REPLAY_ATTEMPTS = 12

function isBindingFrozen(binding: ExecutionRunBinding): boolean {
  return (
    binding.status === "finished" ||
    binding.status === "disabled" ||
    (binding.status === "degraded" && binding.presentationState?.terminalFallbackDelivered === true)
  )
}

export function areExecutionRunPresentationsFrozen(
  bindings: readonly ExecutionRunBinding[]
): boolean {
  return bindings.every(isBindingFrozen)
}

/**
 * Ensure a terminal run card is frozen before the authoritative answer is
 * enqueued. The function actively projects pending bindings, so correctness
 * does not depend on the liveQuery subscription having started or fired.
 */
export async function waitForExecutionRunPresentationFreeze(
  runId: string,
  timeoutMs = 30_000
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (true) {
    const bindings = await listExecutionRunBindings(runId)
    if (bindings.length === 0 || areExecutionRunPresentationsFrozen(bindings)) return true

    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      await disableAndDrainRunProjections(bindings)
      return false
    }
    const projection = Promise.all(
      bindings
        .filter((binding) => !isBindingFrozen(binding))
        .map((binding) => projectLatest(binding.id))
    )
    const completed = await Promise.race([
      projection.then(() => true),
      new Promise<false>((resolve) => {
        setTimeout(() => resolve(false), remainingMs)
      }),
    ])
    if (!completed) {
      await disableAndDrainRunProjections(bindings)
      return false
    }
    if (!areExecutionRunPresentationsFrozen(await listExecutionRunBindings(runId))) {
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now())))
      })
    }
  }
}

async function disableAndDrainRunProjections(
  bindings: readonly ExecutionRunBinding[]
): Promise<void> {
  const pending = bindings.filter((binding) => !isBindingFrozen(binding))
  await Promise.all(
    pending.map((binding) =>
      updateExecutionRunBinding(binding.id, {
        status: "disabled",
        updatedAt: Date.now(),
      })
    )
  )
  await Promise.all(
    pending.map((binding) => projecting.get(binding.id)).filter(Boolean) as Promise<void>[]
  )
  // A stale in-flight projection may have checkpointed after the first write.
  // Reassert the terminal disabled state only after every platform mutation
  // has settled, so the caller can safely enqueue the independent answer.
  await Promise.all(
    pending.map((binding) =>
      updateExecutionRunBinding(binding.id, {
        status: "disabled",
        updatedAt: Date.now(),
      })
    )
  )
}

function schedule(
  binding: ExecutionRunBinding,
  snapshot: RunProjectionSnapshot,
  latestEventType?: RunEventType
): void {
  if (projecting.has(binding.id)) return
  const delay =
    binding.lastProjectedRevision === 0 ||
    TERMINAL.has(snapshot.status) ||
    ["waiting", "paused", "recovery_required"].includes(snapshot.status) ||
    (latestEventType !== undefined && IMMEDIATE_EVENT_TYPES.has(latestEventType))
      ? 0
      : COALESCE_MS
  const pending = timers.get(binding.id)
  if (pending) {
    if (pending.immediate || delay > 0) return
    clearTimeout(pending.timer)
  }
  timers.set(binding.id, {
    immediate: delay === 0,
    timer: setTimeout(() => {
      timers.delete(binding.id)
      void projectLatest(binding.id)
    }, delay),
  })
}

export function heartbeatExecutionRunBinding(bindingId: string): Promise<void> {
  const existing = projecting.get(bindingId)
  if (existing) return existing
  const projection = runHeartbeatExecutionRunBinding(bindingId)
  projecting.set(bindingId, projection)
  return projection.finally(() => {
    if (projecting.get(bindingId) === projection) projecting.delete(bindingId)
  })
}

async function runHeartbeatExecutionRunBinding(bindingId: string): Promise<void> {
  const binding = await getDb().executionRunBindings.get(bindingId)
  if (
    !binding ||
    (binding.status !== "active" && binding.status !== "degraded") ||
    binding.deliveryMode === "none" ||
    (binding.deliveryMode === "final-only" && !binding.presentationState?.pendingMutation)
  ) {
    return
  }
  const snapshot = (await getDb().executionRuns.get(binding.runId))?.latestSnapshot
  if (!snapshot) return
  const isTerminal = TERMINAL.has(snapshot.status)
  const hasPendingNativeMutation = Boolean(binding.presentationState?.pendingMutation)
  if (isTerminal) {
    if (binding.status !== "degraded" || !hasPendingNativeMutation) return
    const driver = defaultDependencies.nativeEnabled(binding)
      ? defaultDependencies.resolveDriver(binding)
      : undefined
    if (!driver || !binding.platformMessageId) {
      await defaultDependencies.saveBinding({
        ...binding,
        status: "finished",
        presentationState: {
          ...binding.presentationState,
          terminalFallbackDelivered: undefined,
        },
        updatedAt: Date.now(),
      })
      return
    }
    const attempts =
      typeof binding.presentationState?.terminalReplayAttempts === "number"
        ? binding.presentationState.terminalReplayAttempts
        : 0
    if (attempts >= MAX_TERMINAL_NATIVE_REPLAY_ATTEMPTS) {
      await defaultDependencies.recordDegraded(binding, "terminal_replay_exhausted")
      await defaultDependencies.saveBinding({
        ...binding,
        status: "finished",
        presentationState: {
          ...binding.presentationState,
          terminalFallbackDelivered: undefined,
        },
        updatedAt: Date.now(),
      })
      return
    }
    let latestBinding = binding
    try {
      const contextualSnapshot: RunProjectionSnapshot = {
        ...snapshot,
        ...(!snapshot.locale && binding.locale ? { locale: binding.locale } : {}),
        elapsedMs: Math.max(0, Date.now() - snapshot.startedAt),
        connectorQueueDepth: await countPendingConnectorInboundJobs(binding.conversationKey),
      }
      const projected = projectImSafeSnapshot(contextualSnapshot)
      if (projected.redacted) {
        await defaultDependencies.recordDegraded(binding, "pii_gate_blocked")
      }
      const checkpoint = async (checkpointRef: RunPresentationRef) => {
        latestBinding = {
          ...latestBinding,
          ...(checkpointRef.platformMessageId
            ? { platformMessageId: checkpointRef.platformMessageId }
            : {}),
          ...(checkpointRef.opaqueState ? { presentationState: checkpointRef.opaqueState } : {}),
          updatedAt: Date.now(),
        }
        await defaultDependencies.saveBinding(latestBinding)
      }
      if (!(await defaultDependencies.checkPersonal(latestBinding, snapshot))) {
        await defaultDependencies.deliverPersonalNotice?.(latestBinding)
        return
      }
      const ref = await driver.finish(presentationRef(latestBinding), projected.snapshot, {
        checkpoint,
      })
      await defaultDependencies.saveBinding({
        ...latestBinding,
        deliveryMode: "native",
        ...(ref.platformMessageId ? { platformMessageId: ref.platformMessageId } : {}),
        presentationState: {
          ...(ref.opaqueState ?? latestBinding.presentationState),
          terminalFallbackDelivered: undefined,
          terminalReplayAttempts: undefined,
        },
        lastProjectedRevision: snapshot.revision,
        status: "finished",
        updatedAt: Date.now(),
      })
    } catch (error) {
      const nextAttempts = attempts + 1
      await defaultDependencies.recordDegraded(latestBinding, errorMessage(error))
      await defaultDependencies.saveBinding({
        ...latestBinding,
        status: nextAttempts >= MAX_TERMINAL_NATIVE_REPLAY_ATTEMPTS ? "finished" : "degraded",
        presentationState: {
          ...latestBinding.presentationState,
          terminalFallbackDelivered:
            nextAttempts >= MAX_TERMINAL_NATIVE_REPLAY_ATTEMPTS ? undefined : true,
          terminalReplayAttempts: nextAttempts,
        },
        updatedAt: Date.now(),
      })
    }
    return
  }
  if (!(await defaultDependencies.checkPersonal(binding, snapshot))) {
    if (!binding.presentationState?.personalWithheld)
      await defaultDependencies.deliverPersonalNotice?.(binding)
    await defaultDependencies.saveBinding({
      ...binding,
      presentationState: { ...binding.presentationState, personalWithheld: true },
      updatedAt: Date.now(),
    })
    return
  }
  if (binding.deliveryMode === "append") {
    try {
      const contextualSnapshot: RunProjectionSnapshot = {
        ...snapshot,
        ...(!snapshot.locale && binding.locale ? { locale: binding.locale } : {}),
        elapsedMs: Math.max(0, Date.now() - snapshot.startedAt),
        connectorQueueDepth: await countPendingConnectorInboundJobs(binding.conversationKey),
      }
      const projected = projectImSafeSnapshot(contextualSnapshot)
      const projectedSnapshot = projected.snapshot
      if (projected.redacted) {
        await defaultDependencies.recordDegraded(binding, "pii_gate_blocked")
      }
      const result = await defaultDependencies.deliverFallback(binding, projectedSnapshot)
      if (result.delivered) {
        await defaultDependencies.saveBinding({
          ...binding,
          ...(result.ref.platformMessageId
            ? { platformMessageId: result.ref.platformMessageId }
            : {}),
          ...(result.ref.opaqueState ? { presentationState: result.ref.opaqueState } : {}),
          updatedAt: Date.now(),
        })
      }
    } catch (error) {
      await defaultDependencies.recordDegraded(binding, errorMessage(error))
    }
    return
  }
  const driver = defaultDependencies.nativeEnabled(binding)
    ? defaultDependencies.resolveDriver(binding)
    : undefined
  if (!driver || !binding.platformMessageId) return
  let latestBinding = binding
  try {
    const contextualSnapshot: RunProjectionSnapshot = {
      ...snapshot,
      ...(!snapshot.locale && binding.locale ? { locale: binding.locale } : {}),
      elapsedMs: Math.max(0, Date.now() - snapshot.startedAt),
      connectorQueueDepth: await countPendingConnectorInboundJobs(binding.conversationKey),
    }
    const projected = projectImSafeSnapshot(contextualSnapshot)
    const projectedSnapshot = projected.snapshot
    if (projected.redacted) {
      await defaultDependencies.recordDegraded(binding, "pii_gate_blocked")
    }
    const checkpoint = async (checkpointRef: RunPresentationRef) => {
      latestBinding = {
        ...latestBinding,
        ...(checkpointRef.platformMessageId
          ? { platformMessageId: checkpointRef.platformMessageId }
          : {}),
        ...(checkpointRef.opaqueState ? { presentationState: checkpointRef.opaqueState } : {}),
        updatedAt: Date.now(),
      }
      await defaultDependencies.saveBinding(latestBinding)
    }
    if (!(await defaultDependencies.checkPersonal(latestBinding, snapshot))) {
      await defaultDependencies.deliverPersonalNotice?.(latestBinding)
      return
    }
    const ref = await driver.update(presentationRef(latestBinding), projectedSnapshot, {
      checkpoint,
    })
    await defaultDependencies.saveBinding({
      ...latestBinding,
      ...(ref.platformMessageId ? { platformMessageId: ref.platformMessageId } : {}),
      ...(ref.opaqueState ? { presentationState: ref.opaqueState } : {}),
      updatedAt: Date.now(),
    })
  } catch (error) {
    await defaultDependencies.recordDegraded(latestBinding, errorMessage(error))
  }
}

export function startExecutionRunPresentationRunner(): () => void {
  if (subscription) return stopExecutionRunPresentationRunner
  subscription = Dexie.liveQuery(async () => {
    const { executionRunBindings, executionRuns } = getDb()
    // A finished card changes once more only when its run is retried, so the
    // rest of the finished ones are not read.
    const retried = await executionRuns.where("retry.at").above(Dexie.minKey).primaryKeys()
    const [open, finished] = await Promise.all([
      executionRunBindings.where("status").anyOf("active", "degraded").toArray(),
      executionRunBindings
        .where("runId")
        .anyOf(retried)
        .filter(
          (binding) =>
            binding.status === "finished" &&
            binding.presentationState?.projectedRetryAt === undefined
        )
        .toArray(),
    ])
    return Promise.all(
      [...open, ...finished].map(async (binding) => {
        const run = await getDb().executionRuns.get(binding.runId)
        const needsWork =
          (binding.status !== "finished" &&
            Boolean(run?.latestSnapshot) &&
            run!.latestSnapshot!.revision > binding.lastProjectedRevision) ||
          isRetryProjectionPending(binding, run?.retry)
        return {
          binding,
          run,
          snapshot: run?.latestSnapshot,
          needsWork,
          latestEvent: needsWork
            ? await getDb()
                .executionRunEvents.where("[runId+seq]")
                .between([binding.runId, 0], [binding.runId, Number.POSITIVE_INFINITY])
                .last()
            : undefined,
        }
      })
    )
  }).subscribe({
    next(rows) {
      for (const { binding, snapshot, needsWork, latestEvent } of rows) {
        if (snapshot && (needsWork ?? snapshot.revision > binding.lastProjectedRevision)) {
          schedule(binding, snapshot, latestEvent?.type)
        }
      }
    },
    error(error) {
      console.error("[run-presentation] subscription failed", error)
    },
  })
  heartbeatTimer = setInterval(() => {
    void getDb()
      .executionRunBindings.where("status")
      .anyOf("active", "degraded")
      .primaryKeys()
      .then((ids) =>
        Promise.all(ids.map((id) => heartbeatExecutionRunBinding(String(id)))).then(() => undefined)
      )
      .catch(() => undefined)
  }, 5_000)
  return stopExecutionRunPresentationRunner
}

function stopExecutionRunPresentationRunner(): void {
  subscription?.unsubscribe()
  subscription = null
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = null
  for (const { timer } of timers.values()) clearTimeout(timer)
  timers.clear()
}

export function __resetExecutionRunPresentationRunnerForTesting(): void {
  stopExecutionRunPresentationRunner()
  projecting.clear()
}
