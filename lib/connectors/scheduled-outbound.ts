/**
 * Proactive outbound via scheduler — Task 108 + IM-completion §G2.
 *
 * Registers two scheduler-event handlers:
 *
 *   connection:outbound:send
 *     Payload: { adapterId, conversationKey, segments, idempotencyKey? }
 *     Action:  Calls enqueueOutbound directly — no AI involved.
 *
 *   connection:scheduled:digest
 *     Payload: { adapterId, conversationKey, characterId, prompt, sessionId?, projectId? }
 *     Action:  Drives a real AI turn via the full build-options pipeline:
 *              resolveSendOptions → safeSendPrompt (PII gate) →
 *              assistantReplyToSegments → enqueueOutbound. A2UI surfaces
 *              the assistant creates are projected into MessageSegment.a2ui
 *              segments so adapters can route them through the per-platform
 *              A2UI mappers.
 *
 * Call `installScheduledOutboundHandlers()` once at app startup — done
 * synchronously in `ConnectorBusProvider`'s boot effect, before the async
 * adapter/runner boot, so the executors are registered before any due
 * `connection:*` scheduler task can fire.
 */

import {
  personalSinkContextForRun,
  sessionPersonalSinkContext,
} from "@/lib/execution/personal-sink"
import {
  createPreviewGate,
  createReplyStream,
  discloseReplyStreamText,
  discloseReplyStreamSegments,
} from "./reply-stream"
import { getBus } from "./bus"
import {
  holdReplyAsDraft,
  readConversationReplyPolicy,
  watchReplyStop,
  type ReplyStopReason,
} from "./held-reply"
import { registerTaskExecutor } from "@/lib/scheduler/task-scheduler"
import {
  enqueueAnswer,
  enqueueAuthorized,
  type OutboundAuthorization,
} from "@/lib/connectors/delivery-gateway"
import {
  taskPlanOrigin,
  type ActionReviewPlanOrigin,
} from "@/lib/policy/action-review/plan-context"
import { CONNECTION_OFF_ERROR } from "@/lib/db/outbound-jobs"
import { getDb } from "@/lib/db/schema"
import { resolveCharacterById } from "@/lib/db/characters"
import { getSettings } from "@/lib/db/settings"
import { resolveSendOptions, type InboxSendPolicy } from "@/lib/claude/build-options"
import { tryBuildRetrievalVectorDeps } from "@/lib/retrieval/runtime"
import { tryBuildMemoryDeps } from "@/lib/memory/runtime/build-deps"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import { assistantReplyToSegments } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import { buildOutboundDeliverableGroups } from "@/lib/connectors/outbound-deliverables"
import { sanitizeOutboundSegments } from "@cognia/a2ui-core/segment-sanitize"
import { safeSendPrompt, PiiGateBlocked } from "@/lib/connectors/ai-loop/safe-send-prompt"
import {
  formatScheduledSlot,
  resolveScheduledNoticeI18n,
} from "@/lib/connectors/scheduled-notice-i18n"
import { isLateDelivery } from "@/lib/scheduler/catchup-policy"
import { runAsScheduledRun } from "@/lib/scheduler/execution-run"
import { chosenIdempotencyKey } from "@/lib/db/outbound-jobs"
import { findOriginSession, type SessionOrigin } from "./session-bindings"
import { incompleteRunStop, withIncompleteNote } from "./ai-loop/incomplete-run"
import { registerImElicitationContext } from "./hitl/im-elicitation-context"
import { makeImPermissionResponder } from "./hitl/tool-approval"
import {
  createUnattendedPermissionResponder,
  needsApprovalSummary,
  NEEDS_APPROVAL_STATUS,
} from "@/lib/ai/agent/execution/permissions/unattended-responder"
import { createUnattendedPark } from "@/lib/ai/agent/execution/permissions/unattended-park"
import type { CapturePermissionDecision } from "@/lib/ai/agent/execution/capture-types"
import type { OutboundToolPlannerOptions } from "@/lib/policy/action-review/plan-tool-call"
import { holdExecutionClock } from "@/lib/execution/execution-clock"
import {
  AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  type AgentCapabilityGrantV1,
} from "@cognia/agent-config-types/agent-capability-grant"
import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import { appendAudit } from "./audit"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import {
  parseConversationKey,
  type ConversationDeliveryTarget,
  type ConversationReference,
} from "@cognia/plugin-contract/types/connectors/event"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { OutboundJobSource, OutboundJobWorkflowSource } from "@/lib/db/connector-types"
import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"

// ---------------------------------------------------------------------------
// Payload shapes (informal — the scheduler passes Record<string,unknown>)
// ---------------------------------------------------------------------------

interface OutboundSendPayload {
  adapterId: string
  conversationKey: string
  segments: MessageSegment[]
  idempotencyKey?: string
  /**
   * Provenance override (added at schema v41). Workflows that drop a job
   * onto the scheduler MUST pass `source: "workflow"` + `sourceWorkflow`
   * so the inbox UI can show the right badge. Manual user schedules can
   * omit this; the handler defaults to `"manual"` because the dominant
   * use of the connector outbound scheduler is a human queuing a future
   * send (recurring reminder, time-zone-aware broadcast, etc.).
   */
  source?: OutboundJobSource
  sourceWorkflow?: OutboundJobWorkflowSource
}

interface ScheduledDigestPayload {
  adapterId: string
  conversationKey: string
  characterId: string
  prompt: string
  /** The chat the schedule was made in, and its project (`null` for none). */
  sessionId?: string
  projectId?: string | null
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isOutboundSendPayload(d: unknown): d is OutboundSendPayload {
  if (!d || typeof d !== "object") return false
  const p = d as Record<string, unknown>
  return (
    typeof p.adapterId === "string" &&
    typeof p.conversationKey === "string" &&
    Array.isArray(p.segments)
  )
}

function isScheduledDigestPayload(d: unknown): d is ScheduledDigestPayload {
  if (!d || typeof d !== "object") return false
  const p = d as Record<string, unknown>
  return (
    typeof p.adapterId === "string" &&
    typeof p.conversationKey === "string" &&
    typeof p.characterId === "string" &&
    typeof p.prompt === "string" &&
    (p.sessionId === undefined || typeof p.sessionId === "string") &&
    (p.projectId === undefined || p.projectId === null || typeof p.projectId === "string")
  )
}

// ---------------------------------------------------------------------------
// Handler: connection:outbound:send
// ---------------------------------------------------------------------------

async function handleOutboundSend(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<{ success: boolean; output?: Record<string, unknown>; error?: string }> {
  if (signal?.aborted) {
    return { success: false, error: "Outbound send aborted" }
  }
  const payload = execution.input ?? task.payload
  if (!isOutboundSendPayload(payload)) {
    return { success: false, error: "Invalid connection:outbound:send payload" }
  }

  const { adapterId, conversationKey, segments, idempotencyKey } = payload
  const now = Date.now()

  const deliveryTarget = (await getConnectorConversationState(conversationKey))?.deliveryTarget
  if (signal?.aborted) {
    return { success: false, error: "Outbound send aborted" }
  }
  if (!deliveryTarget || deliveryTarget.address.adapterId !== adapterId) {
    return {
      success: false,
      error: "No persisted delivery target is available for this scheduled conversation",
    }
  }

  const logicalId = execution.originExecutionId ?? execution.id
  // A fixed key names the message, not one slot of it (as in `im-push-executor`).
  const chosenKey = idempotencyKey && chosenIdempotencyKey(idempotencyKey, conversationKey)
  const resolvedIdempotencyKey =
    chosenKey && task.trigger.type === "once" ? chosenKey : `${chosenKey ?? task.id}:${logicalId}`
  try {
    const existingRows = await getDb()
      .outboundQueue.where("idempotencyKey")
      .equals(resolvedIdempotencyKey)
      .toArray()
    const existing = existingRows.find(
      (row) =>
        row.syncedFromHost !== true &&
        row.adapterId === adapterId &&
        row.conversationKey === conversationKey &&
        row.status !== "deadlettered"
    )
    if (existing) {
      return { success: true, output: { jobId: existing.id, reused: true } }
    }

    return await runAsScheduledRun(task, execution, signal, async (runId) => {
      const result = await enqueueAuthorized(
        {
          adapterId,
          conversationKey,
          request: {
            conversationRef: deliveryTarget.conversationRef,
            deliveryTarget,
            segments: sanitizeOutboundSegments(segments),
            metadata: {
              idempotencyKey: resolvedIdempotencyKey,
            },
          },
          source: payload.source ?? "manual",
          sourceWorkflow: payload.source === "workflow" ? payload.sourceWorkflow : undefined,
          // Whoever wrote the task, nobody is watching when it fires (ADR-0239).
          authorization: {
            kind: "unattended",
            ownerRef: `task:${task.id}`,
            origin: taskPlanOrigin(task),
          },
          personalContext: { executionRunId: runId },
        },
        {
          ...(signal ? { signal } : {}),
          executionContext: { executionRunId: runId },
        }
      )
      if (result.kind === "drafted") {
        // Held for a person to approve: the task did what it can, so it is not
        // retried into a second draft.
        return { success: true, output: { draftId: result.draft.id, heldAsDraft: true } }
      }
      const job = result.job

      await appendAudit({
        adapterId,
        kind: "outbound.enqueued",
        at: now,
        conversationKey,
        message: `scheduler:outbound:send jobId=${job.id}`,
      }).catch(() => undefined)

      return { success: true, output: { jobId: job.id } }
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { success: false, error: msg }
  }
}

// ---------------------------------------------------------------------------
// Handler: connection:scheduled:digest
// ---------------------------------------------------------------------------

/**
 * The runAndCapture-style wrapper the digest handler drives. Defaults to
 * `safeSendPrompt` (PII gate + the production capture). Tests inject a
 * mock returning a deterministic `{text, messageId, a2uiSurfaces?}`.
 */
type DigestSendPromptFn = typeof safeSendPrompt

let injectedDigestSender: DigestSendPromptFn = safeSendPrompt

/**
 * Test hook — swap the sendPrompt implementation. Exported so the
 * connector test suite can drive deterministic AI replies without
 * spinning up the sidecar.
 */
export function __setDigestSendPromptForTesting(fn: DigestSendPromptFn | null): void {
  injectedDigestSender = fn ?? safeSendPrompt
}

/**
 * Who answers the digest turn's tool requests (ADR-0239). It also decides how
 * the turn's outbound calls are planned: attended in the conversation a person
 * clicked in, unattended otherwise.
 *
 * - `parked`: a scheduled digest. A request waits for a person on the desktop
 *   or a paired phone (ADR-0224); the wait stops the turn's and the
 *   execution's clocks, and the park bounds it.
 * - `conversation`: a turn a person started in the conversation by clicking a
 *   card. A request becomes an approval card there, like an IM reply's.
 * - `none`: nobody can answer (an external agent asked for the turn). A request
 *   is denied at once.
 *
 * Whatever answers, a request that went unapproved for want of an answer ends
 * the run `needs_approval`.
 */
export type DigestApprover =
  | {
      kind: "parked"
      /** Shown on the parked approval. */
      label: string
      /** The origin the turn's outbound calls are planned in. */
      outboundOrigin: () => Promise<ActionReviewPlanOrigin>
      /** The scheduled execution's signal: it holds the execution's clock. */
      signal?: AbortSignal
    }
  | {
      kind: "conversation"
      /** remoteUserId of the person who clicked; they may answer the cards. */
      initiatorUserId?: string
    }
  | {
      kind: "none"
      /** Where the turn came from, for the message the model is given. */
      surface: string
    }

/**
 * Input shape for the core AI-loop runner. Used by both the scheduled
 * task executor and the connector-callback handler so both code paths
 * share one production-grade implementation (resolveSendOptions →
 * safeSendPrompt → assistantReplyToSegments → enqueueOutbound).
 */
export interface RunDigestInput {
  /** Verified callback anchor captured before another message can replace it. */
  deliveryTarget?: ConversationDeliveryTarget
  adapterId: string
  conversationKey: string
  /** The chat this work was started from. Default: the one the conversation is working in. */
  origin?: SessionOrigin
  /** Optional character override; falls back to session.characterId. */
  characterId?: string
  /** The user-visible prompt the assistant should respond to. */
  prompt: string
  /** Optional id surfaced in audit fields (scheduled task id, callback trigger id, etc.). */
  sourceTaskId?: string
  /**
   * The slot this run was supposed to fire at, when it fired LATE (catch-up or
   * backfill). Set it and the reply carries a "delayed" note, because a digest
   * that lands at 09:12 otherwise reads as the 09:12 state. Leave undefined for
   * on-time runs and for callback-driven turns, which are never late.
   */
  lateForSlot?: Date
  /**
   * What authorizes delivering the reply (ADR-0239): the task's origin for a
   * scheduled digest, the clicked conversation for a callback turn. Default:
   * an unattended send in the bound session's origin.
   */
  authorization?: OutboundAuthorization
  /** Who answers the turn's tool requests. Default: nobody (`none`). */
  approver?: DigestApprover
  /** Customise the turn (a scheduled digest's unattended permission profile). */
  capabilityGrants?: AgentCapabilityGrantV1[]
  /** Cancels the turn (the scheduled execution's signal). */
  signal?: AbortSignal
  /**
   * Called once, right before the model runs: nothing has been done until then,
   * and anything may have been from then on. A rejection stops the turn.
   */
  onStart?: () => Promise<void>
}

export interface RunDigestResult {
  success: boolean
  output?: Record<string, unknown>
  error?: string
  /**
   * `needs-approval` when a tool request went unapproved for want of an answer;
   * `turn-incomplete` when the turn stopped early and what it had was sent.
   */
  terminalReason?: "needs-approval" | "turn-incomplete"
  /** `false` when another try would do the turn's work twice or end the same way. */
  retryable?: false
  /** Why nothing was done, for a caller that explains it to a person. */
  refusal?: "session_missing" | "pii_blocked"
}

/** The digest turn's permission handling, built from its {@link DigestApprover}. */
interface DigestPermissions {
  onPermissionRequest: (request: PermissionRequestEvent) => Promise<CapturePermissionDecision>
  outboundPolicy: OutboundToolPlannerOptions
  pauseTimeoutWhileAwaitingPermission: boolean
  /** True once a request went unapproved for want of an answer. */
  needsApproval: () => boolean
  /** One line for the run list: `needs approval: im_broadcast`. */
  summary: () => string
  /** The requests nobody approved, in arrival order. */
  denials: () => readonly { requestId: string; toolName: string }[]
  finish: (status: "completed" | "failed" | "cancelled") => Promise<void>
}

function digestPermissions(
  approver: DigestApprover,
  turn: {
    sessionId: string
    runId?: string
    projectId?: string
    adapterId: string
    conversationKey: string
    /** Absent when the conversation's platform is unknown: no card can reach it. */
    conversationRef?: ConversationReference
    deliveryTarget?: ConversationDeliveryTarget
    approvalMode?: "prompt" | "yolo"
    signal: AbortSignal
  }
): DigestPermissions {
  if (approver.kind === "parked") {
    const responder = createUnattendedPermissionResponder("scheduled digest", {
      park: createUnattendedPark({
        origin: "scheduler",
        sessionId: turn.sessionId,
        label: approver.label,
        ...(turn.projectId ? { projectId: turn.projectId } : {}),
        signal: turn.signal,
      }),
    })
    return {
      onPermissionRequest: async (request) => {
        // A parked request is a person's think-time, not the task running long.
        const release = holdExecutionClock(approver.signal)
        try {
          return await responder.onPermissionRequest(request)
        } finally {
          release()
        }
      },
      outboundPolicy: { unattended: true, origin: approver.outboundOrigin },
      pauseTimeoutWhileAwaitingPermission: true,
      needsApproval: responder.needsApproval,
      summary: () => needsApprovalSummary(responder),
      denials: () => responder.denials,
      finish: (status) => responder.finish(status),
    }
  }
  // Records what nobody approved: every request without a park, and a card
  // nobody answered before it expired.
  const unanswered = createUnattendedPermissionResponder(
    approver.kind === "none" ? approver.surface : "connector callback"
  )
  const conversationRef = turn.conversationRef
  const common = {
    needsApproval: unanswered.needsApproval,
    summary: () => needsApprovalSummary(unanswered),
    denials: () => unanswered.denials,
    finish: async () => undefined,
  }
  if (approver.kind === "none" || !conversationRef) {
    return {
      ...common,
      onPermissionRequest: async (request) => unanswered.onPermissionRequest(request),
      outboundPolicy: { unattended: true },
      pauseTimeoutWhileAwaitingPermission: false,
    }
  }
  const card = makeImPermissionResponder({
    sessionId: turn.sessionId,
    ...(turn.runId ? { runId: turn.runId } : {}),
    adapterId: turn.adapterId,
    conversationKey: turn.conversationKey,
    conversationRef,
    ...(turn.deliveryTarget ? { deliveryTarget: turn.deliveryTarget } : {}),
    ...(turn.approvalMode ? { approvalMode: turn.approvalMode } : {}),
    ...(approver.initiatorUserId ? { initiatorUserId: approver.initiatorUserId } : {}),
    signal: turn.signal,
    onUnanswered: (request) => unanswered.onPermissionRequest(request),
  })
  return {
    ...common,
    onPermissionRequest: card,
    // The person who clicked is in the conversation and answers asks there.
    outboundPolicy: { unattended: false },
    // The card waits for a tap; its TTL bounds the wait.
    pauseTimeoutWhileAwaitingPermission: true,
  }
}

/**
 * Run one auto-mode AI turn against the given conversation. Pure async
 * function — no scheduler coupling — so the connector-callback handler
 * can call it directly without registering an extra task type.
 */
export async function runConnectorDigestTurn(input: RunDigestInput): Promise<RunDigestResult> {
  const { adapterId, conversationKey, characterId, prompt, sourceTaskId, lateForSlot } = input
  const now = Date.now()

  // ── Step 1: resolve the ChatSession bound to this conversation ────────
  // The session must already exist — scheduled digests don't auto-create
  // a session because there is no inbound user event to seed conversation
  // context. If the session is missing the task fails loud so the
  // operator can repair the binding.
  const session = await findOriginSession(conversationKey, input.origin)
  if (!session) {
    await appendAudit({
      adapterId,
      kind: "adapter.error",
      at: now,
      conversationKey,
      reason: "session_missing",
      message: `scheduler:digest: no ChatSession for ${conversationKey}`,
    })
    return {
      success: false,
      error: `No ChatSession for ${conversationKey}`,
      refusal: "session_missing",
    }
  }

  if (
    input.deliveryTarget &&
    (input.deliveryTarget.address.adapterId !== adapterId ||
      input.deliveryTarget.address.conversationKey !== conversationKey)
  )
    return { success: false, error: "Callback delivery target belongs to another conversation" }

  // ── Step 2: load character / settings, and what the conversation allows ──
  // The character and the settings are best-effort: resolveSendOptions
  // tolerates their absence. The conversation's policy is not: without it
  // nobody knows whether the AI may speak here.
  const effectiveCharacterId = characterId ?? session.characterId
  const [appSettings, character] = await Promise.all([
    getSettings().catch(() => undefined),
    effectiveCharacterId
      ? resolveCharacterById(effectiveCharacterId).catch(() => undefined)
      : Promise.resolve(undefined),
  ])
  const readPolicy = () =>
    readConversationReplyPolicy(adapterId, conversationKey, effectiveCharacterId)
  let policy: Awaited<ReturnType<typeof readPolicy>>
  try {
    policy = await readPolicy()
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
  const { adapter: adapterRow, override: overrideRow, suppression } = policy
  const stopped = async (reason: ReplyStopReason): Promise<RunDigestResult> => {
    await appendAudit({
      adapterId,
      kind: "inbound.policy_blocked",
      at: Date.now(),
      conversationKey,
      reason,
      message: "scheduler:digest suppressed",
    })
    return { success: true, output: { suppressed: reason } }
  }
  if (adapterRow?.enabled === false) return stopped(CONNECTION_OFF_ERROR)
  const inboxPolicy: InboxSendPolicy = {
    quietHours: suppression.quietHours,
    muted: suppression.muted,
    ...(policy.permission === "none" ? { forcedMode: "manual" as const } : {}),
  }

  // Twin runtime injection (parity with runtime.ts ai-run + the in-app chat
  // path): ground a twin-bound character's digest reply in the twin's
  // knowledge, through the shared vector search path when one is configured and by
  // keyword otherwise.
  const twinHandshake =
    character?.twinId && prompt.trim() ? await tryBuildRetrievalVectorDeps() : undefined

  // Long-term memory recall parity (see runtime.ts): ground the scheduled
  // digest reply in the operator's memory store. No-ops when memory is off.
  const memoryHandshake = prompt.trim()
    ? await tryBuildMemoryDeps(resolveMemoryConfig(appSettings?.memory))
    : undefined

  const sendOptions = await resolveSendOptions({
    session,
    character,
    appSettings,
    conversationKey,
    platformBinding: session.platformBinding,
    inboxPolicy,
    twinDeps: twinHandshake,
    twinUserMessage: character?.twinId && prompt.trim() ? prompt : undefined,
    memoryDeps: memoryHandshake,
    memoryUserMessage: memoryHandshake ? prompt : undefined,
    ...(input.capabilityGrants?.length ? { capabilityGrants: input.capabilityGrants } : {}),
  })

  // ── Step 3: suppression gate (quiet hours / muted / Silent) ──────────
  const suppressed = async (
    reason: NonNullable<typeof sendOptions.suppressedReason>
  ): Promise<RunDigestResult> => {
    await appendAudit({
      adapterId,
      kind:
        reason === "quiet_hours"
          ? "inbound.deferred_quiet_hours"
          : reason === "muted"
            ? "inbound.deferred_muted"
            : "inbound.deferred_manual_mode",
      at: Date.now(),
      conversationKey,
      reason,
      message: "scheduler:digest suppressed",
    })
    return { success: true, output: { suppressed: reason } }
  }
  if (sendOptions.suppressedReason) return suppressed(sendOptions.suppressedReason)

  // A turn whose answer has nowhere to go must not run at all.
  const deliveryTarget = input.deliveryTarget ?? session.platformBinding?.deliveryTarget
  if (!deliveryTarget || deliveryTarget.address.adapterId !== adapterId) {
    return { success: false, error: "Scheduled digest has no persisted delivery target" }
  }

  // Nobody wants the rest of the turn once a person takes the conversation over
  // or the connection is turned off.
  const stopController = new AbortController()
  const captureSignal = input.signal
    ? AbortSignal.any([input.signal, stopController.signal])
    : stopController.signal

  // ── Step 4: drive the AI turn (PII gate + capture) ──────────────────
  // The resolver minted this exact Host execution spec before capture. Keep
  // its id after the run closes; active-session inference cannot prove a final.
  const personalContext = sendOptions.execution?.identity.runId
    ? personalSinkContextForRun(
        { sessionId: session.id, executionRunId: sendOptions.execution.identity.runId },
        "scheduled digest execution unavailable"
      )
    : sessionPersonalSinkContext(session.id)

  // Register the IM elicitation context for the duration of the capture so a
  // digest/callback-fed `ask_user` call lands on an interactive card in this
  // conversation instead of the unwatched desktop dialog. Digest turns have
  // no single requester — anyone in the conversation may answer, hence the
  // explicit `conversation` actor scope. When the platform cannot be resolved
  // at all (no adapter row, malformed key) the card could never be addressed,
  // so the registration is skipped and the tool falls back to the desktop.
  let elicitationPlatform: PlatformKind | undefined =
    adapterRow?.type ?? deliveryTarget.address.platform
  if (!elicitationPlatform) {
    try {
      elicitationPlatform = parseConversationKey(conversationKey).platform
    } catch {
      elicitationPlatform = undefined
    }
  }
  const elicitationController = new AbortController()
  const turnSignal = AbortSignal.any([elicitationController.signal, captureSignal])
  const permissions = digestPermissions(
    input.approver ?? { kind: "none", surface: "connector digest" },
    {
      sessionId: session.id,
      ...(sendOptions.execution?.identity.runId
        ? { runId: sendOptions.execution.identity.runId }
        : {}),
      ...(session.projectId ? { projectId: session.projectId } : {}),
      adapterId,
      conversationKey,
      // A card can only be answered where it can be addressed.
      ...(elicitationPlatform
        ? {
            conversationRef: deliveryTarget.conversationRef,
          }
        : {}),
      deliveryTarget,
      ...(overrideRow?.approvalMode ? { approvalMode: overrideRow.approvalMode } : {}),
      signal: turnSignal,
    }
  )
  const unregisterImElicitation = elicitationPlatform
    ? registerImElicitationContext({
        sessionId: session.id,
        ...(sendOptions.execution?.identity.runId
          ? { runId: sendOptions.execution.identity.runId }
          : {}),
        adapterId,
        conversationKey,
        conversationRef: deliveryTarget.conversationRef,
        deliveryTarget,
        actorScope: { mode: "conversation" },
        signal: elicitationController.signal,
      })
    : undefined
  const previewGate = createPreviewGate(adapterId, conversationKey, effectiveCharacterId)
  const replyStream = createReplyStream({
    gate: previewGate,
    personalContext,
    conversationKey,
    adapter: getBus().getAdapter(adapterId),
    conversationRef: deliveryTarget.conversationRef,
    streamKey: `digest:${crypto.randomUUID()}`,
    signal: captureSignal,
    enabled: Boolean(
      input.deliveryTarget &&
      input.authorization?.kind === "origin-reply" &&
      input.authorization.inboundConversationKey === conversationKey &&
      input.sourceTaskId?.startsWith("cb:") &&
      adapterRow &&
      policy.permission === "send"
    ),
  })
  const unwatchReplyStop = watchReplyStop(
    adapterId,
    conversationKey,
    (reason) => stopController.abort(reason),
    effectiveCharacterId
  )
  let captured: Awaited<ReturnType<DigestSendPromptFn>>
  try {
    await input.onStart?.()
    captured = await injectedDigestSender(session.id, prompt, sendOptions, {
      adapterId,
      conversationKey,
      signal: captureSignal,
      ...(replyStream
        ? {
            onPartial: (text: string) => {
              const safeText = discloseReplyStreamText(text, character?.twinId)
              return replyStream.onPartial(safeText)
            },
          }
        : {}),
      onPermissionRequest: permissions.onPermissionRequest,
      outboundPolicy: permissions.outboundPolicy,
      ...(permissions.pauseTimeoutWhileAwaitingPermission
        ? { pauseTimeoutWhileAwaitingPermission: true }
        : {}),
    })
  } catch (err) {
    await replyStream?.cancel()
    await permissions.finish(captureSignal.aborted ? "cancelled" : "failed")
    if (stopController.signal.aborted) return stopped(stopController.signal.reason)
    const reason = err instanceof PiiGateBlocked ? "pii_blocked" : "ai_run_capture_failed"
    const msg = err instanceof Error ? err.message : String(err)
    await appendAudit({
      adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey,
      reason,
      message: msg,
    })
    return {
      success: false,
      error: msg,
      ...(err instanceof PiiGateBlocked
        ? { refusal: "pii_blocked" as const, retryable: false as const }
        : {}),
    }
  } finally {
    unwatchReplyStop()
    await replyStream?.captured()
    // The context dies with the turn — abort settles a prompt still pending
    // (defensive; a suspended ask_user blocks the capture above) and hides
    // the registration from any late plugin_tool_exec event.
    elicitationController.abort()
    unregisterImElicitation?.()
  }
  // The turn is over: close the run a parked request opened.
  await permissions.finish("completed")
  const stop = incompleteRunStop(captured)
  if (stop) {
    await appendAudit({
      adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey,
      reason: "ai_run_stopped_incomplete",
      message: stop.summary,
      fields: {
        scheduledTaskId: sourceTaskId,
        resultSubtype: captured.resultSubtype,
        stop: stop.reason,
      },
    }).catch(() => undefined)
  }
  // The reply is delivered as usual either way (it says what is still pending,
  // or that it is not the whole answer), and the run is marked for what it is:
  // waiting on a request nobody approved, or stopped before it was done.
  const settle = (result: RunDigestResult): RunDigestResult => {
    if (!result.success) return { ...result, retryable: false }
    if (permissions.needsApproval())
      return {
        success: false,
        error: permissions.summary(),
        terminalReason: "needs-approval",
        output: {
          ...result.output,
          status: NEEDS_APPROVAL_STATUS,
          needsApproval: [...permissions.denials()],
        },
      }
    if (stop)
      return {
        success: false,
        error: stop.summary,
        terminalReason: "turn-incomplete",
        output: { ...result.output, partial: true, stop: stop.reason },
      }
    return result
  }

  // ── Step 5: project text + A2UI surfaces into outbound segments ─────
  const platform = deliveryTarget.address.platform
  // A run that fired from a missed slot is labelled before projection, so the
  // note rides the same `text` segment every adapter already knows how to send
  // (rather than needing a per-platform surface). See `catchup-policy.ts` for
  // which task types can be late at all.
  const locale = appSettings?.language
  const answer = withIncompleteNote(captured.text, stop)
  const deliveredText = lateForSlot
    ? `${resolveScheduledNoticeI18n(locale).lateDelivery(
        formatScheduledSlot(lateForSlot, locale)
      )}\n\n${answer}`
    : answer
  let outboundSegments: MessageSegment[] = assistantReplyToSegments({
    text: deliveredText,
    a2uiSurfaces: captured.a2uiSurfaces,
    a2uiSurfaceOrder: captured.a2uiSurfaceOrder,
    telemetry: { adapterId, platform },
  })
  const twinDisclosure =
    replyStream && character?.twinId
      ? discloseReplyStreamSegments(outboundSegments, character.twinId)
      : undefined
  if (twinDisclosure) outboundSegments = twinDisclosure.segments
  const idempotencyKey = `airun:${captured.messageId}`

  // Re-derive the platform from the conversationKey rather than trusting
  // a payload field — the conversationKey format is the single source of
  // truth (it round-trips through `buildConversationKey`).
  if (input.signal?.aborted) {
    await replyStream?.cancel()
    return settle({ success: false, error: "Scheduled digest aborted before delivery" })
  }
  const deliverables = captured.deliverables ?? []
  const parts = buildOutboundDeliverableGroups({
    baseIdempotencyKey: idempotencyKey,
    replyGroups: [outboundSegments],
    deliverables,
  })
  if (parts.length === 0) {
    await replyStream?.cancel()
    return settle({ success: false, error: "The turn ended without an answer to send" })
  }
  const request = {
    conversationRef: deliveryTarget.conversationRef,
    deliveryTarget,
    segments: outboundSegments,
    metadata: {
      idempotencyKey,
      ...(twinDisclosure ? { provenance: twinDisclosure.provenance } : {}),
      scheduledTaskId: sourceTaskId,
    },
  }
  const heldForReview = (draftId: string) =>
    settle({
      success: true,
      output: { draftId, heldAsDraft: true, assistantMessageId: captured.messageId },
    })
  try {
    // The person may have changed the conversation while the turn ran: what
    // counts is what they want when the answer would go out.
    // Not knowing it is no reason to lose the answer, nor to send it.
    const latest = await readPolicy().catch(() => undefined)
    if (latest?.suppression.muted && latest.permission !== "none") {
      await replyStream?.cancel()
      return settle(await suppressed("muted"))
    }
    if (policy.permission === "hold" || latest?.permission !== "send") {
      await replyStream?.cancel()
      const draft = await holdReplyAsDraft({
        adapter: getBus().getAdapter(adapterId),
        conversationKey,
        sessionId: session.id,
        personalContext,
        request: {
          ...request,
          segments: parts.flatMap((part) => part.segments),
        },
      })
      if (!draft) return settle({ success: false, error: "The draft was withheld for privacy" })
      await appendAudit({
        adapterId,
        kind: "draft.prepared",
        at: Date.now(),
        conversationKey,
        fields: {
          draftId: draft.id,
          scheduledTaskId: sourceTaskId,
          assistantMessageId: captured.messageId,
        },
      }).catch(() => undefined)
      return heldForReview(draft.id)
    }

    const auth = input.authorization ?? {
      kind: "unattended" as const,
      ownerRef: `digest:${sourceTaskId ?? conversationKey}`,
      sessionId: session.id,
    }
    const [delivered] = await enqueueAnswer(
      parts.map((part) => ({
        adapterId,
        conversationKey,
        request: {
          ...request,
          segments: part.segments,
          metadata: {
            ...request.metadata,
            idempotencyKey: part.idempotencyKey,
            // Only the text finishes the preview.
            ...(replyStream && !part.isDeliverable ? { streamKey: replyStream.streamKey } : {}),
          },
        },
        ...(previewGate.begun() && !part.isDeliverable ? { finishesPreview: true as const } : {}),
        source: "ai-run" as const,
        aiReply: {
          adapterId,
          conversationKey,
          sessionId: session.id,
          ...(effectiveCharacterId ? { characterId: effectiveCharacterId } : {}),
        },
        authorization: auth,
        personalContext,
      })),
      {
        ...(input.signal ? { signal: input.signal } : {}),
        executionContext: personalContext,
      }
    )
    if (delivered.kind === "drafted") {
      await replyStream?.cancel()
      return heldForReview(delivered.draft.id)
    }
    replyStream?.handoff()
    const job = delivered.job

    await appendAudit({
      adapterId,
      kind: "outbound.ai_run_enqueued",
      at: Date.now(),
      conversationKey,
      idempotencyKey,
      message: captured.messageId,
      fields: {
        scheduledTaskId: sourceTaskId,
        a2uiSurfaceCount: captured.a2uiSurfaceOrder?.length ?? 0,
      },
    }).catch(() => undefined)

    return settle({
      success: true,
      output: {
        jobId: job.id,
        a2uiSurfaceCount: captured.a2uiSurfaceOrder?.length ?? 0,
        assistantMessageId: captured.messageId,
      },
    })
  } catch (err) {
    await replyStream?.cancel()
    const msg = err instanceof Error ? err.message : String(err)
    return settle({ success: false, error: msg })
  }
}

/**
 * Thin task-executor adapter: unpacks the scheduler payload and calls
 * the shared `runConnectorDigestTurn`. Keeps the scheduler/executor
 * contract decoupled from the core AI-loop logic so the connector
 * callback channel can call the same core without going through the
 * scheduler.
 */
async function handleScheduledDigest(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<RunDigestResult> {
  if (signal?.aborted) {
    return { success: false, error: "Scheduled digest aborted" }
  }
  const payload = execution.input ?? task.payload
  if (!isScheduledDigestPayload(payload)) {
    return { success: false, error: "Invalid connection:scheduled:digest payload" }
  }
  // `scheduledFor` is the slot the scheduler intended; on a catch-up/backfill run
  // it is in the past, and the reply says so. Absent it there is nothing honest
  // to claim, so the note is skipped even for a late trigger source.
  const lateForSlot =
    isLateDelivery(execution.triggerSource) && execution.scheduledFor
      ? execution.scheduledFor
      : undefined
  return runConnectorDigestTurn({
    adapterId: payload.adapterId,
    conversationKey: payload.conversationKey,
    ...(payload.sessionId
      ? { origin: { sessionId: payload.sessionId, projectId: payload.projectId } }
      : {}),
    characterId: payload.characterId,
    prompt: payload.prompt,
    sourceTaskId: task.id,
    lateForSlot,
    authorization: {
      kind: "unattended",
      ownerRef: `task:${task.id}`,
      origin: taskPlanOrigin(task),
    },
    // Nobody is watching: a tool request parks for a person instead of going
    // unanswered, and the turn runs under the unattended permission profile.
    approver: {
      kind: "parked",
      label: `Scheduled digest: ${task.name}`,
      outboundOrigin: async () => taskPlanOrigin(task),
      signal,
    },
    capabilityGrants: [
      {
        schemaVersion: AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
        source: { kind: "scheduler", id: task.id },
        permissionProfile: {},
      },
    ],
    signal,
  })
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Register the two connector scheduler-event handlers.
 * Safe to call multiple times (registerTaskExecutor overwrites).
 */
export function installScheduledOutboundHandlers(): void {
  registerTaskExecutor("connection:outbound:send", handleOutboundSend)
  registerTaskExecutor("connection:scheduled:digest", handleScheduledDigest)
}
