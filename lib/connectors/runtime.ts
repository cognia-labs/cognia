/**
 * Bus runtime — bridges routed ConnectorBus events into the chat-send and
 * assistant-reply capture pipeline.
 *
 * Wires the ConnectorBus route-handler callback into the chat-send pipeline.
 * Each routed inbound event:
 *   1. Finds or creates the ChatSession for the conversation.
 *   2. Inserts the inbound StoredMessage.
 *   3. Branches on RouteDecision:
 *      - "ai-run"        → resolveSendOptions(inbox context) → suppression
 *                          gate → runAndCapture(...) → enqueueOutbound with
 *                          the captured assistant text.
 *      - "manual-store"  → nothing further (session + message already written).
 *      - "draft-prepare" → resolveSendOptions(inbox context) → runAndCapture
 *                          (PII-gated, tool perms denied) → create a
 *                          ConnectorDraft with the generated reply segments.
 *      - "store-only"    → nothing further.
 *      - "drop"          → skip StoredMessage insert; audit policy_blocked.
 *
 * NOTE: the bus already writes "inbound.policy_blocked" / "inbound.received"
 * audit entries before calling the routeHandler. The handler adds extra audit
 * entries where a distinct action was taken (ai-run enqueue, draft creation,
 * deferred suppression).
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import {
  preparePersonalHistory,
  preparePersonalDerivedHistory,
} from "@/lib/execution/personal-visibility"
import { isViewingConversation } from "@/stores/inbox/active-conversation-store"
import { isNotifiableInboundEvent } from "@/lib/connectors/inbound-notifiability"
import { isMediaSegment, resolveMediaModelPolicy } from "./media-model-gate"
import { findArchivedWorkspace, WORKSPACE_ARCHIVED_CODE } from "@/lib/workspace/archived-workspace"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { buildConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import { getAdapterInstance } from "@/lib/db/adapter-instances"
import type {
  A2UISegmentContent,
  MessageSegment,
} from "@cognia/plugin-contract/types/connectors/segment"
import { projectInboundToA2UI } from "@/lib/connectors/adapters/_shared/inbound-a2ui-dispatch"
import {
  inboundEventToStoredParts,
  inboundImageMarker,
  inboundPartsForReplay,
  inboundEventFromStoredMessage,
  isReadBackMessage,
  mergeInboundMessagesForStream,
  stripInboundDisplayMarkers,
} from "@/lib/db/inbound-stored-parts"
import {
  findConnectorInboundMutation,
  listConnectorInboundMutationJobs,
} from "@/lib/db/connector-inbound-jobs"
import {
  inboundEditBase,
  inboundEditRevision,
  isAuthorizedInboundEdit,
  isNewerInboundEdit,
  withInboundEdit,
  type InboundEditRevision,
} from "@/lib/connectors/inbound-revision"
import { inboundReplyLookupIds, resolveInboundReplyTo } from "@/lib/connectors/inbound-reply-to"
import type { RouteDecision } from "./mode-router"
import type { LiveSteerHandler } from "./bus"
import { resolveInboxSuppression, type ResolvedBinding } from "./policy-resolve"
import { isInQuietRange } from "@/lib/notifications/policy/quiet-hours"
import { matchDispatchRule } from "./dispatch-rules"
import type { AgentCompositionSelectionV1 } from "@cognia/agent-config-types/agent-composition"
import { resolveImEffectiveConfig } from "./effective-config"
import { deriveExternalSessionPermission } from "@/lib/ai/agent/external/policy/permission-cascade"
import type {
  SendContent,
  StoredMessage,
  AppSettings,
  ChatSession,
  Character,
  EngineSession,
  Team,
} from "@cognia/agent-config-types"
import { imRoomMemberSessionId } from "@/lib/ai/agent/team/session-id"
import { selectPrimaryResponder } from "@/lib/ai/agent/team/primary-router"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { buildRoomInstructionsSection, resolveRoomSettings } from "@/lib/chat/room/settings"
import { roomKindOf } from "@/lib/chat/room/kind"
import {
  ImRoomTurn,
  primaryRoutingOf,
  visibleRoomReplyText,
  type ImRoomStep,
} from "./room/im-room-turn"
import {
  buildImRoomMemberSection,
  deliveredImRoomStep,
  signImRoomReply,
  storedReplyText,
  type ImRoomReplyMetadata,
} from "./room/im-room-member"
import { memberVoiceAdapterId, voiceNeedsSignature } from "./room/persona-voices"
import type { AgentExecutionSendSpec } from "@cognia/agent-config-types/agent-execution"
import type { AuditKind } from "@cognia/plugin-contract/types/connectors/audit"
import type { InboxSendPolicy } from "@/lib/claude/build-options"
import { CONNECTION_OFF_ERROR } from "@/lib/db/outbound-jobs"
import { getDb } from "@/lib/db/schema"
import { assertLocalMutationAllowed } from "@/lib/collab/shared-session-access"
import { publishSyncInvalidate } from "@/lib/sync/host-invalidate"
import { publishInboundMessageAdded } from "@/lib/connectors/inbox-relay/host-events"
import {
  enqueueGoverned as enqueueOutbound,
  enqueueGovernedMany,
} from "@/lib/connectors/delivery-gateway"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"
import {
  holdReplyAsDraft,
  readConversationReplyPolicy,
  replyPermission,
  watchReplyStop,
  CONVERSATION_TAKEN_OVER,
  type ReplyPermission,
} from "./held-reply"
import { wasOffSince } from "./off-period"
import type { ConversationOverrideRow, AdapterInstanceRow } from "@/lib/db/connector-types"
import { resolveCharacterById } from "@/lib/db/characters"
import { sessionAttentionOf } from "@/lib/db/session-state"
import { getSettings } from "@/lib/db/settings"
import type { resolveSendOptions } from "@/lib/claude/build-options"
import { endSpan } from "@cognia/agent-trace/emitter"
import { tryBuildRetrievalVectorDeps } from "@/lib/retrieval/runtime"
import { discloseTwinOutboundSegments } from "@/lib/twin/outbound-disclosure"
import { inferBuiltInSkillIntents } from "@/lib/skills/intent-resolver"
import { generateEmbedding } from "@cognia/provider-embedding/embedding"
import { readResolvedPrincipal } from "@/lib/execution/resolved-principal"
import {
  bindToolCallRun,
  connectorRequester,
  recordedRunMetadata,
} from "@/lib/execution/acting-authority"
import { tryBuildMemoryDeps } from "@/lib/memory/runtime/build-deps"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import { assistantReplyToSegments } from "@/lib/connectors/a2ui-bridge/a2ui-to-segments"
import { persistInboundFileOriginals } from "@/lib/connectors/inbound-file-inputs"
import {
  buildOutboundDeliverableGroups,
  deliverableToFileSegment,
} from "@/lib/connectors/outbound-deliverables"
import { connectorVendor } from "@/lib/connectors/vendor-contribution"
import { connectorTurnLane } from "./credential-lane"
import { buildSteerPayload, steerBlocksOf } from "@/lib/chat/steer"
import { withRoomRecord } from "@/lib/chat/team-transcript"
import { deliveryTargetFromEvent } from "@cognia/plugin-contract/types/connectors/event"
import { automatedTurnMetadata } from "@cognia/agent-config-types/automated-turn"
import { AUTOMATED_ROOM_TURN_LOST_RECEIVER, automatedRoomTurnOf } from "./room/automated-room-turn"
import {
  listImRoomHandoffSquads,
  openImRoomHandoffStep,
  type ImRoomHandoffCall,
  type ImRoomHandoffStep,
} from "@/lib/squads/room-handoff/im-room"
import { refreshRoomRoster } from "./room-roster"
import {
  createFrameSender,
  createPreviewGate,
  createReplyStream,
  discloseReplyStreamText,
  discloseReplyStreamSegments,
} from "./reply-stream"
import { connectorInjectionProtection, inspectConnectorText } from "./content-safety"
import { hasNoLeakingPii, redactText } from "@cognia/redact"
import { trackInboxEvent } from "@/lib/telemetry/inbox-events"
import { appendAudit } from "./audit"
import type { getBus } from "./bus"
import {
  createPlatformSession,
  findActiveSessionForConversation,
  listSessionsByConversationKey,
  refreshPlatformSessionBinding,
} from "./session-bindings"
import { stampSlaDeadline } from "./sla"
import type { startWorkflowFromIM } from "@/lib/workflow/runtime/start-from-im"
import { buildImPermissionCeiling } from "@/lib/connectors/im-permission-ceiling"
import type { AgentPermissionCeiling } from "@cognia/plugin-contract/types/agent/permission-ceiling"
import { evaluateImRate } from "@/lib/connectors/im-rate/registry"
import { getRunningAdapter } from "./lifecycle"
import { CONNECTOR_TURN_TIMEOUT_MS, makeImPermissionResponder } from "./hitl/tool-approval"
import { registerImElicitationContext } from "./hitl/im-elicitation-context"
import { attributeConnectorDecision } from "./hitl/permission-attribution"
import { holdWorkflowDispatchForApproval } from "./hitl/workflow-run-approval"
import {
  createExecutionRun,
  appendRunObservation,
  putExecutionRunBinding,
  runEventJournal,
  semanticRunEvent,
} from "@/lib/db/execution-runs"
import { AgentRunEventProducer } from "@/lib/execution/sources/agent-turn"
import { sanitizeActivityLabel } from "@/lib/execution/run-activity"
import { registerAgentRunController } from "@/lib/execution/control-handlers"
import { registerConversationRunController, type ConnectorLiveSteerCoordinator } from "./live-steer"
import { sessionExecutionRootPath } from "@/lib/workspace/session-root"
import { resolveSessionWorkspace, sessionWorkspaceId } from "@/lib/workspace/session-workspace"
import { isHeadlessHost } from "@/lib/platform/detect"
import {
  invalidatePersistSnapshot,
  rowToUIMessage,
  stampSessionLastMessage,
} from "@/lib/db/messages"
import { useChatStore } from "@/stores/chat"
import { getAllProjects } from "@/lib/db/projects"
import { waitForExecutionRunPresentationFreeze } from "./run-presentation/runner"
import { markConnectorInboundJobRecoveryRequired } from "@/lib/db/connector-inbound-jobs"
import { withTranscriptRuntimeLock } from "@/lib/chat/transcript/revision-events"
import { getSession, recordSidecarConversation } from "@/lib/db/sessions"
import {
  isSidecarEngine,
  sidecarEngineOfOptions,
  sidecarNativeId,
  withoutNativeConversation,
} from "@/lib/chat/engine-session"
import {
  buildAgentRunRecoveryAnchor,
  parseAgentRunRecoveryAnchor,
  validateRecoveryContinuation,
  type AgentRunRecoveryAnchorV1,
} from "@/lib/ai/agent/recovery/reconcile-crashed-runs"
import { appendCanonicalEnvelopes } from "@/lib/ai/agent/recovery/canonical-log"
import {
  canonicalEventFromCaptureEvent,
  createEnvelopeSequencer,
} from "@/lib/ai/agent/execution/event-envelope"
import {
  effectiveCapabilitiesForRow,
  hasEffectiveCapability,
} from "@/lib/connectors/effective-capabilities"
import { markSessionDirty } from "@/lib/chat/search/indexer"
import {
  resolveMessageSpeaker,
  speakerFromPlatformIdentity,
  speakerPromptHeader,
  speakerTranscriptName,
} from "@/lib/chat/speaker"

/**
 * Read watchdog for connector turns. Until this was wired, connector captures
 * passed only {@link CONNECTOR_TURN_TIMEOUT_MS}, so `idleTimeoutMs` defaulted to
 * 0, `armIdle()` no-opped, and a provider stream that simply went quiet burned
 * the full 15 minutes before failing — with the user waiting in the IM thread.
 *
 * Safe to set well below the wall clock because the watchdog stands down for
 * every legitimate silence: `pauseIdle()` on a pending permission (approval
 * registry TTL is 10 min) and for the duration of any in-flight tool. What's
 * left is a genuinely stalled stream.
 *
 * NOT a cure for every hang: the watchdog only arms on the FIRST event of a turn
 * (so a slow cold start stays bounded by the wall clock), and it deliberately
 * doesn't re-arm while a tool is in flight — a tool that never returns still
 * runs to {@link CONNECTOR_TURN_TIMEOUT_MS}.
 */
const CONNECTOR_TURN_IDLE_TIMEOUT_MS = 2 * 60 * 1000

/**
 * A room member's turn starts fresh: the conversation's native session (and
 * any fork it was started from) belongs to whoever answered before. Only the
 * member's own interrupted step, named by its recovery anchor, resumes.
 */
function memberEngineSession(
  conversation: EngineSession | undefined,
  anchor: Pick<AgentRunRecoveryAnchorV1, "sdkSessionId" | "runtimeAdapter"> | undefined
): EngineSession | undefined {
  const fresh = withoutNativeConversation(conversation)
  const engine = anchor?.runtimeAdapter
  if (!anchor?.sdkSessionId || !isSidecarEngine(engine)) return fresh
  return { ...(fresh ?? {}), engine, nativeId: anchor.sdkSessionId }
}

function candidateDeploymentIds(
  sendOptions: Awaited<ReturnType<typeof resolveSendOptions>>,
  execution: AgentExecutionSendSpec | undefined = sendOptions.execution
): string[] {
  const routed = sendOptions.routingPlan?.orderedCandidates.map(
    (candidate) => candidate.deploymentId
  )
  if (routed && routed.length > 0) return routed
  const directRef =
    execution?.route.kind === "direct" ? execution.route.credentialProfileRef : undefined
  return [directRef ?? sendOptions.provider ?? "inherit"]
}

export async function resolveRecoveryExecutionSpec(
  sendOptions: Awaited<ReturnType<typeof resolveSendOptions>>,
  sessionId: string,
  identity: { runId: string; attemptId?: string },
  recoveringSafely: boolean,
  requiredRouteKind?: "gateway" | "direct"
): Promise<AgentExecutionSendSpec> {
  // build-options resolves the complete policy, composition and ticket for
  // each attempt. Only a previous attempt's wire spec needs a fresh mint.
  const execution = sendOptions.execution
  if (
    execution &&
    (!recoveringSafely ||
      (execution.identity.runId === identity.runId &&
        execution.identity.attemptId === identity.attemptId))
  ) {
    if (recoveringSafely && requiredRouteKind === "gateway" && execution.route.kind !== "gateway")
      throw new Error("recovery_gateway_ticket_remint_failed")
    return execution
  }
  const [
    { resolveAgentExecutionSpecForConfig },
    { sendSpecFromResolved },
    { resolveAgentExecutionEnvironment },
  ] = await Promise.all([
    import("@/lib/ai/agent/execution/agent-execution-service"),
    import("@/lib/ai/agent/execution/resolve-agent-execution-spec"),
    import("@/lib/ai/agent/execution/host-environment"),
  ])
  const resolution = await resolveAgentExecutionSpecForConfig(
    {
      sessionId,
      provider: sendOptions.provider,
      model: sendOptions.model,
      toolsEnabled: true,
    },
    resolveAgentExecutionEnvironment(),
    {
      surface: "connector",
      policy: {
        executionKind: "agent",
        ...(isSidecarEngine(execution?.runtimeAdapter)
          ? { runtimePolicy: execution.runtimeAdapter }
          : {}),
      },
      identity,
    }
  )
  if (recoveringSafely && requiredRouteKind === "gateway") {
    if (resolution.spec.route.kind !== "gateway") {
      throw new Error("recovery_gateway_ticket_remint_failed")
    }
    const { mintSessionRouteTicket } = await import("@/lib/gateway/mint-session-ticket")
    const minted = await mintSessionRouteTicket({
      sessionId,
      executionFingerprint: resolution.spec.executionFingerprint,
      providerId: sendOptions.provider,
      model: sendOptions.model ?? resolution.spec.modelBindings.primary,
      routePolicy: resolution.spec.route.routePolicy,
    })
    if (minted) {
      sendOptions.env = {
        ...sendOptions.env,
        ANTHROPIC_BASE_URL: minted.endpoint,
        ANTHROPIC_API_KEY: minted.secret,
      }
      return sendSpecFromResolved(resolution.spec, {
        endpoint: minted.endpoint,
        ticketId: minted.ticketId,
      })
    }
    throw new Error("recovery_gateway_ticket_remint_failed")
  }
  return sendSpecFromResolved(resolution.spec)
}

/**
 * Canned user-facing texts for proactive IM failure notifications
 * (`notifyConversationOverIM`).
 *
 * PATTERN NOTE — IM-outbound strings cannot use next-intl (`useTranslations`
 * is React-only; this runtime is not a component tree), and the repo has no
 * locale-keyed catalog for notification texts today. The existing precedent
 * for `notifyConversationOverIM` call sites is inline bilingual "zh / en"
 * strings (see the scheduler notify in
 * `lib/scheduler/notification-integration.ts`); the live-activity
 * card's locale-resolved bag (`lib/connectors/activity/i18n.ts`) instead needs
 * `AppSettings` at the call site, which the dispatch-failure paths below do
 * not have. Follow the bilingual precedent, but keep every canned notice in
 * this one named table so a future locale-bag refactor has a single seam.
 */
const IM_FAILURE_NOTICE = {
  /** Single-character ai-run capture failed (sidecar error). */
  replyFailed: {
    title: "回复失败 / Reply failed",
    body: "助手处理这条消息时出错。/ The assistant hit an error processing this message.",
  },
  /** Bound team / workflow could not be dispatched for this turn. */
  dispatchFailed: {
    title: "任务分发失败 / Dispatch failed",
    body: "绑定的团队或工作流无法启动，本条消息未被处理。/ The bound team or workflow could not start; this message was not processed.",
  },
} as const

/**
 * How a turn that stopped at a hard ceiling is reported, keyed by the SDK
 * `result` subtype `runAndCapture` surfaces as `resultSubtype`.
 *
 * Such a turn still returns whatever text it produced, so it used to flow down
 * the success path: the run finished `completed`, the live card said done, and
 * the IM user read a cut-off answer as the whole one. Any other `error_*`
 * subtype is the SDK reporting a run that ended before finishing, so it gets
 * the generic entry. Bilingual for the same reason as {@link IM_FAILURE_NOTICE}.
 */
const INCOMPLETE_RUN_STOP = {
  error_max_turns: {
    reason: "max_turns",
    summary: "Stopped at the turn limit",
    note: "（已达到轮数上限，回复可能不完整。/ Stopped at the turn limit; this reply may be incomplete.）",
  },
  error_max_budget_usd: {
    reason: "max_budget",
    summary: "Stopped at the budget limit",
    note: "（已达到预算上限，回复可能不完整。/ Stopped at the budget limit; this reply may be incomplete.）",
  },
  other: {
    reason: "incomplete",
    summary: "Stopped before finishing",
    note: "（运行未正常结束，回复可能不完整。/ The run stopped before finishing; this reply may be incomplete.）",
  },
} as const

/** The stop report for a captured turn, or `null` when it finished normally. */
export function incompleteRunStop(
  resultSubtype: string | undefined
): (typeof INCOMPLETE_RUN_STOP)[keyof typeof INCOMPLETE_RUN_STOP] | null {
  if (!resultSubtype?.startsWith("error")) return null
  if (resultSubtype === "error_max_turns" || resultSubtype === "error_max_budget_usd") {
    return INCOMPLETE_RUN_STOP[resultSubtype]
  }
  return INCOMPLETE_RUN_STOP.other
}

/**
 * Fire-and-forget an IM failure notice (control-plane notifications): lands in
 * the Notification Center always, and pushes to IM when the conversation opted
 * in. Coalesced via `notifyConversationOverIM`'s `dedupeKey`. The dynamic
 * import keeps the notifications runtime out of the connector bundle;
 * best-effort so it can never mask the original failure.
 */
function notifyImFailure(
  conversationKey: string,
  notice: { title: string; body: string },
  dedupeKey: string,
  options: { centerOnly?: boolean } = {}
): void {
  void import("@/lib/notifications/conversation-notify")
    .then(({ notifyConversationOverIM }) =>
      notifyConversationOverIM(
        {
          conversationKey,
          level: "error",
          title: notice.title,
          body: notice.body,
          dedupeKey,
          ...(options.centerOnly ? { centerOnly: true } : {}),
        },
        { personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice") }
      )
    )
    .catch(() => undefined)
}

/**
 * Answer the user's own message with a failure notice, in the conversation it
 * came from.
 *
 * {@link notifyImFailure} is the proactive channel: it reaches IM only when
 * the conversation opted into `proactivePush`, and that opt-in is right for
 * notices nobody asked for. A failure to handle a message the user just sent
 * is not one of those: it is the reply to that message. Routing it through the
 * opt-in left the user with silence whenever nothing else spoke for the run
 * (a team or workflow that never started, or a direct run with the live card
 * turned off). So the notice is enqueued as an ordinary reply, and the center
 * gets its record without a second IM push.
 *
 * The idempotency key names the inbound message within its conversation, so a
 * recovery replay of the same message cannot answer it twice. The conversation
 * is part of it because platform message ids are only unique per chat
 * (Telegram's `message_id` restarts in every chat), and the delivery ledger
 * would otherwise treat a second chat's notice as already sent. Should the
 * enqueue itself fail, the proactive channel is still tried.
 */
async function replyImFailure(
  event: NormalizedInboundEvent,
  notice: { title: string; body: string },
  dedupeKey: string,
  runId?: string
): Promise<void> {
  try {
    const failureCardBuilder = connectorVendor(event.platform)?.reply?.failureCard
    const cardSegment = failureCardBuilder
      ? await failureCardBuilder({
          adapterId: event.adapterId,
          conversationKey: event.conversationKey,
          initiator: event.sender.remoteUserId,
          privateChat: event.channel.kind === "private",
          title: notice.title,
          body: notice.body,
          ...(event.channel.kind !== "private" && event.plainText?.trim()
            ? { quote: event.plainText }
            : {}),
          ...(runId ? { runId } : {}),
        }).catch(() => undefined)
      : undefined
    await enqueueOutbound({
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      request: {
        conversationRef: event.conversationRef,
        deliveryTarget: deliveryTargetFromEvent(event),
        segments: [cardSegment ?? { type: "text", text: `${notice.title}\n${notice.body}` }],
        metadata: {
          idempotencyKey: `im-failure:${event.adapterId}:${event.conversationKey}:${event.messageId}`,
        },
      },
      source: "ai-run",
      authorization: { kind: "origin-reply", inboundConversationKey: event.conversationKey },
      personalContext: explicitHostPersonalSinkContext("fixed-notice"),
    })
  } catch {
    notifyImFailure(event.conversationKey, notice, dedupeKey)
    return
  }
  notifyImFailure(event.conversationKey, notice, dedupeKey, { centerOnly: true })
}

/** Resolved outbound target for one ai-run reply — see `resolveRespondViaTarget`. */
export interface RespondViaTarget {
  adapterId: string
  conversationKey: string
  conversationRef: NormalizedInboundEvent["conversationRef"]
  deliveryTarget: import("@cognia/plugin-contract/types/connectors/event").ConversationDeliveryTarget
}

/**
 * Resolve the outbound target for an ai-run reply when a dispatch rule set
 * `action.respondViaAdapterId` (multi-bot cross-account send).
 *
 * Fallback-first: any invalid target (unset, self, missing row, disabled,
 * muted, cross-platform, malformed conversation key) returns the receiving
 * bot unchanged, so a stale rule can never drop the reply. Every respond-via
 * decision — applied or not — writes a `dispatch.respond_via` audit row on
 * the RECEIVING adapter so the operator can trace which bot actually spoke.
 */
export async function resolveRespondViaTarget(
  respondViaAdapterId: string | undefined,
  event: NormalizedInboundEvent,
  adapterRow: Pick<AdapterInstanceRow, "type">
): Promise<RespondViaTarget> {
  const fallback: RespondViaTarget = {
    adapterId: event.adapterId,
    conversationKey: event.conversationKey,
    conversationRef: event.conversationRef,
    deliveryTarget: deliveryTargetFromEvent(event),
  }
  if (!respondViaAdapterId || respondViaAdapterId === event.adapterId) return fallback

  const auditDecision = async (
    applied: boolean,
    extra?: Record<string, unknown>
  ): Promise<void> => {
    await appendAudit({
      adapterId: event.adapterId,
      kind: "dispatch.respond_via",
      at: Date.now(),
      conversationKey: event.conversationKey,
      fields: { targetAdapterId: respondViaAdapterId, applied, ...extra },
    }).catch(() => undefined)
  }

  let targetRow: AdapterInstanceRow | undefined
  try {
    targetRow = await getAdapterInstance(respondViaAdapterId)
  } catch {
    targetRow = undefined
  }
  if (!targetRow) {
    await auditDecision(false, { reason: "not_found" })
    return fallback
  }
  if (!targetRow.enabled) {
    await auditDecision(false, { reason: "disabled" })
    return fallback
  }
  if (targetRow.muted === true) {
    await auditDecision(false, { reason: "muted" })
    return fallback
  }
  if (targetRow.type !== adapterRow.type) {
    await auditDecision(false, { reason: "cross_platform" })
    return fallback
  }

  const sourceAddress = deliveryTargetFromEvent(event).address

  await auditDecision(true)
  return {
    adapterId: targetRow.id,
    conversationKey: buildConversationKey(
      sourceAddress.platform,
      targetRow.id,
      sourceAddress.containerId,
      sourceAddress.topicId
    ),
    conversationRef: { ...event.conversationRef, adapterId: targetRow.id },
    deliveryTarget: {
      address: {
        ...(event.conversationAddress ?? deliveryTargetFromEvent(event).address),
        adapterId: targetRow.id,
        conversationKey: buildConversationKey(
          sourceAddress.platform,
          targetRow.id,
          sourceAddress.containerId,
          sourceAddress.topicId
        ),
      },
      conversationRef: { ...event.conversationRef, adapterId: targetRow.id },
      sourceMessageId: event.canReplyToMessage === false ? undefined : event.messageId,
      refreshedAt: event.timestamp,
    },
  }
}

/**
 * PII red-line gate for the inbound text a team / workflow dispatch forwards to
 * the model.
 *
 * The single-character ai-run path runs through `safeSendPrompt` (which calls
 * `hasNoLeakingPii` on the prompt before the model call). But the team and
 * workflow branches dispatch `event.plainText` straight into their own runtimes
 * (`startTeamRunFromIM` seeds it as the team objective, `startWorkflowFromIM`
 * as `$trigger.payload.message`) and never reach that gate — a confirmed
 * bypass. Mirror the same fail-closed check here so an IM-triggered team /
 * workflow run cannot leak locally-derived PII to the model. `event.plainText`
 * already folds in any OCR text lifted from inbound images, so gating it covers
 * that sink too. Returns true when safe to dispatch.
 */
function isInboundTextPiiSafe(event: NormalizedInboundEvent): boolean {
  return hasNoLeakingPii(event.plainText)
}

/**
 * Capture-aware Claude turn driver. Production wires it to
 * `runAndCaptureAssistantReply` from `@/lib/ai/agent/execution/run-and-capture`. Tests
 * pass a mock returning a deterministic `{ text, messageId }`.
 *
 * The capture wrapper is responsible for: subscribing to the sidecar event
 * channel, calling `sendPrompt` under the hood, accumulating the assistant
 * reply, and resolving once the session ends. The runtime treats the
 * resulting text as the body to enqueue for outbound delivery.
 */
export type RunAndCaptureFn = (
  sessionId: string,
  prompt: SendContent,
  options?: import("@cognia/agent-config-types").SendOptions,
  /**
   * Optional capture controls. The runtime passes `onPartial` here when the
   * target adapter implements `streamReply`, so the assistant's incremental
   * output can drive platform-side streaming (WeCom AI bot stream frames)
   * while the authoritative final message still flows through the durable
   * outbound queue. Production wires this to `runAndCaptureAssistantReply`,
   * whose 4th `RunAndCaptureOptions` arg is a structural superset.
   *
   * `adapterId` / `conversationKey` are optional connector-context passthrough
   * so a wrapping injection (production routes this through `safeSendPrompt`)
   * can attribute the PII gate + usage telemetry to the right conversation.
   * They are ignored by the raw capture wrapper.
   */
  cap?: import("@/lib/ai/agent/execution/capture-types").RunAndCaptureOptions & {
    adapterId?: string
    conversationKey?: string
    inboundFileInputs?: readonly import("@/types/execution/file-handoff").FileHandoffItem[]
    executionRunId?: string
  }
) => Promise<{
  text: string
  messageId: string
  resultSubtype?: import("@/lib/ai/agent/execution/capture-types").RunAndCaptureResult["resultSubtype"]
  /**
   * A2UI surfaces emitted during this turn via the `builtin:a2ui-bridge`
   * MCP tools. Empty for plain-text turns. The runtime projects them into
   * `MessageSegment.a2ui` segments via
   * `lib/connectors/a2ui-bridge/a2ui-to-segments.ts`.
   *
   * Optional in the type so older capture wrappers (and the mock used by
   * test stubs that don't care about A2UI) keep compiling — the runtime
   * defaults to an empty record when missing.
   */
  a2uiSurfaces?: Record<string, A2UISegmentContent>
  /**
   * Surface ids in emission order. Optional for the same back-compat
   * reasons as `a2uiSurfaces`.
   */
  a2uiSurfaceOrder?: string[]
  /**
   * Token/cost usage for this turn, when the capture wrapper extracted it
   * from the SDK result message. Optional so test stubs and older wrappers
   * that don't surface usage keep compiling; the runtime only reads it to
   * close the connector turn's root trace span with LLM accounting.
   */
  usage?: import("@/lib/chat/sdk-message-adapter").UsageInfo
  sdkSessionId?: string
  deliverables?: import("@/types/execution/file-handoff").FileHandoffItem[]
}>

export interface RuntimeOptions {
  /**
   * Inject the chat-send entry point. Production wires it to
   * `(sessionId, content, options) => runAndCaptureAssistantReply(...)`
   * from `@/lib/ai/agent/execution/run-and-capture`. Tests pass a mock that resolves
   * to a deterministic `{ text, messageId }`.
   */
  runAndCapture: RunAndCaptureFn
  /** Optional phase-aware injection bridge; absent runtimes replay at the next safe boundary. */
  tryLiveSteer?: LiveSteerHandler
  /** Active-run registry used by the production Anthropic sidecar bridge. */
  liveSteerCoordinator?: ConnectorLiveSteerCoordinator
  /**
   * Close a sidecar session once an IM room member's step is over (ADR-0177
   * batch 4). Defaults to the IPC `closeSession`; tests inject a stub.
   */
  closeSession?: (sessionId: string) => Promise<void>
}

/** One member step of an IM room's turn, as the reply path runs it. */
interface ImRoomMemberRun {
  step: ImRoomStep
  roomSessionId: string
  sourceMessageId: string
  /** The sub-session the step runs under (`imRoomMemberSessionId`). */
  sessionId: string
  /** The step's system-prompt section (`buildImRoomMemberSection`). */
  section: string
  /** The room record that opens the step's prompt (`buildImRoomMemberSection`, F18). */
  record: string
  permissionCeiling: AgentPermissionCeiling
  /** The step's hand-off calls (`room_handoff_to_squad`), open while it runs. */
  handoff: ImRoomHandoffStep
}

/** How one reply through the reply path ended. */
type DirectReplyOutcome =
  | { kind: "delivered"; text: string; messageId: string; executionRunId: string }
  /** It stopped before delivering; it already audited and told the conversation. */
  | { kind: "halted" }

async function closeSidecarSession(sessionId: string): Promise<void> {
  const { closeSession } = await import("@/lib/ai/agent/execution/sidecar-client")
  await closeSession(sessionId)
}

/** Whether a recovery anchor was minted by the run `baseRunId` names (or one of its attempts). */
function recoveryAnchorNamesRun(
  anchor: NonNullable<ReturnType<typeof parseAgentRunRecoveryAnchor>>,
  baseRunId: string
): boolean {
  const named = (id: string | undefined) =>
    id !== undefined && (id === baseRunId || id.startsWith(`${baseRunId}:attempt:`))
  return named(anchor.executionIdentityRunId) || named(anchor.executionJournalRunId)
}

// Session ↔ conversation binding lookups live in `session-bindings.ts` so the
// command dispatcher can reuse them without importing this heavy install path.
// Re-exported here so existing importers (`scheduled-outbound.ts`,
// `use-history-hydration.ts`) keep their `from "./runtime"` import unchanged.
export { findSessionByConversationKey, createPlatformSession } from "./session-bindings"

/**
 * What the model is told in place of media it is not allowed to see. Phrased
 * for the model, not the user: it has to understand that content exists and
 * that asking is the right move.
 */
export const WITHHELD_MEDIA_MARKER =
  "[attachment withheld: binary media is not shared with the model for this conversation]"

/**
 * Map a NormalizedInboundEvent's `segments` into the Claude SDK's
 * `SendContent` shape. Text + markdown segments collapse into text blocks;
 * other segment kinds degrade to a one-line text marker.
 *
 * This is the ONLY place inbound bytes can become model input, which is why
 * the media policy is enforced here. Under `local_extract_only` — the default,
 * and what `undefined` means — an inline image is NOT sent as a base64 block;
 * only text a local extractor produced (OCR, transcription) goes, and the model
 * is told an attachment it cannot see arrived, so it asks instead of answering
 * as though the message were empty. The bus decides the policy once
 * (`bus.ts` step 9.7) and stamps it on the event.
 *
 * Note the bytes are still on the event: the Inbox renders the image locally,
 * which was never the concern. See `media-model-gate.ts`.
 *
 * Exported so `runtime.test.ts` can exercise the mapping in isolation.
 */
export function inboundEventToSendContent(event: NormalizedInboundEvent): SendContent {
  // `undefined` is the safe value: an event that never passed the gate keeps
  // its bytes to itself.
  const allowBinary = event.mediaModelPolicy === "allow_cloud_binary"
  const blocks: Array<
    | { type: "text"; text: string }
    | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  > = []

  for (const seg of event.segments) {
    if (seg.type === "text") {
      if (seg.text.length > 0) blocks.push({ type: "text", text: seg.text })
      continue
    }
    if (seg.type === "markdown") {
      if (seg.md.length > 0) blocks.push({ type: "text", text: seg.md })
      continue
    }
    if (seg.type === "image") {
      const inline = (seg as { dataBase64?: string; mimeType?: string }).dataBase64
      const mime = (seg as { mimeType?: string }).mimeType ?? "image/png"
      const hasOcr = typeof seg.ocrText === "string" && seg.ocrText.length > 0
      const extractionError = (seg as { extractionError?: string }).extractionError
      if (allowBinary && typeof inline === "string" && inline.length > 0) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: mime, data: inline },
        })
      } else if (extractionError && !hasOcr) {
        blocks.push({
          type: "text",
          text: `[image] (attachment unavailable: ${extractionError})`,
        })
      } else if (typeof seg.url === "string" && seg.url.length > 0) {
        blocks.push({ type: "text", text: inboundImageMarker(seg) })
      } else if (!hasOcr) {
        // Neither bytes the model may see nor extracted words nor a URL: say
        // so, rather than dropping the segment and leaving the model to answer
        // a message that looks empty.
        blocks.push({ type: "text", text: WITHHELD_MEDIA_MARKER })
      }
      // ADR-0024 — when a LOCAL extractor produced text, hand it to the model
      // (alongside the image where the policy allows the picture itself, so
      // vision-capable models still see it). This is the whole reason
      // `local_extract_only` is usable: non-vision models read the words, and
      // the bytes never leave the device.
      if (hasOcr) {
        blocks.push({ type: "text", text: seg.ocrText as string })
      }
      continue
    }
    // file — surface the name plus any text the inbound-media pass extracted
    // (ADR-0009 rich-media) so the model can read the document's contents.
    if (seg.type === "file") {
      const text =
        seg.ocrText && seg.ocrText.length > 0
          ? `[file: ${seg.name}]\n${seg.ocrText}`
          : seg.extractionError
            ? `[file: ${seg.name}] (its text could not be read: ${seg.extractionError})`
            : `[file: ${seg.name}]`
      blocks.push({ type: "text", text })
      continue
    }
    // voice — hand back the LOCAL transcript when one was resolved. Without
    // one there is nothing the model may have: the audio itself is binary.
    if (seg.type === "voice") {
      const voiceError = (seg as { extractionError?: string }).extractionError
      blocks.push({
        type: "text",
        text: seg.transcript
          ? seg.transcript
          : voiceError
            ? `[voice message] (attachment unavailable: ${voiceError})`
            : `[voice message] ${WITHHELD_MEDIA_MARKER}`,
      })
      continue
    }
    // video / unknown — degrade to a text marker. We use `seg.type` so the
    // model can at least see what kind of attachment arrived, instead of
    // silently swallowing it.
    blocks.push({ type: "text", text: `[${seg.type}]` })
  }

  // Who is talking. One `ChatSession` is shared by every participant of a
  // group, so without this the model reads five people as one: the sender only
  // ever reached `metadata.platformMessage.sender`, which is storage, not
  // prompt. Private chats are left exactly as they were, since there is nobody
  // to confuse the sender with.
  //
  // This is the durable seam rather than a render-time one. `SendContent` is
  // what the sidecar keeps as session history, so the attribution survives
  // into every later turn, while the stored Dexie row keeps its clean body.
  const speakerHeader = groupSpeakerHeader(event)

  // Always include `plainText` as a final text block when the segment list
  // produced nothing, which guarantees the model never sees an empty user turn.
  if (blocks.length === 0) {
    const body = event.plainText.length > 0 ? event.plainText : "[empty]"
    return speakerHeader ? `${speakerHeader}\n${body}` : body
  }

  if (speakerHeader) blocks.unshift({ type: "text", text: speakerHeader })

  // When every block is text, hand back a plain string for the SDK's
  // back-compat code path (fewer surprises in logs).
  if (blocks.every((b) => b.type === "text")) {
    return blocks.map((b) => (b as { text: string }).text).join("\n")
  }
  return blocks
}

/**
 * The `[speaker: …]` line prepended to a group message, or `undefined` in a
 * private chat.
 *
 * The label is cleared through `redactText` + `hasNoLeakingPii` inside
 * `lib/chat/speaker.ts` before it gets here. That is not optional:
 * `safe-send-prompt.ts` runs the same gate over every block of this very
 * `SendContent` and aborts the whole turn when one fails, so an unredacted
 * display name (somebody whose IM nickname is their phone number) would
 * silently stop every auto-reply in that group.
 */
function groupSpeakerHeader(event: NormalizedInboundEvent): string | undefined {
  if (event.channel.kind === "private") return undefined
  return speakerPromptHeader(speakerFromPlatformIdentity(event.sender))
}

const GROUP_CONTEXT_MAX_MESSAGES = 8
const GROUP_CONTEXT_MAX_AGE_MS = 24 * 60 * 60 * 1_000
const GROUP_CONTEXT_LINE_CHARS = 200
const GROUP_CONTEXT_BUDGET_CHARS = 2_000
const GROUP_CONTEXT_SESSION_LIMIT = 4
const GROUP_CONTEXT_SCAN_ROWS = 60

function storedMessagePlainText(parts: StoredMessage["parts"]): string {
  return parts
    .filter(
      (part): part is { type: "text"; text: string } =>
        part.type === "text" && typeof (part as { text?: unknown }).text === "string"
    )
    .map((part) => part.text)
    .join("\n")
    .trim()
}

/**
 * Recent group chatter the model never saw.
 *
 * Ambient group traffic is stored by `insertInboundMessage` for every
 * non-`drop` decision, but only `ai-run`/`draft-prepare` turns enter the
 * sidecar's session history — so "@bot go with that" reaches the model with no
 * antecedent for "that". The selector is the per-session watermark of the
 * newest assistant reply: user messages after it are exactly the turns no
 * model call has consumed. Once this turn replies the watermark covers them,
 * which is what keeps the block from repeating on every turn.
 *
 * All bound sessions of the conversation are scanned (a `/new` or a
 * rebound session leaves the previous session's rows in place), bounded by
 * sessions × scan rows × message age × line and total budget. Every line is
 * redact-gated; a leaking line is dropped, never the turn itself.
 *
 * Exported for `runtime.test.ts`.
 */
export async function recentGroupContextBlock(input: {
  event: NormalizedInboundEvent
  excludeMessageId: string
  now?: number
  sessions?: readonly ChatSession[]
  onRowsRead?: (rows: readonly StoredMessage[]) => void
  consumer?: { sessionId?: string; executionRunId?: string }
}): Promise<string | undefined> {
  const { event } = input
  if (event.channel.kind === "private") return undefined
  const now = input.now ?? Date.now()
  const cutoff = now - GROUP_CONTEXT_MAX_AGE_MS
  const sessions =
    input.sessions ??
    (await listSessionsByConversationKey(event.conversationKey).catch(() => [] as ChatSession[]))

  const candidates: Array<{ createdAt: number; speaker: string; text: string }> = []
  for (const bound of sessions.slice(0, GROUP_CONTEXT_SESSION_LIMIT)) {
    const rows = await getDb()
      .messages.where("[sessionId+createdAt]")
      .between([bound.id, 0], [bound.id, Number.MAX_SAFE_INTEGER])
      .reverse()
      .limit(GROUP_CONTEXT_SCAN_ROWS)
      .toArray()
      .catch(() => [] as StoredMessage[])
    input.onRowsRead?.(rows)
    // Newest assistant reply in this session is the watermark: rows at or
    // below it already reached the model through session history.
    const lastAssistantAt = rows.find((row) => row.role === "assistant")?.createdAt ?? 0
    const visible = await preparePersonalHistory(input.consumer?.sessionId, rows, {
      executionRunId: input.consumer?.executionRunId,
    })
    for (const row of visible.messages) {
      if (row.role !== "user") continue
      if (row.metadata?.deletedAt !== undefined) continue
      if (row.id === input.excludeMessageId) continue
      if (row.createdAt <= lastAssistantAt || row.createdAt < cutoff) continue
      const text = storedMessagePlainText(inboundPartsForReplay(row.parts))
      if (!text) continue
      const speaker = resolveMessageSpeaker(row)
      candidates.push({
        createdAt: row.createdAt,
        speaker: speaker ? speakerTranscriptName(speaker) : "",
        text,
      })
    }
  }

  candidates.sort((a, b) => a.createdAt - b.createdAt)
  const tail = candidates.slice(-GROUP_CONTEXT_MAX_MESSAGES)
  const lines: string[] = []
  let budget = GROUP_CONTEXT_BUDGET_CHARS
  const protection = await connectorInjectionProtection(input.event.adapterId)
  for (const candidate of tail) {
    if (inspectConnectorText(candidate.text, protection, "external").action !== "allow") continue
    const flat = redactText(candidate.text.replace(/\s+/g, " ").trim()).redacted
    if (!flat || !hasNoLeakingPii(flat)) continue
    const clipped = flat.slice(0, GROUP_CONTEXT_LINE_CHARS)
    if (clipped.length > budget) break
    budget -= clipped.length
    lines.push(`- ${candidate.speaker ? `${candidate.speaker}: ` : ""}${clipped}`)
  }
  if (lines.length === 0) return undefined
  return `[group-context]\n${lines.join("\n")}\n[/group-context]`
}

/**
 * Fold the replied-to message's preview plus any unseen group context into
 * the prompt. Both are metadata lines in the same bracketed style as the
 * `[speaker: …]` header: the quote is what `resolveInboundReplyTo` already
 * stored on the row (the platform's reply descriptor resolved to the stored
 * parent), and the context block is `recentGroupContextBlock`. Each is
 * independently redact-gated and dropped — not fatal — when it cannot be
 * made safe.
 */
export async function withConversationContext(
  prompt: SendContent,
  input: {
    event: NormalizedInboundEvent
    stored: StoredMessage
    contextSessions?: readonly ChatSession[]
    onContextRowsRead?: (rows: readonly StoredMessage[]) => void
    consumer?: { sessionId?: string; executionRunId?: string }
  }
): Promise<SendContent> {
  const headers: string[] = []
  const replyMeta = input.stored.metadata?.replyTo as
    { preview?: string; messageId?: string } | undefined
  let preview = replyMeta?.preview
  if (preview?.trim()) {
    const parent = replyMeta?.messageId
      ? await getDb().messages.get(replyMeta.messageId)
      : undefined
    const projected = parent
      ? await preparePersonalHistory(input.consumer?.sessionId, [{ ...parent, text: preview }], {
          executionRunId: input.consumer?.executionRunId,
        })
      : await preparePersonalDerivedHistory(
          input.consumer?.sessionId,
          [{ id: `reply-preview:${input.stored.id}`, text: preview }],
          { sessionId: input.stored.sessionId, executionRunId: input.consumer?.executionRunId }
        )
    preview = projected.messages[0].text
  }
  const protection = await connectorInjectionProtection(input.event.adapterId)
  if (
    typeof preview === "string" &&
    preview.trim() &&
    inspectConnectorText(preview, protection, "external").action === "allow"
  ) {
    const flat = redactText(
      stripInboundDisplayMarkers(preview).replace(/\s+/g, " ").trim()
    ).redacted
    if (flat && hasNoLeakingPii(flat)) {
      headers.push(`[replying-to: ${flat.slice(0, 280)}]`)
    }
  }
  const context = await recentGroupContextBlock({
    event: input.event,
    excludeMessageId: input.stored.id,
    sessions: input.contextSessions,
    onRowsRead: input.onContextRowsRead,
    consumer: input.consumer,
  })
  if (context) headers.push(context)
  if (headers.length === 0) return prompt
  const block = headers.join("\n")
  if (typeof prompt === "string") return `${block}\n${prompt}`
  return [{ type: "text", text: block }, ...prompt]
}

/**
 * Build and insert a StoredMessage for the inbound event.
 */
export async function insertInboundMessage(
  event: NormalizedInboundEvent,
  sessionId: string,
  overrideTimestamp?: number
): Promise<StoredMessage> {
  return (await insertInboundMessageWithRevision(event, sessionId, { at: overrideTimestamp }))
    .stored
}

/** What became of a message somebody asked to see from before. */
export type ReadBackResult =
  | { status: "inserted" }
  | { status: "present" }
  /** This chat's other session already shows it. */
  | { status: "elsewhere"; sessionId: string }

/**
 * Show a message read back from the platform's history. Nothing about it is
 * news: the chat keeps its place in the list, its preview, its unread count and
 * its status as the default session, and nobody is notified.
 */
export async function insertReadBackMessage(
  event: NormalizedInboundEvent,
  sessionId: string
): Promise<ReadBackResult> {
  const { stored, inserted } = await insertInboundMessageWithRevision(event, sessionId, {
    at: event.timestamp,
    readBack: true,
  })
  if (inserted) return { status: "inserted" }
  return stored.sessionId === sessionId
    ? { status: "present" }
    : { status: "elsewhere", sessionId: stored.sessionId }
}

/**
 * Post the confirmation card for each hand-off a member proposed in its step
 * (ADR-0177). One the room's `auto` setting started, or refused, has
 * nothing to confirm. A card that cannot be posted leaves the proposal on the
 * member's reply, where the desktop card still answers it.
 */
async function postImRoomHandoffCards(input: {
  event: NormalizedInboundEvent
  roomId: string
  proposer: Pick<Character, "id" | "name">
  executionRunId: string
  calls: readonly ImRoomHandoffCall[]
}): Promise<void> {
  const proposed = input.calls.filter((call) => call.output.status === "proposed")
  if (proposed.length === 0) return
  const { postRoomHandoffCard } = await import("./hitl/room-handoff-card")
  const squads = await listImRoomHandoffSquads().catch(() => [])
  for (const call of proposed) {
    try {
      await postRoomHandoffCard({
        roomId: input.roomId,
        sessionId: input.roomId,
        executionRunId: input.executionRunId,
        toolUseId: call.toolUseId,
        proposerId: input.proposer.id,
        proposerName: input.proposer.name,
        brief: call.input.brief,
        ...(call.input.squadId ? { squadId: call.input.squadId } : {}),
        squads,
        adapterId: input.event.adapterId,
        conversationKey: input.event.conversationKey,
        conversationRef: input.event.conversationRef,
        deliveryTarget: deliveryTargetFromEvent(input.event),
        ...(input.event.sender.remoteUserId
          ? { initiatorUserId: input.event.sender.remoteUserId }
          : {}),
      })
    } catch (error) {
      await appendAudit({
        adapterId: input.event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: input.event.conversationKey,
        reason: "room_handoff_card_failed",
        message: error instanceof Error ? error.message : String(error),
        fields: { roomId: input.roomId, toolUseId: call.toolUseId },
      }).catch(() => undefined)
    }
  }
}

/** How far back a room member's transcript reads (its renderer keeps 40 turns). */
const IM_ROOM_TRANSCRIPT_SCAN_ROWS = 160

/**
 * The room session's newest rows, oldest first, with each row's author in
 * `metadata.senderId` as well: the column is where a transcript persist keeps
 * it, and the transcript, the sticky responder and a replay read metadata.
 */
async function readImRoomMessages(sessionId: string): Promise<StoredMessage[]> {
  const rows = await getDb()
    .messages.where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .reverse()
    .limit(IM_ROOM_TRANSCRIPT_SCAN_ROWS)
    .toArray()
    .catch(() => [] as StoredMessage[])
  return rows
    .reverse()
    .map((row) =>
      row.senderId === undefined
        ? row
        : { ...row, metadata: { ...row.metadata, senderId: row.senderId } }
    )
}

/**
 * Write a member's reply into the room (ADR-0177). A member runs
 * under a sub-session no chat controller persists, so the reply path writes
 * the row itself, authored by the member, after its product has been handed
 * to delivery: a crash in between runs the step again on replay rather than
 * losing it.
 */
async function recordImRoomMemberReply(
  member: ImRoomMemberRun,
  text: string,
  protocolText: string,
  executionRunId: string
): Promise<void> {
  const metadata: Omit<ImRoomReplyMetadata, "senderId"> = {
    imRoomTurn: {
      sourceMessageId: member.sourceMessageId,
      stepKey: member.step.stepKey,
      kind: member.step.kind,
      ...(protocolText !== text ? { protocolText } : {}),
    },
  }
  const db = getDb()
  // Strictly after the room's newest row: two members answering within one
  // millisecond would otherwise read back in either order.
  const newest = await db.messages
    .where("[sessionId+createdAt]")
    .between([member.roomSessionId, 0], [member.roomSessionId, Number.MAX_SAFE_INTEGER])
    .last()
    .catch(() => undefined)
  const row: StoredMessage = {
    id: crypto.randomUUID(),
    sessionId: member.roomSessionId,
    role: "assistant",
    // A hand-off the member proposed is a tool part on its reply, as in a
    // desktop room: where the desktop card reads it and its decision lands.
    parts: [{ type: "text", text }, ...member.handoff.parts()],
    // The author is a column, as every transcript write keeps it.
    senderId: member.step.character.id,
    senderKind: "assistant",
    metadata: metadata as unknown as StoredMessage["metadata"],
    createdAt: Math.max(Date.now(), (newest?.createdAt ?? 0) + 1),
  }
  const { bindPersonalMessageRun, personalMessageMetadata } =
    await import("@/lib/execution/personal-marks")
  bindPersonalMessageRun(row.id, executionRunId)
  row.metadata = {
    ...(await personalMessageMetadata(row.id, row.metadata, undefined, { rowExists: false })),
    personalMarkVersion: 1,
  }
  await db.messages.add(row)
  await stampSessionLastMessage(row.sessionId, row)
  await db.sessions.update(row.sessionId, { updatedAt: row.createdAt })
  const chat = useChatStore.getState()
  const slice = chat.sessions[row.sessionId]
  if (slice && !slice.messages.some((message) => message.id === row.id)) {
    chat.replaceSessionMessages(row.sessionId, [...slice.messages, rowToUIMessage(row)])
  }
}

/** The team and characters a room binding names, or `null` when nothing of it is left. */
async function loadImRoomTeam(
  teamId: string
): Promise<{ team: Team; characters: Character[] } | null> {
  const { getTeam } = await import("@/lib/db/teams")
  const team = await getTeam(teamId).catch(() => undefined)
  if (!team) return null
  const { listCharactersByIds } = await import("@/lib/db/characters")
  const characters = await listCharactersByIds(team.members.map((slot) => slot.characterId)).catch(
    () => [] as Character[]
  )
  return characters.length > 0 ? { team, characters } : null
}

/** A connector must not create renderer slices for unopened conversations. */
function projectStoredInboundMessage(stored: StoredMessage): void {
  const chat = useChatStore.getState()
  const slice = chat.sessions[stored.sessionId]
  if (!slice) return
  chat.replaceSessionMessages(
    stored.sessionId,
    mergeInboundMessagesForStream(slice.messages, [rowToUIMessage(stored)])
  )
}

async function insertInboundMessageWithRevision(
  event: NormalizedInboundEvent,
  sessionId: string,
  options: { at?: number; canonicalSource?: StoredMessage; readBack?: boolean } = {}
): Promise<{ stored: StoredMessage; event: NormalizedInboundEvent; inserted: boolean }> {
  const { canonicalSource, readBack = false } = options
  let effectiveEvent = event
  const targetSession = await getDb().sessions.get(sessionId)
  if (!targetSession) throw new Error("SESSION_NOT_FOUND")
  // Shared-session mirrors are never a write target. Connector bindings must
  // normalize their platform subject and append through the collaboration
  // server; failing closed here prevents Dexie from becoming an auth bypass.
  assertLocalMutationAllowed(targetSession, "session.post")
  const now = options.at ?? Date.now()
  // A row that was only read back gives way to the message itself.
  const settles = (row: StoredMessage): boolean => readBack || !isReadBackMessage(row)
  const existing = canonicalSource
    ? await getDb().messages.get(canonicalSource.id)
    : await (await import("./bus")).getBus().findStoredPlatformMessage(event, event.messageId)
  if (existing && settles(existing)) {
    projectStoredInboundMessage(existing)
    return {
      stored: existing,
      event: inboundEventFromStoredMessage(event, existing),
      inserted: false,
    }
  }
  const finalParts = inboundEventToStoredParts(event)
  const automatedTurn = automatedRoomTurnOf(event)

  // Reverse-project the platform-native rich content (Block Kit, Lark
  // card, Discord embeds, Telegram inline keyboard, OneBot CQ segments)
  // into an InboundA2UIBlock so the Inbox renderer can show native UI
  // structure rather than the plaintext fallback. Best-effort — the
  // mapper returns null when the payload has nothing structured.
  const inboundA2UI = projectInboundToA2UI(event.platform, event.raw, event.segments)

  // The platform's reply descriptor becomes `replyTo` on the row (ADR-0177
  // batch 2), resolved to the stored parent when it lives in this session.
  const replyTo = await resolveInboundReplyTo({
    event,
    findParent: async (platformMessageId) => {
      const parent = await getDb()
        .messages.where("platformMessageId")
        .anyOf(
          inboundReplyLookupIds(event).length ? inboundReplyLookupIds(event) : [platformMessageId]
        )
        .filter((message) => message.sessionId === sessionId)
        .first()
      return parent
        ? {
            id: parent.id,
            parts:
              parent.metadata?.deletedAt !== undefined
                ? [{ type: "text", text: "[deleted]" }]
                : inboundPartsForReplay(parent.parts),
          }
        : undefined
    },
  })

  const row: StoredMessage = {
    id: crypto.randomUUID(),
    sessionId,
    role:
      event.platform === "onebot" &&
      event.channelData?.onebotHistory === true &&
      event.sender.remoteUserId === event.selfId
        ? "assistant"
        : "user",
    parts: finalParts,
    // Denormalized copy of platformMessage.messageId so the v49 messages
    // index resolves edit/delete events in O(log n). Kept in sync with the
    // metadata blob below.
    platformMessageId: event.messageId,
    platformConversationKey: event.conversationKey,
    metadata: {
      platformMessage: {
        messageId: event.messageId,
        platform: event.platform,
        sender: event.sender,
        // Scope edit/delete lookups: per-chat message ids (Telegram, Slack)
        // collide across chats/adapters, so the bus matches on these too.
        adapterId: event.adapterId,
        conversationKey: event.conversationKey,
        ...(readBack ? { readBack } : {}),
      },
      ...(inboundA2UI ? { inboundA2UI } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(event.inboundLabels?.length ? { inboundLabels: event.inboundLabels } : {}),
      // Nobody in the group wrote a turn the host owes the room.
      ...(automatedTurn ? automatedTurnMetadata(automatedTurn.producer) : {}),
    },
    createdAt: now,
  }
  const db = getDb()
  // Set inside the write below, which the compiler cannot follow.
  const adopted: { from?: StoredMessage } = {}
  const persisted = await db.transaction(
    "rw",
    db.messages,
    db.sessionState,
    db.sessions,
    db.connectorInboundJobs,
    async () => {
      // Concurrent redeliveries must neither insert nor increment unread twice.
      const duplicate = await (
        await import("./bus")
      )
        .getBus()
        .findStoredPlatformMessage(event, event.messageId)
      if (duplicate && settles(duplicate)) return duplicate
      if (duplicate) {
        // Keeps its place in the chat; the turn it now starts reads it whole.
        adopted.from = duplicate
        row.id = duplicate.id
        row.createdAt = duplicate.createdAt
      }
      const mutation = await findConnectorInboundMutation(event)
      const recalledAt = mutation?.recalledAt
      const inboundMutationRevision =
        mutation?.mutationRevision !== undefined
          ? { jobId: mutation.id, revision: mutation.mutationRevision }
          : undefined
      if (
        event.platform === "matrix" &&
        (mutation?.matrixEditRevisions !== undefined || mutation?.pendingEdit)
      ) {
        const rawless = (rich: ReturnType<typeof projectInboundToA2UI>) => {
          if (!rich) return undefined
          const { raw: _raw, ...display } = rich
          return display
        }
        const original = inboundEditBase(event)
        const baseRich = rawless(
          projectInboundToA2UI(original.platform, original.raw, original.segments)
        )
        const candidates =
          mutation.matrixEditRevisions ??
          (mutation.pendingEdit ? { [mutation.pendingEdit.messageId]: mutation.pendingEdit } : {})
        const edits = Object.fromEntries(
          Object.entries(candidates)
            .filter(([, edit]) => isAuthorizedInboundEdit(edit, event.sender.remoteUserId))
            .map(([id, edit]) => {
              const rich = rawless(projectInboundToA2UI("matrix", edit.raw, edit.segments))
              return [
                id,
                {
                  revision: inboundEditRevision(edit),
                  parts: inboundEventToStoredParts(edit),
                  ...(rich ? { inboundA2UI: rich } : {}),
                },
              ]
            })
        )
        row.metadata = {
          ...row.metadata,
          inboundEditBase: {
            parts: inboundEventToStoredParts(original),
            ...(baseRich ? { inboundA2UI: baseRich } : {}),
          },
          inboundMatrixRevisions: {
            edits,
            redactedEditIds: mutation.matrixRedactedEditIds ?? [],
          },
        }
      }
      if (mutation?.pendingEdit && recalledAt === undefined) {
        effectiveEvent = withInboundEdit(event, mutation.pendingEdit)
        row.parts = inboundEventToStoredParts(effectiveEvent)
        const rich = projectInboundToA2UI(
          effectiveEvent.platform,
          effectiveEvent.raw,
          effectiveEvent.segments
        )
        const {
          inboundA2UI: _oldRich,
          inboundLabels: _oldLabels,
          ...keptMetadata
        } = row.metadata ?? {}
        row.metadata = {
          ...keptMetadata,
          ...(rich ? { inboundA2UI: rich } : {}),
          inboundEditRevision: inboundEditRevision(mutation.pendingEdit),
          editedAt: Date.now(),
          editCount: 1,
        }
      }
      if (recalledAt !== undefined) {
        row.parts = [{ type: "text", text: "[deleted]" }]
        row.metadata = { platformMessage: row.metadata!.platformMessage, deletedAt: recalledAt }
      }
      if (inboundMutationRevision) {
        row.metadata = { ...row.metadata, inboundMutationRevision }
      }
      row.metadata = { ...row.metadata, personalMarkVersion: 1 }
      if (adopted.from) await db.messages.put(row)
      else await db.messages.add(row)
      if (mutation)
        await db.connectorInboundJobs.update(mutation.id, { mutationPending: undefined })
      await stampSessionLastMessage(sessionId, row)
      if (readBack) return row
      const current = await db.sessions.get(sessionId)
      await db.sessions.update(sessionId, { updatedAt: Math.max(current?.updatedAt ?? 0, now) })
      if (
        recalledAt === undefined &&
        !adopted.from &&
        isNotifiableInboundEvent(event) &&
        !isViewingConversation(event.conversationKey, sessionId)
      ) {
        const previous = await db.sessionState.get(sessionId)
        await db.sessionState.put({
          // A snooze or a handled error outlives a new message (ADR-0270 §4).
          ...sessionAttentionOf(previous),
          sessionId,
          lastReadAt: previous?.lastReadAt ?? 0,
          unreadCount: (previous?.unreadCount ?? 0) + 1,
          updatedAt: Date.now(),
        })
      }
      return row
    }
  )
  projectStoredInboundMessage(persisted)
  if (persisted !== row)
    return {
      stored: persisted,
      event: inboundEventFromStoredMessage(effectiveEvent, persisted),
      inserted: false,
    }
  const shownBefore = adopted.from
  if (shownBefore && shownBefore.sessionId !== sessionId) {
    const chat = useChatStore.getState()
    const slice = chat.sessions[shownBefore.sessionId]
    if (slice)
      chat.replaceSessionMessages(
        shownBefore.sessionId,
        slice.messages.filter((message) => message.id !== row.id)
      )
    invalidatePersistSnapshot(shownBefore.sessionId)
    markSessionDirty(shownBefore.sessionId)
  }
  // The persist snapshot in `lib/db/messages.ts` assumes it is the only
  // writer for a session; an inbound platform message arriving mid-stream
  // would otherwise leave it claiming rows are unchanged.
  invalidatePersistSnapshot(sessionId)
  // Inbound platform traffic is chat history too: without this the global
  // search index never learns about it (ADR-0099 indexes only what the chat
  // paths mark dirty, and its backfill latches `complete`).
  markSessionDirty(sessionId)
  // ADR-0131 cross-shell relay. Both calls are reached ONLY for a genuinely
  // new row — the `existing` early-return above means a redelivered platform
  // message never re-invalidates or re-notifies.
  //
  // Two distinct signals on purpose: `sync://invalidate` keeps a foreground
  // thin client's mirror current (coalesced, table-scoped, always sent),
  // while `connector://message-added` is the notifiable one that wakes a
  // BACKGROUNDED phone through the Rust push trigger and is suppressed when
  // the operator is already looking, has muted the conversation, or is inside
  // quiet hours. Both are best-effort and never throw.
  publishSyncInvalidate("messages", event.conversationKey)
  if (row.metadata?.deletedAt === undefined && !readBack && !shownBefore) {
    void publishInboundMessageAdded(effectiveEvent, { sessionId, messageId: row.id })
  }
  return { stored: row, event: effectiveEvent, inserted: !shownBefore }
}

/**
 * Map a `SendOptions.suppressedReason` to its corresponding deferred audit
 * kind. Centralised so the audit log gives the troubleshooter the strongest
 * single reason without branching at the call site.
 */
function suppressedReasonToAuditKind(
  reason: NonNullable<import("@cognia/agent-config-types").SendOptions["suppressedReason"]>
): AuditKind {
  switch (reason) {
    case "quiet_hours":
      return "inbound.deferred_quiet_hours"
    case "muted":
      return "inbound.deferred_muted"
    case "manual_mode_override":
      return "inbound.deferred_manual_mode"
  }
}

/**
 * Gate for embedding inbound text into the twin/memory RAG query vector.
 *
 * Returns true only when the text is non-empty AND carries no leaking PII —
 * the same red line `safeSendPrompt` enforces for the LLM leg. The embedding
 * provider is a cloud-capable sink (`@cognia/provider-embedding`), so an
 * inbound message that would be blocked before the model reply must not be
 * embedded first. On a leak we skip the embed and degrade to no-RAG (the
 * reply is blocked one step later anyway).
 */
export function shouldEmbedInboundText(plainText: string): boolean {
  return plainText.trim().length > 0 && hasNoLeakingPii(plainText)
}

/**
 * Resolve the `SendOptions` for an inbound turn — shared by the `ai-run` and
 * `draft-prepare` branches so a draft is grounded in the exact same character,
 * twin, and long-term-memory context a live reply would use. Pure context
 * resolution: it wires no send-side hooks, applies no suppression handling, and
 * owns no span accounting — the caller does. Settings / character lookups are
 * best-effort. A headless session's workspace is mandatory: missing project
 * bindings or failed scratch provisioning fail the turn before tool setup.
 */
async function resolveInboundSendOptions(params: {
  event: NormalizedInboundEvent
  session: ChatSession
  resolved: ResolvedBinding
  override: ConversationOverrideRow | null
  adapterRow: AdapterInstanceRow
  emitTrace: boolean
  executionIdentity?: { runId: string; turnId: string; attemptId: string }
  /** The admitted attempt, including recovery attempts whose identity names an older root. */
  personalExecutionRunId?: string
  permissionCeiling?: AgentPermissionCeiling
  resolvedCharacter?: Awaited<ReturnType<typeof resolveCharacterById>>
  /**
   * Composition selection projected from this conversation's effective config
   * (ADR-0117). Without it `resolveTurnComposition` reads the localStorage
   * session store, so an IM turn would compose from whatever the desktop user
   * last picked in the composer chip.
   */
  compositionSelection?: AgentCompositionSelectionV1
}): Promise<{
  sendOptions: Awaited<ReturnType<typeof resolveSendOptions>>
  appSettings: AppSettings | undefined
  character: Character | undefined
  runTitle: string
  workspaceRoot?: string
  twinId?: string
  /**
   * Which layer muted the turn, when one did. `suppressedReason` collapses to
   * `"muted"` either way, and "this bot is off" vs "this chat is off" sends a
   * troubleshooter to two different controls.
   */
  mutedScope?: "adapter" | "conversation"
}> {
  const {
    event,
    session,
    resolved,
    override,
    adapterRow,
    emitTrace,
    executionIdentity,
    personalExecutionRunId,
    permissionCeiling,
    resolvedCharacter,
    compositionSelection,
  } = params

  let projects: Awaited<ReturnType<typeof getAllProjects>> | undefined
  let activeProject: Awaited<ReturnType<typeof getAllProjects>>[number] | null | undefined
  let scratchWorkspaceRoot: string | undefined
  const headlessConnector = isHeadlessHost() && !!session.platformBinding
  if (headlessConnector) {
    const { ensureSessionScratchWorkspace, isSessionScratchWorkspace } =
      await import("@/lib/task-workspace/managed-workspace")
    if (isSessionScratchWorkspace(session) || !sessionWorkspaceId(session)) {
      scratchWorkspaceRoot = await ensureSessionScratchWorkspace(session)
      const persistedSession = await getSession(session.id)
      if (!persistedSession || !isSessionScratchWorkspace(persistedSession)) {
        throw new Error(`Connector session scratch binding unavailable: ${session.id}`)
      }
      // The caller journals and captures with this same object. Refresh it so
      // Default remains data attribution while the managed alias owns tools.
      Object.assign(session, persistedSession)
      activeProject = null
      projects = []
    } else {
      projects = await getAllProjects()
      activeProject = resolveSessionWorkspace(session, projects)
      if (!activeProject) {
        throw new Error(`Connector session project unavailable: ${sessionWorkspaceId(session)}`)
      }
    }
  }

  let appSettings: AppSettings | undefined
  try {
    appSettings = await getSettings()
  } catch {
    appSettings = undefined
  }
  let character = resolvedCharacter
  if (!character && resolved.characterId) {
    try {
      character = await resolveCharacterById(resolved.characterId)
    } catch {
      character = undefined
    }
  }

  // Both layers, not just the bot's. A conversation quiet window or a muted
  // conversation used to hold only the DELIVERY, so the turn still ran and
  // spent a model call on a reply that would sit deferred — for a mute,
  // possibly until someone unmuted days later and it answered a days-old
  // message. `resolveInboxSuppression` is the same precedence the outbound
  // runner applies at delivery time.
  const suppression = resolveInboxSuppression(adapterRow, override)
  const inboxPolicy: InboxSendPolicy = {
    quietHours: suppression.quietHours,
    muted: suppression.muted,
    forcedMode: override?.mode,
  }

  // Twin runtime injection (parity with the in-app chat path in
  // use-agent-chat): when the conversation's character is twin-bound, the
  // inbound message is grounded in the twin's knowledge. The shared vector search path
  // is handed over when one is configured (undefined otherwise: the twin is
  // then searched by keyword), and a twinId-less character skips the lookup.
  const twinHandshake =
    character?.twinId && event.plainText.trim() ? await tryBuildRetrievalVectorDeps() : undefined

  // Long-term memory recall (parity with use-agent-chat): ground the inbound
  // reply in the operator's memory store. `tryBuildMemoryDeps` no-ops when
  // memory is disabled, and memories are PII-filtered at write time. Inbound
  // content is never *written* back (provenance gate in run-memory-extraction),
  // but recall keeps connector replies consistent with direct chat instead of
  // being blind to the user's known facts.
  const memoryHandshake = event.plainText.trim()
    ? await tryBuildMemoryDeps(resolveMemoryConfig(appSettings?.memory), twinHandshake)
    : undefined

  // PII red line for the RAG legs: when the inbound text would leak PII to the
  // (cloud-capable) embedding provider, withhold BOTH the precomputed embedding
  // AND the twin/memory user-message levers below. Gating only the precompute
  // is not enough — `applyTwinContext` falls back to
  // `generateEmbedding(userMessage)` when `precomputedQueryEmbedding` is absent,
  // and the memory retriever calls `deps.embed(query)` the same way — so
  // passing the raw text would re-embed exactly what this gate blocked.
  // `resolveSendOptions` only invokes either context builder when its
  // userMessage is set, so withholding them disables every fallback embed in
  // one move. Degrades to no-RAG; the LLM leg is blocked by `safeSendPrompt`
  // one step later anyway.
  const embedSafe = shouldEmbedInboundText(event.plainText)

  // Embed the inbound message ONCE (when twin deps exist) so the twin RAG and
  // memory recall legs share one query vector instead of embedding twice. Memory
  // reuses the twin embedding model, so the vector is valid for both. Best-effort.
  let turnEmbedding: number[] | undefined
  if (twinHandshake && embedSafe) {
    try {
      turnEmbedding = (await generateEmbedding(event.plainText, twinHandshake.embedding)).embedding
    } catch {
      turnEmbedding = undefined
    }
  }

  const { resolveSendOptions } = await import("@/lib/claude/build-options")
  const sendOptions = await resolveSendOptions({
    session,
    ...(activeProject !== undefined ? { activeProject } : {}),
    character,
    appSettings,
    conversationKey: event.conversationKey,
    platformBinding: session.platformBinding,
    inboxPolicy,
    // Reuse the rows the bus already fetched — skips two Dexie re-reads inside
    // resolveSendOptions (provider/model override + capability matrix).
    imOverrideRow: override,
    imAdapterRow: adapterRow,
    twinDeps: twinHandshake,
    twinUserMessage: character?.twinId && embedSafe ? event.plainText : undefined,
    memoryDeps: memoryHandshake,
    memoryUserMessage: memoryHandshake && embedSafe ? event.plainText : undefined,
    precomputedQueryEmbedding: turnEmbedding,
    // Open the connector turn's agent-trace ROOT span (ai-run) so the whole
    // turn appears in the waterfall under surface "connector". Draft prepares
    // pass `emitTrace: false` — a draft is not a live turn, so it mints no span
    // and the caller runs no endSpan dance. Suppressed turns mint nothing too
    // (guarded in the resolver).
    emitTrace,
    traceSurface: "connector",
    turnId: executionIdentity?.turnId,
    executionIdentity: executionIdentity
      ? {
          ...executionIdentity,
          // Native recovery correlation may name an earlier (even pruned) attempt.
          // Authority resolution always consumes the admitted Host journal row.
          runId: personalExecutionRunId ?? executionIdentity.runId,
        }
      : undefined,
    nativeRecoveryRunId:
      personalExecutionRunId !== executionIdentity?.runId ? executionIdentity?.runId : undefined,
    personalCredentialContext: {
      sessionId: session.id,
      executionRunId: personalExecutionRunId ?? executionIdentity?.runId,
    },
    skillIntents: inferBuiltInSkillIntents(event.plainText),
    skillRenderMode: "hybrid",
    permissionCeiling,
    compositionSelection,
  })

  projects ??= await getAllProjects().catch(() => [])
  // The conversation's OWN execution root, not its workspace's primary root:
  // an IM message resuming a worktree-bound conversation must run where that
  // conversation runs, or the agent writes into the checkout the worktree was
  // cut from.
  // Code supply may have moved a headless project's cwd to its host checkout.
  const workspaceRoot =
    scratchWorkspaceRoot ??
    (headlessConnector ? sendOptions.cwd : undefined) ??
    sessionExecutionRootPath(session, projects)

  return {
    sendOptions,
    appSettings,
    character,
    runTitle: character?.name?.trim() || "Agent run",
    ...(character?.twinId && twinHandshake ? { twinId: character.twinId } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(suppression.mutedScope ? { mutedScope: suppression.mutedScope } : {}),
  }
}

/**
 * Install the route handler on the bus singleton.
 *
 * Call this once at app startup (e.g. from ConnectorBusProvider).
 */
export function installRuntime(bus: ReturnType<typeof getBus>, opts: RuntimeOptions): void {
  bus.liveSteerHandler = opts.tryLiveSteer ?? opts.liveSteerCoordinator?.handle ?? null
  bus.routeHandler = async (
    event: NormalizedInboundEvent,
    decision: RouteDecision,
    resolved: ResolvedBinding,
    override: ConversationOverrideRow | null,
    adapterRow: AdapterInstanceRow,
    routeContext
  ): Promise<void> => {
    const now = Date.now()

    // ── "drop" → skip all storage; bus already wrote policy_blocked audit ──
    if (decision === "drop") {
      return
    }

    // ── Edit / delete events: route to bus's edit/delete handler instead of
    // creating a new StoredMessage. The bus owns the in-place update path
    // because it has the inboundLedger context to resolve `replacesMessageId`
    // back to the original `StoredMessage`. The runtime's job here is only
    // the create / ai-run / draft-prepare / manual-store paths.
    if (event.kind === "edit" || event.kind === "delete" || event.kind === "system") {
      // The bus's dispatchInboundFull short-circuits these before they reach
      // the routeHandler in production, but we leave a defensive return here
      // in case a connector pushes one through a different path.
      return
    }

    // ── Step 1: resolve the active ChatSession (honoring `/switch` / `/new`) ──
    // Consult `override.activeSessionId` first so an AI turn targets the
    // session the user switched to; fall back to the most-recently-updated
    // bound session, then create one. The override read is best-effort — a
    // failure degrades to "most-recent / create", today's behaviour.
    // Reuse the override row the bus already fetched (Step 3) — it is
    // immutable for this inbound event, so a second Dexie read here would be
    // pure waste. Null when the conversation has no override.
    // An accepted source belongs to its original session even after /new or
    // /switch. Recovery must not move it or duplicate it into the active chat.
    // One somebody only read back was not accepted there.
    const shown = await bus.findStoredPlatformMessage(event, event.messageId)
    const source = isReadBackMessage(shown) ? undefined : shown
    // A turn the host owes the room (a Squad's result, ADR-0177) is
    // for the chat it came from: it never starts one, and it is no
    // platform event to refresh the binding's delivery target from. When that
    // chat or the member it is owed to is gone, whoever answers here now has
    // nothing to do with it, so it waits for a person. Their "send it anyway"
    // is the only thing that lets the current chat have it.
    const automatedTurn = automatedRoomTurnOf(event)
    const sentHereByPerson =
      automatedTurn !== null &&
      (await getDb().connectorInboundJobs.get(routeContext.inboundJobId))?.recoveryReason ===
        "operator_retry_from_start"
    const parkOwedTurn = async (missing: "chat" | "member"): Promise<void> => {
      await markConnectorInboundJobRecoveryRequired(
        routeContext.inboundJobId,
        AUTOMATED_ROOM_TURN_LOST_RECEIVER,
        { claim: routeContext.claim }
      )
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: event.conversationKey,
        reason: AUTOMATED_ROOM_TURN_LOST_RECEIVER,
        fields: { missing, inboundJobId: routeContext.inboundJobId },
      }).catch(() => undefined)
    }
    const originOfOwedTurn =
      automatedTurn && !source ? await getDb().sessions.get(automatedTurn.sessionId) : undefined
    let session = source
      ? await getDb().sessions.get(source.sessionId)
      : originOfOwedTurn?.platformBinding?.conversationKey === event.conversationKey
        ? originOfOwedTurn
        : automatedTurn && !sentHereByPerson
          ? undefined
          : await findActiveSessionForConversation(event.conversationKey, override ?? undefined)
    if (source && !session) throw new Error("SESSION_NOT_FOUND")
    if (!session) {
      if (automatedTurn) return parkOwedTurn("chat")
      session = await createPlatformSession(event, resolved.characterId)
      // The bus could not stamp the bot-default SLA deadline for a
      // first-ever inbound (no session -> no override row); now that the
      // session exists, backfill it. Idempotent + best-effort.
      await stampSlaDeadline({
        inboundMessageId: event.messageId,
        conversationKey: event.conversationKey,
        sessionId: session.id,
        adapter: adapterRow,
        now: event.timestamp,
      }).catch(() => undefined)
    } else if (!automatedTurn) {
      session = await refreshPlatformSessionBinding(session, event)
    }

    // ── Step 2: insert inbound StoredMessage ─────────────────────────────────
    const insertion = await insertInboundMessageWithRevision(event, session.id, {
      canonicalSource: source,
    })
    const storedMsg = insertion.stored
    event = insertion.event
    if (storedMsg.metadata?.deletedAt !== undefined) return
    if (storedMsg.sessionId !== session.id) {
      const originalSession = await getDb().sessions.get(storedMsg.sessionId)
      if (!originalSession) throw new Error("SESSION_NOT_FOUND")
      session = originalSession
    }

    // A room's member list, read from its platform when stale (ADR-0177
    // batch 4). Fired and not awaited: the reply never waits on it, and a
    // direct chat or an adapter that cannot list members is a no-op.
    void refreshRoomRoster({
      adapter: bus.getAdapter(event.adapterId),
      conversationKey: event.conversationKey,
      sessionId: session.id,
      target: deliveryTargetFromEvent(event),
      override,
    })

    // Async preparation can outlive another edit/recall. Serialize the final
    // source check and dispatch invocation with the transport mutation lock;
    // release it before waiting for a model/team/workflow to finish.
    let contextGenerations: Map<string, string | undefined> | undefined
    let contextRevisions: Map<string, string> | undefined
    const contextRevision = (row: StoredMessage) =>
      JSON.stringify([
        row.sessionId,
        row.role,
        row.createdAt,
        row.metadata?.editedAt,
        row.metadata?.editCount,
        row.metadata?.deletedAt,
        storedMessagePlainText(inboundPartsForReplay(row.parts)),
      ])
    const sourceChange = async (): Promise<{ deleted: boolean } | null> => {
      const textKey = (row: StoredMessage) =>
        inboundPartsForReplay(row.parts)
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\u0000")
      const current = await getDb().messages.get(storedMsg.id)
      // Mutation acceptance precedes its canonical write. Read the journal
      // after the canonical read so a delayed lookup cannot admit stale input
      // while an accepted edit/recall waits for the transcript lock.
      const mutation = await findConnectorInboundMutation(event)
      const deleted =
        !current || current.metadata?.deletedAt !== undefined || mutation?.recalledAt !== undefined
      const pendingEdit = mutation?.pendingEdit
      const pendingRevision = pendingEdit ? inboundEditRevision(pendingEdit) : undefined
      const sourceRevision = storedMsg.metadata?.inboundEditRevision as
        InboundEditRevision | undefined
      const sourceMutationRevision = storedMsg.metadata?.inboundMutationRevision as
        { jobId: string; revision: number } | undefined
      const unobservedMutation =
        mutation !== undefined &&
        (mutation.mutationRevision ?? 0) >
          (sourceMutationRevision?.jobId === mutation.id ? sourceMutationRevision.revision : 0)
      const sameRevision =
        pendingRevision?.at === sourceRevision?.at &&
        pendingRevision?.order === sourceRevision?.order
      const journalChanged =
        mutation?.matrixEditRevisions !== undefined
          ? !sameRevision
          : pendingEdit !== undefined &&
            pendingRevision !== undefined &&
            (!sameRevision ||
              textKey({ ...storedMsg, parts: inboundEventToStoredParts(pendingEdit) }) !==
                textKey(storedMsg)) &&
            isNewerInboundEdit(pendingRevision, sourceRevision)
      if (
        deleted ||
        unobservedMutation ||
        journalChanged ||
        current.metadata?.editedAt !== storedMsg.metadata?.editedAt ||
        current.metadata?.editCount !== storedMsg.metadata?.editCount ||
        textKey(current) !== textKey(storedMsg)
      )
        return { deleted }
      if (!contextGenerations) return null
      const generations = contextGenerations
      const db = getDb()
      // Observe generation and pending intent atomically: a committed mutation
      // must appear either as a new generation or as an unacknowledged job.
      return db.transaction("r", db.sessions, db.messages, db.connectorInboundJobs, async () => {
        const ids = [...generations.keys()]
        const sessions = await db.sessions.bulkGet(ids)
        if (
          sessions.some(
            (bound, index) =>
              !bound || bound.engineSession?.generation !== generations.get(ids[index])
          )
        )
          return { deleted: false }
        const revisions = contextRevisions ?? new Map<string, string>()
        const rowIds = [...revisions.keys()]
        const rows = await db.messages.bulkGet(rowIds)
        if (
          rows.some((row, index) => !row || contextRevision(row) !== revisions.get(rowIds[index]))
        ) {
          return { deleted: false }
        }
        for (const job of await listConnectorInboundMutationJobs()) {
          if (job.adapterId !== event.adapterId || job.event.platform !== event.platform) continue
          const retained = await bus.findStoredPlatformMessage(job.event, job.sourceMessageId)
          if (retained && generations.has(retained.sessionId)) return { deleted: false }
        }
        return null
      })
    }
    const startForCurrentSource = async <T>(
      start: () => Promise<T>
    ): Promise<{ pending: Promise<T> } | null> => {
      const result = await withTranscriptRuntimeLock(
        session.id,
        async (): Promise<{ pending: Promise<T> } | { deleted: boolean }> => {
          const changed = await sourceChange()
          return changed ?? { pending: start() }
        }
      )
      if ("pending" in result) return result
      if (!result.deleted)
        await markConnectorInboundJobRecoveryRequired(
          routeContext.inboundJobId,
          "source_revised_before_dispatch",
          { claim: routeContext.claim }
        )
      return null
    }

    // ── Step 3: branch on decision ───────────────────────────────────────────
    switch (decision) {
      case "ai-run":
      case "draft-prepare": {
        // `draft-prepare` is NOT a second execution path — it is this one with
        // its product held for a human. Keeping it separate is what made a
        // team-bound conversation silently degrade: that branch resolved no
        // execution target, so `/team`-bound work never reached the team and
        // the "draft" was a single-character reply nobody had asked for.
        //
        // In axis terms (ADR-0117) this is `autonomy: "suggest"` producing
        // `requireAcceptance`, which is a property of the PRODUCT, not of the
        // executor. So the turn runs exactly as it otherwise would — same
        // routing, same team, same workflow, same PII gate — and only the
        // DELIVERY stage differs.
        const requireAcceptance = decision === "draft-prepare"
        // Real ai-run path: build the SendOptions with inbox context, check
        // the suppression gate, and either short-circuit (write a deferred
        // audit) or invoke the capture wrapper and enqueue the result.
        //
        // All the lookups are best-effort. A missing adapter row, override,
        // character, or AppSettings should not crash the pipeline — we fall
        // through to a no-policy resolveSendOptions call so the adapter
        // still produces SOMETHING for the user. The capture wrapper itself
        // is wrapped in try/catch so a sidecar failure becomes an
        // "adapter.error" audit row, not an unhandled rejection.
        // `adapterRow` and `override` were already fetched by the bus and
        // threaded in — no re-read here.
        // ── Effective routing (override → dispatch rule → instance default) ──
        // Inbound dispatch rules: the instance's declarative rule table is
        // evaluated once per turn, then composed with the conversation
        // override and the instance defaults. Computed here so the PII gate,
        // the dispatch branches, and the audits below all agree on the same
        // routing. `squadDisabled` (the `/team off` sentinel) suppresses the
        // rule-sourced team AND the bot-level default.
        const ruleHit = matchDispatchRule(adapterRow.dispatchRules, event)
        const effectiveConfig = resolveImEffectiveConfig({
          adapter: adapterRow,
          override,
          rule: ruleHit,
          system: resolved,
          // The send path reads `session.model` between the conversation
          // override and the bot default, so the facade has to see it too or
          // `/status` reports a model this turn will not use.
          session: { model: session.model, providerOverride: session.providerOverride },
          scope: event.channel.kind,
        })
        // An archived workspace starts no new AI turn for its conversations
        //: the message is stored and the person can read it, and the
        // next one after a restore is answered. A turn the Host owes the room
        // (a Squad's result) finishes work already started, so it goes on.
        const archivedWorkspace = automatedTurn
          ? null
          : await findArchivedWorkspace([session.projectId]).catch(() => null)
        if (archivedWorkspace) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.deferred_workspace_archived",
            at: now,
            conversationKey: event.conversationKey,
            reason: WORKSPACE_ARCHIVED_CODE,
            fields: { sourceMessageId: storedMsg.id, projectId: archivedWorkspace.id },
          })
          break
        }
        const suppression = resolveInboxSuppression(adapterRow, override)
        const quiet = suppression.quietHours
        const suppressedReason =
          replyPermission(effectiveConfig) === "none"
            ? "manual_mode_override"
            : suppression.muted
              ? "muted"
              : quiet && isInQuietRange(now, quiet.from, quiet.to, quiet.tz)
                ? "quiet_hours"
                : undefined
        if (suppressedReason) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: suppressedReasonToAuditKind(suppressedReason),
            at: now,
            conversationKey: event.conversationKey,
            reason: suppressedReason,
            fields: {
              sourceMessageId: storedMsg.id,
              ...(suppression.mutedScope ? { mutedScope: suppression.mutedScope } : {}),
            },
          })
          break
        }
        const routing = effectiveConfig.routing
        // A result owed to a member is read, never the start of other work.
        const effectiveTeamId = automatedTurn ? undefined : routing.squadId
        const effectiveWorkflowId = automatedTurn ? undefined : routing.workflowId
        const effectiveCharacterId = override?.characterDisabled
          ? undefined
          : (routing.characterId ?? resolved.characterId)
        const effectiveCharacter = effectiveCharacterId
          ? await resolveCharacterById(effectiveCharacterId).catch(() => undefined)
          : undefined

        // Explicit references are fail-closed. A deleted Character must never
        // silently turn into the system persona for Team, Workflow, or Direct.
        if (
          effectiveCharacterId &&
          effectiveConfig.character.source !== "system-default" &&
          !effectiveCharacter
        ) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "adapter.error",
            at: Date.now(),
            conversationKey: event.conversationKey,
            reason: "character_reference_missing",
            fields: {
              characterId: effectiveCharacterId,
              characterSource: routing.characterSource,
              sourceMessageId: storedMsg.id,
            },
          })
          if (automatedTurn) {
            await parkOwedTurn("member")
            break
          }
          // A drafting conversation answers its end user only through the
          // operator, so its failures stay on the proactive channel.
          if (requireAcceptance) {
            notifyImFailure(
              event.conversationKey,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
          } else {
            await replyImFailure(
              event,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
          }
          break
        }

        // ── Character team (ADR-0177) ──
        // A group whose conversation names a character team is a room the team
        // answers, member by member, through this conversation's own reply
        // path below: the run card, approvals in the group, drafts and
        // streaming stay what a single character gets. The team outranks a
        // Squad binding, which stays the room's hand-off target, and a
        // workflow. A one-to-one chat is never a room, whatever its row says.
        const roomTeamId = event.channel.kind === "private" ? undefined : routing.characterTeamId
        const roomTeam = roomTeamId ? await loadImRoomTeam(roomTeamId) : null
        if (roomTeamId && !roomTeam) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "adapter.error",
            at: Date.now(),
            conversationKey: event.conversationKey,
            reason: "character_team_missing",
            fields: { characterTeamId: roomTeamId, sourceMessageId: storedMsg.id },
          })
          if (automatedTurn) {
            await parkOwedTurn("member")
            break
          }
          if (requireAcceptance) {
            notifyImFailure(
              event.conversationKey,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
          } else {
            await replyImFailure(
              event,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
          }
          break
        }

        // Who a turn the host owes the room is for. A person who has it sent
        // although somebody left has it read by whoever of them is still here.
        const owedTo = automatedTurn?.targetMemberIds.filter((id) =>
          roomTeam?.characters.some((member) => member.id === id)
        )
        if (
          automatedTurn &&
          !sentHereByPerson &&
          (!roomTeam || owedTo?.length !== automatedTurn.targetMemberIds.length)
        ) {
          await parkOwedTurn("member")
          break
        }

        // A room's members each answer directly, so each gets a direct ceiling
        // built for its own character.
        const target = roomTeam
          ? "direct"
          : effectiveTeamId
            ? "team"
            : effectiveWorkflowId
              ? "workflow"
              : "direct"
        const ceilingFor = async (
          character: typeof effectiveCharacter
        ): Promise<AgentPermissionCeiling> => {
          let ceiling = await buildImPermissionCeiling({
            adapter: adapterRow,
            override,
            character,
            platform: event.platform,
            target,
            composition: effectiveConfig,
          })
          const accepted = routeContext?.acceptedPolicy
          if (!accepted) return ceiling
          const acceptedComposition = resolveImEffectiveConfig({
            adapter: accepted.adapter,
            override: accepted.override,
            rule: null,
            system: accepted.resolved,
            scope: event.channel.kind,
          })
          ceiling = deriveExternalSessionPermission(
            await buildImPermissionCeiling({
              adapter: accepted.adapter,
              override: accepted.override,
              character,
              platform: event.platform,
              target,
              composition: acceptedComposition,
            }),
            ceiling
          )
          return ceiling
        }
        const permissionCeiling = await ceilingFor(effectiveCharacter)

        // One-shot `dispatch.rule_matched` audit writer — appended only when
        // the matched rule's action actually decided the routing (i.e. was
        // not shadowed by an explicit conversation override), right before
        // the decided branch dispatches.
        const auditRuleDecision = async (
          target: Partial<Record<"teamId" | "workflowId" | "characterId", string>>
        ): Promise<void> => {
          if (!ruleHit) return
          await appendAudit({
            adapterId: event.adapterId,
            kind: "dispatch.rule_matched",
            at: Date.now(),
            conversationKey: event.conversationKey,
            fields: {
              ruleId: ruleHit.rule.id,
              ...(ruleHit.rule.name ? { ruleName: ruleHit.rule.name } : {}),
              ...target,
              sourceMessageId: storedMsg.id,
            },
          })
        }

        // ── PII gate for team / workflow dispatch ──
        // Both branches below forward `event.plainText` straight into their own
        // runtimes, bypassing `safeSendPrompt`. Enforce the same fail-closed
        // red-line here (single choke point covering both — including
        // rule-sourced teams/workflows) before any dispatch.
        if (!roomTeam && (effectiveTeamId || effectiveWorkflowId) && !isInboundTextPiiSafe(event)) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "adapter.error",
            at: Date.now(),
            conversationKey: event.conversationKey,
            reason: "pii_blocked",
            message: "team/workflow dispatch prompt rejected by PII gate before dispatch",
            fields: {
              ...(effectiveTeamId
                ? { teamId: effectiveTeamId, teamSource: routing.squadSource }
                : {}),
              ...(effectiveWorkflowId ? { workflowId: effectiveWorkflowId } : {}),
              sourceMessageId: storedMsg.id,
            },
          })
          break
        }

        // ── Team dispatch (control-plane multi-agent) ──
        // When the conversation is bound to an Agent Team, route the turn to
        // the team runtime instead of the single-character `runAndCapture`
        // path. The team's progress + final result fan back to this
        // conversation via the execution bridge + run-presentation runner
        // (triggeredFrom). Skip
        // the rest of the ai-run branch on success.
        if (effectiveTeamId && !roomTeam) {
          if (routing.squadSource === "rule") {
            await auditRuleDecision({ teamId: effectiveTeamId })
          }
          const { startTeamRunFromIM } = await import("./team-dispatch")
          const started = await startForCurrentSource(() =>
            startTeamRunFromIM({
              teamId: effectiveTeamId,
              goal: event.plainText,
              adapterId: event.adapterId,
              conversationKey: event.conversationKey,
              sessionId: session.id,
              session,
              ...(effectiveCharacterId ? { characterId: effectiveCharacterId } : {}),
              permissionCeiling,
              ...(event.sender.remoteUserId ? { initiatorUserId: event.sender.remoteUserId } : {}),
              // Acceptance, expressed through the mechanism that exists for a
              // team. A single-character turn can be held as a draft because its
              // product lands here; a team's product lands minutes later through
              // the presentation runner, where there is nothing to hold. What
              // `suggest` actually means for a team is "a human signs off before
              // it acts" — which is the plan gate, and it now has a card to ask
              // on (`makeImPlanApprovalDelegate`). Holding the finished output
              // instead would review work already done.
              //
              // Read from the routing decision, not re-derived from the stored
              // autonomy: the decision is what routing already concluded, and a
              // second derivation can disagree with it (a recovery replay hands
              // the handler a decision whose conversation row has since changed).
              ...(requireAcceptance
                ? { requirePlanApprovalFloor: true, operatorOnlyPlanApproval: true }
                : {}),
            })
          )
          if (!started) break
          const res = await started.pending
          if (res.started && res.runId) {
            // Bind the EXECUTION run id, not the raw team run id. The two are
            // different keys (`execution:team:<id>` vs `<id>`), and
            // `reconcileCrashedRuns` filters `connectorInboundJobs` by the
            // execution id — so binding the raw id meant a crashed team turn
            // could never re-link to the inbound job that started it.
            const { agentTeamExecutionRunId } = await import("@/lib/execution/agent-team-bridge")
            await routeContext.bindExecutionRun(agentTeamExecutionRunId(res.runId))
          }
          await appendAudit({
            adapterId: event.adapterId,
            kind: res.started ? "team.dispatched" : "adapter.error",
            at: Date.now(),
            conversationKey: event.conversationKey,
            ...(res.started
              ? {}
              : {
                  reason: res.reason ?? "team_dispatch_failed",
                }),
            fields: {
              teamId: effectiveTeamId,
              teamSource: routing.squadSource,
              sourceMessageId: storedMsg.id,
              // Recorded because the old `draft-prepare` branch could not
              // dispatch at all: a draft-mode conversation bound to a team
              // silently produced a single-character reply, and nothing said
              // so. Now the team runs and the audit names how it was gated.
              ...(requireAcceptance ? { acceptance: "plan-approval" } : {}),
            },
          })
          if (!res.started) {
            // No run started, so no run card will ever speak for this message.
            if (requireAcceptance) {
              notifyImFailure(
                event.conversationKey,
                IM_FAILURE_NOTICE.dispatchFailed,
                `dispatch-error:${event.conversationKey}`
              )
            } else {
              await replyImFailure(
                event,
                IM_FAILURE_NOTICE.dispatchFailed,
                `dispatch-error:${event.conversationKey}`
              )
            }
          }
          break
        }

        // ── Visual Workflow dispatch (workflow⇄IM parity) ──
        // When the conversation (or a matched dispatch rule) binds a Visual
        // Workflow (and NOT a team — `teamId` wins above), route the turn to
        // the workflow orchestrator via `startWorkflowFromIM`. The message
        // text is surfaced to trigger-aware nodes as
        // `$trigger.payload.message`; progress + final fan back through the
        // same execution bridge + run-presentation runner the team path
        // uses. Skip the rest
        // of the ai-run branch on dispatch.
        if (effectiveWorkflowId && !roomTeam) {
          if (routing.workflowSource === "rule") {
            await auditRuleDecision({ workflowId: effectiveWorkflowId })
          }
          const runParams = {
            message: event.plainText,
            ...(effectiveCharacterId ? { characterId: effectiveCharacterId } : {}),
          }
          const triggeredFrom = {
            source: "im" as const,
            adapterId: event.adapterId,
            conversationKey: event.conversationKey,
            sourceMessageId: event.canReplyToMessage === false ? undefined : event.messageId,
            deliveryTarget: deliveryTargetFromEvent(event),
            ...(session.id ? { sessionId: session.id } : {}),
            ...(effectiveCharacterId ? { characterId: effectiveCharacterId } : {}),
            initiator: {
              platformIdentityId: event.sender.id,
              remoteUserId: event.sender.remoteUserId,
              displayName: event.sender.displayName,
              ...(readResolvedPrincipal(event.channelData) ?? {}),
            },
          }

          // ── Acceptance, expressed through the mechanism a workflow has ──
          // The third shape of `autonomy: "suggest"`. Direct holds the
          // product, a team holds its plan; a workflow has neither — its
          // product is delivered by its own nodes and never lands here, so by
          // the time anything is holdable the work has shipped. The only
          // remaining point where "a human signs off before it acts" is still
          // true is BEFORE the run starts, so that is what is held. The press
          // is answered by the `wf_approve` / `wf_cancel` dispatcher that
          // already exists, which is why nothing is dispatched here.
          if (requireAcceptance) {
            const held = await holdWorkflowDispatchForApproval({
              personalContext: explicitHostPersonalSinkContext("typed-send"),
              workflowId: effectiveWorkflowId,
              runParams,
              triggeredFrom,
              permissionCeiling,
              adapterId: event.adapterId,
              conversationKey: event.conversationKey,
              conversationRef: event.conversationRef,
              deliveryTarget: deliveryTargetFromEvent(event),
              ...(event.sender.remoteUserId ? { initiatorUserId: event.sender.remoteUserId } : {}),
              operatorOnly: true,
              requestText: event.plainText,
            })
            if (held.held) {
              await appendAudit({
                adapterId: event.adapterId,
                kind: "workflow.dispatch_held",
                at: Date.now(),
                conversationKey: event.conversationKey,
                fields: {
                  workflowId: effectiveWorkflowId,
                  surfaceId: held.surfaceId,
                  sourceMessageId: storedMsg.id,
                  acceptance: "run-approval",
                },
              })
            } else {
              // Fail closed. Running the workflow because the question could
              // not be asked is the exact gap this closes, only louder.
              await appendAudit({
                adapterId: event.adapterId,
                kind: "adapter.error",
                at: Date.now(),
                conversationKey: event.conversationKey,
                reason: "workflow_hold_failed",
                message: held.message,
                fields: {
                  workflowId: effectiveWorkflowId,
                  sourceMessageId: storedMsg.id,
                  acceptance: "run-approval",
                },
              })
              notifyImFailure(
                event.conversationKey,
                IM_FAILURE_NOTICE.dispatchFailed,
                `dispatch-error:${event.conversationKey}`
              )
            }
            break
          }

          let res: Awaited<ReturnType<typeof startWorkflowFromIM>>
          try {
            const { startWorkflowFromIM } = await import("@/lib/workflow/runtime/start-from-im")
            const started = await startForCurrentSource(() =>
              startWorkflowFromIM({
                workflowId: effectiveWorkflowId,
                runParams,
                triggeredFrom,
                permissionCeiling,
                idempotencyKey: `im-workflow-direct:${routeContext.inboundJobId}`,
              })
            )
            if (!started) break
            res = await started.pending
          } catch (err) {
            // An admission or preflight refusal is rethrown so the bus still
            // audits it and parks the job for recovery, but the user who sent
            // the message hears about it first.
            await replyImFailure(
              event,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
            throw err
          }
          if (res.ok) {
            await routeContext.bindExecutionRun(res.runId)
          }
          await appendAudit({
            adapterId: event.adapterId,
            kind: res.ok ? "workflow.dispatched" : "adapter.error",
            at: Date.now(),
            conversationKey: event.conversationKey,
            ...(res.ok ? {} : { reason: res.reason ?? "workflow_dispatch_failed" }),
            fields: {
              workflowId: effectiveWorkflowId,
              sourceMessageId: storedMsg.id,
            },
          })
          // Surface the failure to the conversation (parity with the
          // capture-failure branch below) — the audit row alone leaves the IM
          // user with silence.
          if (!res.ok) {
            await replyImFailure(
              event,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
          }
          break
        }

        // ── Plugin IM rate-source gate (im-rate-source capability) ──
        // A plugin may contribute a per-conversation send gate; a block here
        // suppresses the AI-run turn before any send is built. Advisory /
        // additive (it can only further restrict the built-in policy).
        // Best-effort — `evaluateImRate` swallows source errors as abstain.
        const rateBlock = await evaluateImRate({
          adapterId: event.adapterId,
          conversationKey: event.conversationKey,
          platform: event.platform,
          now,
        })
        if (rateBlock) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "plugin.rate_blocked",
            at: now,
            conversationKey: event.conversationKey,
            reason: rateBlock.reason,
            fields: { key: rateBlock.key, sourceMessageId: storedMsg.id },
          })
          break
        }

        // ── Rule-sourced character (single-character path) ──
        // A matched rule's `characterId` applies to the SEND options only
        // (an explicit `/character` override is already folded into
        // `resolved.characterId` by `resolveBinding` and wins). Session
        // creation above deliberately kept `resolved.characterId` — the
        // rule retargets this turn's persona, not the session binding.
        const effectiveResolved: ResolvedBinding = {
          ...resolved,
          characterId: effectiveCharacterId,
        }
        if (routing.characterSource === "rule" && routing.characterId) {
          await auditRuleDecision({ characterId: routing.characterId })
        }

        // A plain group is a room too: its instructions reach its one voice.
        const plainRoomSection =
          roomKindOf(session) === "im"
            ? buildRoomInstructionsSection(resolveRoomSettings(session).instructions)
            : ""

        // One reply through this conversation's reply path: the whole turn for a
        // single character, one step of a room turn for a team member (`member`).
        // A member's step is its own execution run, under its own sub-session,
        // started fresh rather than resuming the conversation's native session.
        let preparingRunId: string | undefined
        let releaseRunControls: (() => void) | undefined
        const cancelUnstartedReply = async () => {
          // Released already unless the reply failed on its way to the model.
          releaseRunControls?.()
          releaseRunControls = undefined
          const runId = preparingRunId
          preparingRunId = undefined
          if (!runId) return
          const run = await getDb().executionRuns.get(runId)
          if (run?.status === "queued")
            await runEventJournal.append(
              runId,
              semanticRunEvent("run.cancelled", {
                reason: "context-not-dispatched",
              })
            )
        }
        const runDirectReply = async (
          member: ImRoomMemberRun | null
        ): Promise<DirectReplyOutcome> => {
          const baseExecutionRunId = member
            ? `execution:agent:${session.id}:${storedMsg.id}:${member.step.stepKey}`
            : `execution:agent:${session.id}:${storedMsg.id}`
          const runSessionId = member?.sessionId ?? session.id
          // A room replayed to continue safely resumes the one step whose run
          // was interrupted; every other step runs (or is skipped) as usual.
          const parsedRecoveryAnchor =
            event.channelData?.recoveryIntent === "continue_safely"
              ? parseAgentRunRecoveryAnchor(event.channelData?.recoveryAnchor)
              : undefined
          const recoveringSafely =
            event.channelData?.recoveryIntent === "continue_safely" &&
            (!member ||
              (parsedRecoveryAnchor !== undefined &&
                recoveryAnchorNamesRun(parsedRecoveryAnchor, baseExecutionRunId)))
          const previousRecoveryAnchor = recoveringSafely ? parsedRecoveryAnchor : undefined
          // The native session this reply continues: the conversation's for a
          // single character; for a member, only its own interrupted one, which
          // its recovery anchor names.
          const resumedSdkSessionId = member
            ? previousRecoveryAnchor?.sdkSessionId
            : sidecarNativeId(session.engineSession)
          const recoveryParentRunId = previousRecoveryAnchor
            ? (previousRecoveryAnchor.executionJournalRunId ??
              previousRecoveryAnchor.executionIdentityRunId ??
              baseExecutionRunId)
            : undefined
          const executionRunId = previousRecoveryAnchor
            ? `${baseExecutionRunId}:attempt:${previousRecoveryAnchor.attemptId}`
            : baseExecutionRunId
          const executionIdentity = {
            runId: previousRecoveryAnchor?.executionIdentityRunId ?? baseExecutionRunId,
            turnId: member ? `${storedMsg.id}:${member.step.stepKey}` : storedMsg.id,
            attemptId: previousRecoveryAnchor?.attemptId ?? "a1",
          }

          // Admit the Host identity before any personal context is retrieved.
          // Plugin/message fields never establish this run's readers.
          const initialRunTitle = connectorVendor(event.platform)?.reply?.titleFromMessage
            ? sanitizeActivityLabel(event.plainText.split(/\r?\n/, 1)[0], "Agent run")
            : (member?.step.character ?? effectiveCharacter)?.name?.trim() || "Agent run"
          const recoveryParent = recoveryParentRunId
            ? await getDb().executionRuns.get(recoveryParentRunId)
            : undefined
          // A recovery anchor is routing data. Only this session's exact prior
          // execution of this stored inbound message may supply its identity.
          const verifiedRecoveryParent =
            recoveryParent?.kind === "agent-turn" &&
            recoveryParent.sessionId === session.id &&
            recoveryParent.sourceId === storedMsg.id
              ? recoveryParent
              : undefined
          // Direct single-agent background delegation (`F5`): mint the durable
          // `delegation` root BEFORE creating the `agent-turn` child so the
          // child inherits the delegation's fixed acting identity cleanly.
          let delegationRunId: string | undefined
          let delegationParent:
            import("@cognia/plugin-contract/types/execution/run").ExecutionRun | undefined
          if (
            !member &&
            !requireAcceptance &&
            effectiveConfig.engagement.effective === "background"
          ) {
            const { acceptDelegation } = await import("@/lib/execution/delegation")
            const accepted = await acceptDelegation({
              delegationId: `direct:${routeContext.inboundJobId}`,
              title: initialRunTitle,
              projectId: session.projectId,
              sessionId: session.id,
              initiator: {
                platformIdentityId: event.sender.id,
                remoteUserId: event.sender.remoteUserId,
                displayName: event.sender.displayName,
                ...(readResolvedPrincipal(event.channelData) ?? {}),
              },
              session,
              ...connectorTurnLane(adapterRow, event),
            })
            delegationRunId = accepted.runId
            delegationParent = await getDb().executionRuns.get(delegationRunId)
          }
          // If the recovered parent already belonged to a delegation
          // (e.g. a crashed child replayed via `continueInboundJob`), keep the
          // replacement child under that same delegation and link explicit
          // `replacesRunId` + `obligationId` lineage so settlement ignores the
          // superseded attempt.
          if (!delegationRunId && verifiedRecoveryParent?.parentRunId) {
            const candidateDelegation = await getDb()
              .executionRuns.get(verifiedRecoveryParent.parentRunId)
              .catch(() => undefined)
            if (candidateDelegation?.kind === "delegation") {
              delegationRunId = candidateDelegation.id
              delegationParent = candidateDelegation
            }
          }
          const runParent = verifiedRecoveryParent ?? delegationParent
          const parentRunId = delegationRunId ?? verifiedRecoveryParent?.id
          const replacesRunId =
            verifiedRecoveryParent && verifiedRecoveryParent.id !== executionRunId
              ? verifiedRecoveryParent.id
              : undefined
          const obligationId = replacesRunId
            ? (verifiedRecoveryParent!.obligationId ?? verifiedRecoveryParent!.id)
            : undefined
          await createExecutionRun({
            id: executionRunId,
            ...recordedRunMetadata(recoveryParent || delegationParent ? "child" : "requester", {
              runId: executionRunId,
              parent: runParent,
              requesters: [connectorRequester(event)],
              ...connectorTurnLane(adapterRow, event),
            }),
            ...(parentRunId ? { parentRunId } : {}),
            ...(replacesRunId ? { replacesRunId } : {}),
            ...(obligationId ? { obligationId } : {}),
            kind: "agent-turn",
            sourceId: storedMsg.id,
            sessionId: session.id,
            projectId: session.projectId,
            title: initialRunTitle,
            status: "queued",
            initiator: {
              platformIdentityId: event.sender.id,
              remoteUserId: event.sender.remoteUserId,
              displayName: event.sender.displayName,
              ...(readResolvedPrincipal(event.channelData) ?? {}),
            },
            currentRevision: 0,
            startedAt: Date.now(),
            updatedAt: Date.now(),
          })
          preparingRunId = executionRunId
          if (delegationRunId && verifiedRecoveryParent && replacesRunId) {
            const { recordDelegationRetry } = await import("@/lib/execution/delegation")
            const latestPrev = await getDb()
              .executionRuns.get(verifiedRecoveryParent.id)
              .catch(() => verifiedRecoveryParent)
            if (
              latestPrev &&
              latestPrev.parentRunId === delegationRunId &&
              !["completed", "failed", "cancelled"].includes(latestPrev.status)
            ) {
              await runEventJournal
                .append(
                  latestPrev.id,
                  semanticRunEvent(
                    "run.cancelled",
                    {
                      reason: "superseded_by_recovery_attempt",
                      replacementRunId: executionRunId,
                    },
                    { sourceEventId: `recovery-supersede:${executionRunId}` }
                  )
                )
                .catch(() => undefined)
            }
            if (latestPrev?.parentRunId === delegationRunId) {
              await recordDelegationRetry({
                parentRunId: delegationRunId,
                previousRunId: verifiedRecoveryParent.id,
                replacementRunId: executionRunId,
                idempotencyKey: `recovery:${executionRunId}`,
              }).catch(() => undefined)
            }
          }
          if (recoveryParentRunId && !recoveryParent)
            await appendRunObservation(executionRunId, {
              operation: "recovery_parent_unavailable",
              parentRunId: recoveryParentRunId,
            })
          await routeContext.bindExecutionRun(executionRunId)

          // Resolve the send options (character + twin + memory context) through
          // the shared helper so an ai-run and a draft prepare from identical
          // grounding. `emitTrace: true` mints the connector root span, ended on
          // the capture-error / success branches below.
          const { projectImComposition } = await import("./composition/im-composition-selection")
          const {
            sendOptions,
            appSettings,
            character,
            runTitle,
            workspaceRoot,
            mutedScope,
            twinId,
          } = await resolveInboundSendOptions({
            event,
            // A member starts fresh: the conversation's native session (and
            // any branch seed it was started from) belongs to whoever
            // answered before, and the transcript carries the room instead.
            session: member
              ? {
                  ...session,
                  engineSession: memberEngineSession(session.engineSession, previousRecoveryAnchor),
                  branchSeed: undefined,
                }
              : session,
            resolved: member
              ? { ...effectiveResolved, characterId: member.step.character.id }
              : effectiveResolved,
            override,
            adapterRow,
            emitTrace: true,
            executionIdentity,
            personalExecutionRunId: executionRunId,
            permissionCeiling: member?.permissionCeiling ?? permissionCeiling,
            // A ChatSession carries no `agentModeId` of its own (that field
            // lives on SystemPromptPreset), so the preset stays Standard here
            // rather than borrowing the desktop's localStorage default — which
            // is the very coupling this seam exists to remove. The axes below
            // it all come from this conversation's Dexie config.
            compositionSelection: projectImComposition({ effective: effectiveConfig }).selection,
          })

          // The room's part of the prompt: a member's step section, or a plain
          // group's instructions. It rides the system-prompt tail, which the
          // connector's PII gate walks before anything is sent.
          const roomSection = member ? member.section : plainRoomSection
          if (roomSection) {
            const existingAppend = sendOptions.appendSystemPrompt ?? ""
            const dynTail = sendOptions.dynamicSystemPrompt
            if (dynTail && existingAppend.endsWith(dynTail)) {
              const head = existingAppend.slice(0, existingAppend.length - dynTail.length).trim()
              sendOptions.appendSystemPrompt = head
                ? `${head}\n\n---\n\n${roomSection}\n\n${dynTail}`
                : `${roomSection}\n\n${dynTail}`
            } else {
              sendOptions.appendSystemPrompt = [existingAppend.trim(), roomSection]
                .filter(Boolean)
                .join("\n\n---\n\n")
            }
          }

          let recoveryExecution: AgentExecutionSendSpec
          try {
            recoveryExecution = await resolveRecoveryExecutionSpec(
              sendOptions,
              session.id,
              executionIdentity,
              recoveringSafely,
              previousRecoveryAnchor?.routeKind
            )
          } catch (error) {
            if (
              recoveringSafely &&
              error instanceof Error &&
              error.message === "recovery_gateway_ticket_remint_failed"
            ) {
              await markConnectorInboundJobRecoveryRequired(
                routeContext.inboundJobId,
                "recovery_gateway_ticket_remint_failed",
                { claim: routeContext.claim }
              )
              await runEventJournal.append(
                executionRunId,
                semanticRunEvent("run.recovery_required", {
                  reason: "gateway-ticket-remint-failed",
                })
              )
              return { kind: "halted" }
            }
            throw error
          }
          // Preserve rollout semantics: only update the on-wire spec when this
          // send already opted into canonical dispatch. The shadow spec still
          // owns recovery identity and journaling while the flag is off.
          if (sendOptions.execution) sendOptions.execution = recoveryExecution

          if (recoveringSafely) {
            const current = {
              sdkSessionId: resumedSdkSessionId,
              executionFingerprint: recoveryExecution.executionFingerprint,
              candidateDeploymentIds: candidateDeploymentIds(sendOptions, recoveryExecution),
              modelBindings: recoveryExecution.modelBindings,
            }
            const validation = previousRecoveryAnchor
              ? validateRecoveryContinuation(previousRecoveryAnchor, current)
              : { action: "pause" as const, mismatches: ["recoveryAnchor"] }
            if (validation.action === "pause") {
              await markConnectorInboundJobRecoveryRequired(
                routeContext.inboundJobId,
                "recovery_execution_drift",
                { error: validation.mismatches.join(","), claim: routeContext.claim }
              )
              await runEventJournal.append(
                executionRunId,
                semanticRunEvent("run.recovery_required", {
                  reason: "execution-drift",
                  detail: validation.mismatches,
                })
              )
              return { kind: "halted" }
            }
          }

          // ── Suppression gate: short-circuit before the sidecar call ──
          if (sendOptions.suppressedReason) {
            await appendAudit({
              adapterId: event.adapterId,
              kind: suppressedReasonToAuditKind(sendOptions.suppressedReason),
              at: now,
              conversationKey: event.conversationKey,
              reason: sendOptions.suppressedReason,
              fields: {
                sourceMessageId: storedMsg.id,
                // Both layers can mute; only the row says which control to go to.
                ...(mutedScope ? { mutedScope } : {}),
              },
            })
            return { kind: "halted" }
          }

          // ── Capture the assistant reply via the injected wrapper ──
          // Always wire `onPermissionRequest` so an ask-tier tool fired mid-turn
          // projects an A2UI Allow/Deny card to the conversation and the turn
          // suspends until the user taps (control-plane HITL). Without this the
          // sidecar's permission_request went unanswered and the turn hung until
          // the 5-min timeout — a latent IM auto-mode bug this also fixes.
          // `onPartial` is additionally wired when the target adapter supports
          // incremental replies (WeCom AI bot) so the assistant's growing text
          // drives platform-side stream frames; the authoritative final message
          // still flows through `enqueueOutbound` below. Both are best-effort.
          //
          // The turn timeout is raised to {@link CONNECTOR_TURN_TIMEOUT_MS} so a
          // legitimate human approval (registry TTL 10 min) resolves before the
          // turn times out, while a genuinely stuck sidecar is still bounded.
          const targetAdapter = bus.getAdapter(event.adapterId)
          // A drafted turn has no live conversational surface: nobody has agreed
          // to see it yet, so a progress card would announce a reply the operator
          // may never approve.
          // ── Respond-via bot (multi-bot cross-account send) ──
          // A matched dispatch rule may ask for the reply to be delivered
          // through ANOTHER of our own bot instances. Validate the target at
          // dispatch time (exists, enabled, not muted, same platform) and fall
          // back to the receiving bot — with an audit trail either way — so a
          // stale rule can never silently drop the reply. Resolved BEFORE the
          // capture so platform streaming can be gated on it: when the reply is
          // rewired away from the receiving adapter+conversation, the RECEIVING
          // bot must not stream partial frames it will never finalize (the
          // sibling posts the final — the user would otherwise see an orphaned
          // duplicate preview).
          // A member mapped to a bot of its own speaks through it, the same
          // reroute and the same fallback (ADR-0252).
          const memberVoice = member
            ? memberVoiceAdapterId(override, member.step.character.id)
            : undefined
          const outboundTarget = await resolveRespondViaTarget(
            memberVoice ?? routing.respondViaAdapterId,
            event,
            adapterRow
          )
          const streamsThroughReceiver =
            !requireAcceptance &&
            outboundTarget.adapterId === event.adapterId &&
            outboundTarget.conversationKey === event.conversationKey
          const qqReplyStream =
            streamsThroughReceiver &&
            targetAdapter?.meta.type === "qq-official" &&
            event.conversationRef.scene === "c2c" &&
            typeof targetAdapter.streamReply === "function"
          const liveActivityEnabled =
            override?.liveActivity !== false && !requireAcceptance && !qqReplyStream
          // Persist one locale for the complete turn, including replay without
          // an IM binding and the terminal result card.
          const vendorReply = connectorVendor(event.platform)?.reply
          const runLocale = vendorReply?.turnLocale
            ? await vendorReply.turnLocale(event.plainText, appSettings?.language)
            : appSettings?.language
          const presentationTitle = vendorReply?.titleFromMessage
            ? sanitizeActivityLabel(event.plainText.split(/\r?\n/, 1)[0], "Agent run")
            : runTitle
          await getDb().executionRuns.update(executionRunId, {
            title: presentationTitle,
            projectId: session.projectId,
            updatedAt: Date.now(),
          })
          if (delegationRunId) {
            await getDb().executionRuns.update(delegationRunId, {
              title: presentationTitle,
              projectId: session.projectId,
              updatedAt: Date.now(),
            })
          }
          const presentedRunId = delegationRunId ?? executionRunId
          if (!requireAcceptance) {
            const teamId =
              typeof event.conversationRef.teamId === "string"
                ? event.conversationRef.teamId
                : undefined
            await putExecutionRunBinding({
              id: `execution-binding:${presentedRunId}:${event.adapterId}:${event.conversationKey}`,
              runId: presentedRunId,
              projectId: session.projectId,
              adapterId: event.adapterId,
              conversationKey: event.conversationKey,
              status: "active",
              deliveryMode: liveActivityEnabled ? "native" : "none",
              // A Feishu card answers in the language its reader wrote in,
              // not the host's own UI language.
              locale: runLocale,
              sourceMessageId: event.canReplyToMessage === false ? undefined : event.messageId,
              deliveryTarget: deliveryTargetFromEvent(event),
              recipientUserId: event.sender.remoteUserId,
              recipientTeamId: teamId,
              lastProjectedRevision: 0,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            })
          }
          const runProducer = new AgentRunEventProducer(executionRunId, undefined, {
            workspaceRoot,
          })
          let recoveryAnchor = buildAgentRunRecoveryAnchor({
            inboundJobId: routeContext.inboundJobId,
            sessionId: session.id,
            sdkSessionId: resumedSdkSessionId,
            ...(member ? { memberSessionId: member.sessionId } : {}),
            execution: recoveryExecution,
            journalRunId: executionRunId,
            candidateDeploymentIds: candidateDeploymentIds(sendOptions, recoveryExecution),
            restoredPermissions: previousRecoveryAnchor?.restoredPermissions,
            partialOutput: previousRecoveryAnchor?.partialOutput,
          })
          // The options of the attempt that runs. A routing fallback replaces them.
          let attemptOptions = sendOptions
          // Wall-clock turn start — also the result-card footer's elapsed base.
          const turnStartedAt = Date.now()
          await runProducer.start(turnStartedAt, {
            recoveryAnchor,
            locale: runLocale,
            ...(vendorReply?.titleFromMessage ? { title: presentationTitle, safeTitle: true } : {}),
          })
          if (delegationRunId) {
            const { syncDelegationChildren } = await import("@/lib/execution/delegation-bridge")
            await syncDelegationChildren(delegationRunId).catch(() => undefined)
          }
          // Abort propagation: thread the per-adapter teardown signal (aborted
          // by the install teardown and by a lifecycle requeue/stop) into the
          // capture, so tearing the runtime down halts an in-flight turn instead
          // of letting it run to the 15-min timeout and write Dexie post-unmount.
          const adapterSignal = getRunningAdapter(event.adapterId)?.abortController.signal
          const runController = new AbortController()
          const unregisterAgentController = registerAgentRunController(
            executionRunId,
            runController
          )
          const unregisterConversationController = registerConversationRunController(
            event.conversationKey,
            runController
          )
          const unwatchReplyStop = watchReplyStop(
            event.adapterId,
            event.conversationKey,
            (reason) => runController.abort(reason)
          )
          const unregisterRunController = () => {
            unwatchReplyStop()
            unregisterConversationController()
            unregisterAgentController()
          }
          const initialAuthority = effectiveConfig.authority.effective
          const initialTargetKey =
            effectiveConfig.target.effective.kind === "direct"
              ? `direct:${effectiveCharacterId ?? ""}`
              : `${effectiveConfig.target.effective.kind}:${effectiveConfig.target.effective.id}`
          const initialAllowComputerUse = override?.allowComputerUse === true
          // A message that arrives while a member speaks is the room's next turn,
          // not a steer into one member's run. Drafted turns never accept live
          // steering either (`requireAcceptance`).
          const unregisterLiveSteer =
            member || requireAcceptance
              ? undefined
              : opts.liveSteerCoordinator?.activate({
                  conversationKey: event.conversationKey,
                  sessionId: session.id,
                  executionRunId,
                  get provider() {
                    return attemptOptions.provider ?? "anthropic"
                  },
                  injectionProtection: sendOptions.contentSafety?.injectionProtection !== false,
                  canSteer: async (inboundEvent) => {
                    if (runController.signal.aborted) return false
                    const policy = await readConversationReplyPolicy(
                      inboundEvent.adapterId,
                      inboundEvent.conversationKey
                    ).catch(() => undefined)
                    if (!policy?.adapter?.enabled || policy.permission !== "send") return false
                    const currentAdapter = policy.adapter
                    const currentOverride = policy.override ?? null
                    const activeSession = await findActiveSessionForConversation(
                      inboundEvent.conversationKey,
                      currentOverride ?? undefined
                    ).catch(() => undefined)
                    if (activeSession && activeSession.id !== session.id) return false
                    const currentSuppression = policy.suppression
                    if (currentSuppression.muted) return false
                    const currentQuiet = currentSuppression.quietHours
                    if (
                      currentQuiet &&
                      isInQuietRange(
                        Date.now(),
                        currentQuiet.from,
                        currentQuiet.to,
                        currentQuiet.tz
                      )
                    ) {
                      return false
                    }
                    const currentConfig = resolveImEffectiveConfig({
                      adapter: currentAdapter,
                      override: currentOverride ?? null,
                      rule: matchDispatchRule(currentAdapter.dispatchRules, inboundEvent),
                      system: resolved,
                      session: { model: session.model, providerOverride: session.providerOverride },
                      scope: inboundEvent.channel.kind,
                    })
                    if (currentConfig.behavior.activeRunDispatchMode.effective !== "steer") {
                      return false
                    }
                    if (initialAllowComputerUse && currentOverride?.allowComputerUse !== true) {
                      return false
                    }
                    if (
                      initialAuthority !== undefined &&
                      currentConfig.authority.effective !== initialAuthority
                    ) {
                      return false
                    }
                    const currentCharacterId = currentOverride?.characterDisabled
                      ? undefined
                      : (currentConfig.routing.characterId ?? resolved.characterId)
                    const currentTargetKey =
                      currentConfig.target.effective.kind === "direct"
                        ? `direct:${currentCharacterId ?? ""}`
                        : `${currentConfig.target.effective.kind}:${currentConfig.target.effective.id}`
                    if (currentTargetKey !== initialTargetKey) return false
                    // Re-verify binary media authorization against the actual
                    // provider of the live turn being steered.
                    const activeProvider = attemptOptions.provider ?? "anthropic"
                    const steerMediaPolicy = resolveMediaModelPolicy({
                      adapter: currentAdapter,
                      override: currentOverride,
                      sessionProviderOverride: session.providerOverride,
                      adapterDefaultProvider: currentAdapter.defaultProvider,
                      resolvedProvider: activeProvider,
                      now: Date.now(),
                    })
                    if (
                      inboundEvent.mediaModelPolicy === "allow_cloud_binary" &&
                      steerMediaPolicy !== "allow_cloud_binary"
                    ) {
                      for (const seg of inboundEvent.segments) {
                        if (!isMediaSegment(seg)) continue
                        await appendAudit({
                          adapterId: inboundEvent.adapterId,
                          kind: "inbound.media_model_blocked",
                          at: Date.now(),
                          conversationKey: inboundEvent.conversationKey,
                          reason: "provider_not_granted",
                          fields: {
                            segmentType: seg.type,
                            policy: steerMediaPolicy,
                            provider: activeProvider,
                          },
                        }).catch(() => undefined)
                      }
                    }
                    inboundEvent.mediaModelPolicy = steerMediaPolicy
                    return true
                  },
                })
          releaseRunControls = () => {
            unregisterRunController()
            unregisterLiveSteer?.()
          }
          const captureSignal = adapterSignal
            ? AbortSignal.any([adapterSignal, runController.signal])
            : runController.signal
          const previewGate = createPreviewGate(event.adapterId, event.conversationKey)
          const previewFrames = createFrameSender(previewGate, (text) =>
            targetAdapter!.streamReply!({ conversationRef: event.conversationRef, text })
          )
          const replyStream = createReplyStream({
            gate: previewGate,
            personalContext: { sessionId: session.id, executionRunId },
            conversationKey: event.conversationKey,
            adapter: targetAdapter,
            conversationRef: event.conversationRef,
            streamKey: executionRunId,
            enabled: streamsThroughReceiver,
            signal: captureSignal,
          })
          const envelope = createEnvelopeSequencer({
            sessionId: session.id,
            runId: executionRunId,
            attemptId: recoveryAnchor.attemptId,
            hostRef: recoveryExecution.hostRef,
            runtime: recoveryExecution.runtimeAdapter,
            turnId: executionIdentity.turnId,
          })
          let canonicalTail: Promise<unknown> = Promise.resolve()
          let canonicalFailure: unknown
          let recoveryMetadataTail: Promise<unknown> = Promise.resolve()
          const persistCanonicalEvent = (canonical: Parameters<typeof envelope>[0]) => {
            const nextEnvelope = envelope(canonical)
            canonicalTail = canonicalTail
              .catch(() => undefined)
              .then(() => appendCanonicalEnvelopes(executionRunId, [nextEnvelope]))
              .catch((error) => {
                canonicalFailure ??= error
                throw error
              })
            return canonicalTail
          }
          const approvalController = new AbortController()
          const basePermissionResponder = makeImPermissionResponder({
            signal: AbortSignal.any([captureSignal, approvalController.signal]),
            runId: executionRunId,
            sessionId: session.id,
            adapterId: event.adapterId,
            conversationKey: event.conversationKey,
            conversationRef: event.conversationRef,
            initiatorUserId: event.sender.remoteUserId,
            deliveryTarget: deliveryTargetFromEvent(event),
            approvalMode: override?.approvalMode,
          })
          // The `ask_user` tool call surfaces as an interactive card in THIS
          // conversation while the capture runs (connector-initiated runs have
          // nobody watching the desktop dialog). The registration
          // dies with the capture: `approvalController` aborts in the finally
          // below, which both hides the context from late `plugin_tool_exec`
          // events and settles any prompt still pending as aborted.
          const unregisterImElicitation = registerImElicitationContext({
            sessionId: runSessionId,
            adapterId: event.adapterId,
            conversationKey: event.conversationKey,
            conversationRef: event.conversationRef,
            deliveryTarget: deliveryTargetFromEvent(event),
            initiatorUserId: event.sender.remoteUserId,
            runId: executionRunId,
            drafting: requireAcceptance,
            signal: AbortSignal.any([captureSignal, approvalController.signal]),
          })
          const restoredDeniedRequests = new Set(
            (previousRecoveryAnchor?.restoredPermissions ?? [])
              .filter((permission) => permission.state === "denied")
              .map((permission) => permission.requestId)
          )
          const sourceSendState: { changed: { deleted: boolean } | null } = { changed: null }
          let captureStartedAt = 0
          let firstTextMs: number | undefined
          const cap: import("@/lib/ai/agent/execution/capture-types").RunAndCaptureOptions & {
            adapterId?: string
            conversationKey?: string
            inboundFileInputs?: readonly import("@/types/execution/file-handoff").FileHandoffItem[]
            executionRunId?: string
            character?: Character
            onAttempt?: (options: typeof sendOptions) => void
          } = {
            // Connector context for the injected PII gate (`safeSendPrompt`) and
            // its usage telemetry; ignored by the raw capture wrapper.
            adapterId: event.adapterId,
            conversationKey: event.conversationKey,
            executionRunId,
            character,
            onAttempt: (options) => {
              attemptOptions = options
            },
            timeoutMs: CONNECTOR_TURN_TIMEOUT_MS,
            idleTimeoutMs: CONNECTOR_TURN_IDLE_TIMEOUT_MS,
            pauseTimeoutWhileAwaitingPermission: true,
            // ADR-0248: a user's own message is a user-initiated start, so a
            // sandbox its answer needs queues ahead of automation (ADR-0269).
            // A turn the Host raised itself (an automated room turn) or
            // a recovery replay is derived.
            ...(automatedRoomTurnOf(event) === null &&
            event.channelData?.recoveryIntent !== "continue_safely"
              ? { executionOrigin: "person" as const }
              : {}),
            signal: captureSignal,
            // IPC evaluates this under the transcript lock after workspace,
            // middleware and subscription preparation have finished.
            beforeSend: async () => {
              sourceSendState.changed = await sourceChange()
              if (sourceSendState.changed) throw new Error("Inbound source changed before send")
            },
            // ADR-0239: the IM requester is in the thread and answers asks there;
            // a reply into that thread needs no ask at all.
            outboundPolicy: { unattended: false },
            onPermissionRequest: async (request) => {
              await persistCanonicalEvent({
                kind: "permission-request",
                requestId: request.requestId,
                toolName: request.toolName,
                input: request.input,
              })
              const decision = restoredDeniedRequests.has(request.requestId)
                ? { decision: "deny" as const, message: "permission denied by recovered state" }
                : requireAcceptance
                  ? // No human is in the loop at GENERATION time for a drafted
                    // turn — the human reviews the finished product. Asking now
                    // would project an Allow/Deny card into a conversation whose
                    // operator has said the bot does not speak unprompted.
                    {
                      decision: "deny" as const,
                      message: "ask-tier tools are denied while drafting",
                    }
                  : await basePermissionResponder(request)
              await persistCanonicalEvent({
                kind: "permission-resolved",
                requestId: request.requestId,
                behavior: decision.decision === "deny" ? "deny" : "allow",
              })
              return attributeConnectorDecision(executionRunId, request.requestId, decision)
            },
            onSdkSessionId: (sdkSessionId) => {
              const engine = sidecarEngineOfOptions(attemptOptions)
              recoveryAnchor = { ...recoveryAnchor, sdkSessionId }
              recoveryMetadataTail = recoveryMetadataTail
                .catch(() => undefined)
                .then(async () => {
                  // A member's native session is its step's alone: only its
                  // recovery anchor keeps it, for continuing that step.
                  if (!member) await recordSidecarConversation(session.id, engine, sdkSessionId)
                  await runEventJournal.append(
                    executionRunId,
                    semanticRunEvent("resource.changed", {
                      resourceId: `sdk-session:${runSessionId}`,
                      recoveryAnchor,
                    })
                  )
                })
            },
            onEvent: (ev: import("@/lib/ai/agent/execution/capture-types").CaptureStreamEvent) => {
              if (ev.type === "text-delta" && ev.delta && firstTextMs === undefined)
                firstTextMs = Date.now() - captureStartedAt
              const canonical = canonicalEventFromCaptureEvent(ev)
              void runProducer.onCaptureEvent(ev, Date.now()).catch(() => undefined)
              if (canonical) void persistCanonicalEvent(canonical).catch(() => undefined)
            },
            ...(streamsThroughReceiver &&
            typeof targetAdapter?.streamReply === "function" &&
            (targetAdapter.meta.type !== "qq-official" || Boolean(replyStream))
              ? {
                  onPartial: (text: string) => {
                    if (captureSignal.aborted) return
                    const safeText = replyStream
                      ? discloseReplyStreamText(text, twinId)
                      : twinId
                        ? (
                            discloseTwinOutboundSegments([{ type: "text", text }], twinId)
                              .segments[0] as { type: "text"; text: string }
                          ).text
                        : text
                    if (!hasNoLeakingPii(safeText)) {
                      void appendAudit({
                        adapterId: event.adapterId,
                        kind: "adapter.error",
                        at: Date.now(),
                        conversationKey: event.conversationKey,
                        reason: "partial_pii_blocked",
                      }).catch(() => undefined)
                      return
                    }
                    if (replyStream) return replyStream.onPartial(safeText)
                    return previewFrames.offer(safeText)
                  },
                }
              : {}),
          }

          // Authoritative pre-model media authorization check: the bus
          // pre-check runs before session/model/router resolution, so re-check
          // the grant against the actual resolved provider and current time
          // right before turning inbound media into model content.
          const actualProvider = sendOptions.provider ?? "anthropic"
          const effectiveMediaPolicy = resolveMediaModelPolicy({
            adapter: adapterRow,
            override,
            sessionProviderOverride: session.providerOverride,
            adapterDefaultProvider: adapterRow.defaultProvider,
            resolvedProvider: actualProvider,
            now: Date.now(),
          })
          if (
            event.mediaModelPolicy === "allow_cloud_binary" &&
            effectiveMediaPolicy !== "allow_cloud_binary"
          ) {
            for (const seg of event.segments) {
              if (!isMediaSegment(seg)) continue
              await appendAudit({
                adapterId: event.adapterId,
                kind: "inbound.media_model_blocked",
                at: Date.now(),
                conversationKey: event.conversationKey,
                reason: "provider_not_granted",
                fields: {
                  segmentType: seg.type,
                  policy: effectiveMediaPolicy,
                  provider: actualProvider,
                },
              }).catch(() => undefined)
            }
          }
          const promptEvent =
            event.mediaModelPolicy === effectiveMediaPolicy
              ? event
              : { ...event, mediaModelPolicy: effectiveMediaPolicy }
          const inboundPrompt = inboundEventToSendContent(promptEvent)
          // Persist cached inbound original files into SessionAsset so
          // `safeSendPrompt` can stage verified copies into the run's working
          // directory before invoking the agent (Gaps 2 & 3).
          const persistedInboundOriginals = await persistInboundFileOriginals(
            session.id,
            promptEvent
          ).catch(() => ({ items: [], failures: [] }))
          if (persistedInboundOriginals.items.length > 0) {
            cap.inboundFileInputs = persistedInboundOriginals.items
          }
          for (const failure of persistedInboundOriginals.failures) {
            await appendAudit({
              adapterId: event.adapterId,
              kind: "adapter.error",
              at: Date.now(),
              conversationKey: event.conversationKey,
              reason: "inbound_original_staging_failed",
              message: `${failure.name}: ${failure.reason}`,
            }).catch(() => undefined)
          }
          // Quote + unseen group context ride into the model turn. The stored
          // row keeps its clean body — this augments only what the sidecar sees.
          // A member reads the room from its transcript, so only the quote rides
          // its prompt, not the unseen-chatter block.
          const contextSessions =
            event.channel.kind === "private" || member
              ? []
              : (
                  await listSessionsByConversationKey(event.conversationKey).catch(
                    () => [] as ChatSession[]
                  )
                ).slice(0, GROUP_CONTEXT_SESSION_LIMIT)
          const contextIds = [...new Set([session.id, ...contextSessions.map((bound) => bound.id)])]
          const contextRows = await getDb().sessions.bulkGet(contextIds)
          contextGenerations = new Map(
            contextIds.map((id, index) => [id, contextRows[index]?.engineSession?.generation])
          )
          const revisions = new Map<string, string>()
          contextRevisions = revisions
          const rememberContextRows = (rows: readonly StoredMessage[]) => {
            for (const row of rows) revisions.set(row.id, contextRevision(row))
          }
          let contextStored = storedMsg
          const reply = storedMsg.metadata?.replyTo
          if (reply?.messageId) {
            const parent = await getDb().messages.get(reply.messageId)
            if (parent && contextGenerations.has(parent.sessionId)) rememberContextRows([parent])
            const preview =
              parent && contextGenerations.has(parent.sessionId)
                ? parent.metadata?.deletedAt !== undefined
                  ? "[deleted]"
                  : storedMessagePlainText(inboundPartsForReplay(parent.parts))
                : ""
            contextStored = {
              ...storedMsg,
              metadata: { ...storedMsg.metadata, replyTo: { ...reply, preview } },
            }
          }
          const contextualPrompt = await withConversationContext(inboundPrompt, {
            event,
            stored: contextStored,
            contextSessions,
            onContextRowsRead: rememberContextRows,
            consumer: { sessionId: runSessionId, executionRunId: executionIdentity.runId },
          })
          const turnPrompt = member?.step.instruction
            ? member.step.instruction
            : event.channelData?.dispatchIntent === "steer-replay"
              ? buildSteerPayload([
                  { text: event.plainText, blocks: steerBlocksOf(contextualPrompt) },
                ])
              : contextualPrompt
          // A member reads the room from its record, in its prompt where the
          // PII gate walks it with the rest, not from the system prompt.
          const prompt = member ? withRoomRecord(turnPrompt, member.record) : turnPrompt
          let captured: Awaited<ReturnType<RunAndCaptureFn>>
          try {
            const started = await startForCurrentSource(() => {
              // The stable provider identity may come from a recovery anchor.
              // Tool authority belongs only to this Host-created journal attempt.
              bindToolCallRun(
                runSessionId,
                sendOptions.turnId,
                executionRunId,
                executionIdentity.attemptId
              )
              captureStartedAt = Date.now()
              return opts.runAndCapture(runSessionId, prompt, sendOptions, cap)
            })
            if (!started) {
              await runProducer
                .finish("cancelled", Date.now(), "Inbound source changed before dispatch")
                .catch(() => undefined)
              unregisterRunController()
              unregisterLiveSteer?.()
              return { kind: "halted" }
            }
            captured = await started.pending
            void trackInboxEvent("inbound.captured", {
              adapterId: event.adapterId,
              conversationKey: event.conversationKey,
              occurrence: event,
              fields: {
                platform: event.platform,
                captureMs: Date.now() - captureStartedAt,
                firstTextMs,
              },
            })
            if (runController.signal.reason === "execution_run_stopped")
              runController.signal.throwIfAborted()
            await Promise.all([
              canonicalTail.catch(() => undefined),
              recoveryMetadataTail.catch(() => undefined),
            ])
          } catch (err) {
            await replyStream?.cancel()
            await Promise.all([
              canonicalTail.catch(() => undefined),
              recoveryMetadataTail.catch(() => undefined),
            ])
            if (sourceSendState.changed) {
              await runProducer
                .finish("cancelled", Date.now(), "Inbound source changed before dispatch")
                .catch(() => undefined)
              unregisterRunController()
              unregisterLiveSteer?.()
              if (!sourceSendState.changed.deleted)
                await markConnectorInboundJobRecoveryRequired(
                  routeContext.inboundJobId,
                  "source_revised_before_dispatch",
                  { claim: routeContext.claim }
                )
              return { kind: "halted" }
            }
            const pausedByOperator =
              runController.signal.aborted && runController.signal.reason === "execution_run_paused"
            // Every other abort of this run is a person stopping it or taking
            // the conversation over: nothing failed, and nothing is said there.
            // Turning the connection off ends the run the same way, but its
            // message is still unanswered: a person decides whether to start over.
            const adapterNow =
              captureSignal.aborted && !runController.signal.aborted
                ? await getAdapterInstance(event.adapterId).catch(() => undefined)
                : undefined
            const connectionOff =
              runController.signal.reason === CONNECTION_OFF_ERROR ||
              (adapterNow !== undefined && wasOffSince(adapterNow, turnStartedAt))
            const stoppedByOperator =
              runController.signal.aborted && !pausedByOperator && !connectionOff
            const endsQuietly = stoppedByOperator || connectionOff
            if (pausedByOperator) {
              await runEventJournal
                .append(
                  executionRunId,
                  semanticRunEvent(
                    "run.paused",
                    { reason: "paused_by_operator", recoveryAnchor },
                    {
                      sourceEventId: `operator-pause:${executionRunId}:${recoveryAnchor.attemptId}`,
                    }
                  )
                )
                .catch(() => undefined)
              await markConnectorInboundJobRecoveryRequired(
                routeContext.inboundJobId,
                "paused_by_operator",
                { claim: routeContext.claim }
              ).catch(() => undefined)
              if (delegationRunId) {
                await runEventJournal
                  .append(
                    delegationRunId,
                    semanticRunEvent(
                      "run.paused",
                      { reason: "paused_by_operator" },
                      {
                        sourceEventId: `delegation-operator-pause:${executionRunId}:${recoveryAnchor.attemptId}`,
                      }
                    )
                  )
                  .catch(() => undefined)
                const { syncDelegationChildren } = await import("@/lib/execution/delegation-bridge")
                await syncDelegationChildren(delegationRunId).catch(() => undefined)
              }
              if (sendOptions.spanId) {
                endSpan(sendOptions.spanId)
              }
              unregisterRunController()
              unregisterLiveSteer?.()
              return { kind: "halted" }
            }
            // The PII gate (`safeSendPrompt`) throws `PiiGateBlocked` and has
            // ALREADY written the precise `adapter.error / pii_blocked` audit
            // row before throwing. Detect it by name (no heavy import) and skip
            // the generic `ai_run_capture_failed` row so we don't double-audit
            // or mislabel a deliberate PII block as a sidecar failure.
            const isPiiBlocked = err instanceof Error && err.name === "PiiGateBlocked"
            if (!isPiiBlocked && !endsQuietly) {
              await appendAudit({
                adapterId: event.adapterId,
                kind: "adapter.error",
                at: Date.now(),
                conversationKey: event.conversationKey,
                // The reason stays distinct even though the path is now shared:
                // an operator filtering for drafting failures would otherwise
                // lose that signal to the collapse, and "the draft never
                // appeared" is a different report from "the bot did not reply".
                reason: requireAcceptance
                  ? "draft_prepare_capture_failed"
                  : "ai_run_capture_failed",
                message: err instanceof Error ? err.message : String(err),
                fields: { sourceMessageId: storedMsg.id },
              })
            }
            try {
              await runProducer.finish(
                captureSignal.aborted ? "cancelled" : "failed",
                Date.now(),
                stoppedByOperator
                  ? "Stopped by operator"
                  : connectionOff
                    ? "The connection was turned off"
                    : isPiiBlocked
                      ? "Sensitive content was blocked"
                      : "Agent run failed"
              )
            } catch {
              /* best-effort — the original error is what matters */
            }
            if (delegationRunId) {
              const { syncDelegationChildren, maybeSettleDelegation } =
                await import("@/lib/execution/delegation-bridge")
              await syncDelegationChildren(delegationRunId).catch(() => undefined)
              await maybeSettleDelegation(delegationRunId).catch(() => undefined)
            }
            if (endsQuietly) {
              if (sendOptions.spanId) endSpan(sendOptions.spanId)
              unregisterRunController()
              unregisterLiveSteer?.()
              if (connectionOff)
                await markConnectorInboundJobRecoveryRequired(
                  routeContext.inboundJobId,
                  CONNECTION_OFF_ERROR,
                  { claim: routeContext.claim }
                )
              return { kind: "halted" }
            }
            // A capture failure may have stopped mid-run, after tool calls had
            // side effects, so the inbound job must stay eligible for the
            // operator's continue-safely / confirmed-retry controls, which both
            // require `recovery_required`. Left alone, the bus would complete
            // the job as soon as this handler returns. A deliberate PII block
            // and a user cancel are final outcomes, not interrupted work.
            //
            // If that write itself fails, the turn must not return normally:
            // the bus would complete the job and the recovery entry would be
            // lost after all. The cleanup below still runs, and the handler
            // then rejects, which the bus never completes (it parks the job
            // itself, and a stuck `running` row falls to lease-expiry recovery).
            let recoveryMarkFailure: unknown
            if (!isPiiBlocked && !captureSignal.aborted) {
              try {
                await markConnectorInboundJobRecoveryRequired(
                  routeContext.inboundJobId,
                  requireAcceptance ? "draft_prepare_capture_failed" : "ai_run_capture_failed",
                  {
                    error: err instanceof Error ? err.message : String(err),
                    claim: routeContext.claim,
                  }
                )
              } catch (markError) {
                recoveryMarkFailure = markError
              }
            }
            // Surface the failure: the user otherwise gets silence on a sidecar
            // error. With the live card on, the card already reports the failed
            // run in the conversation, so only the proactive channel is added.
            if (liveActivityEnabled || requireAcceptance) {
              notifyImFailure(
                event.conversationKey,
                IM_FAILURE_NOTICE.replyFailed,
                `airun-error:${event.conversationKey}`
              )
            } else {
              await replyImFailure(
                event,
                IM_FAILURE_NOTICE.replyFailed,
                `airun-error:${event.conversationKey}`,
                executionRunId
              )
            }
            // Close the agent-trace root span on a failed capture so it doesn't
            // dangle. Idempotent + no-op when minting was skipped (suppressed).
            if (sendOptions.spanId) {
              endSpan(sendOptions.spanId, {
                errorType: isPiiBlocked ? "pii_blocked" : "ai_run_capture_failed",
                errorMessage: err instanceof Error ? err.message : String(err),
              })
            }
            unregisterRunController()
            unregisterLiveSteer?.()
            if (recoveryMarkFailure !== undefined) throw err
            return { kind: "halted" }
          } finally {
            await Promise.all([replyStream?.captured(), previewFrames.close()])
            approvalController.abort()
            unregisterImElicitation()
            if (member)
              void (opts.closeSession ?? closeSidecarSession)(member.sessionId).catch(
                () => undefined
              )
          }
          unregisterRunController()
          unregisterLiveSteer?.()

          if (canonicalFailure) {
            await replyStream?.cancel()
            await markConnectorInboundJobRecoveryRequired(
              routeContext.inboundJobId,
              "canonical_log_write_failed",
              {
                error:
                  canonicalFailure instanceof Error
                    ? canonicalFailure.message
                    : String(canonicalFailure),
                claim: routeContext.claim,
              }
            )
            await runEventJournal.append(
              executionRunId,
              semanticRunEvent("run.recovery_required", {
                reason: "canonical-log-write-failed",
              })
            )
            if (liveActivityEnabled || requireAcceptance) {
              notifyImFailure(
                event.conversationKey,
                IM_FAILURE_NOTICE.replyFailed,
                `airun-canonical:${event.conversationKey}`
              )
            } else {
              await replyImFailure(
                event,
                IM_FAILURE_NOTICE.replyFailed,
                `airun-canonical:${event.conversationKey}`,
                executionRunId
              )
            }
            return { kind: "halted" }
          }

          if (captured.sdkSessionId && !member) {
            await recordSidecarConversation(
              session.id,
              sidecarEngineOfOptions(attemptOptions),
              captured.sdkSessionId
            ).catch(() => undefined)
          }

          const limitStop = incompleteRunStop(captured.resultSubtype)
          if (limitStop) {
            await appendAudit({
              adapterId: event.adapterId,
              kind: "adapter.error",
              at: Date.now(),
              conversationKey: event.conversationKey,
              reason: "ai_run_stopped_incomplete",
              message: limitStop.summary,
              fields: {
                sourceMessageId: storedMsg.id,
                resultSubtype: captured.resultSubtype,
                stop: limitStop.reason,
              },
            }).catch(() => undefined)
          }

          const settleExecutionRunAndFreeze = async (
            status: "completed" | "failed" | "cancelled",
            summary: string
          ): Promise<void> => {
            let terminalProjectionRecorded = false
            try {
              await runProducer.finish(status, Date.now(), summary)
              terminalProjectionRecorded = true
            } catch {
              /* best-effort — the final reply was already persisted */
            }
            if (delegationRunId) {
              const { syncDelegationChildren, maybeSettleDelegation } =
                await import("@/lib/execution/delegation-bridge")
              await syncDelegationChildren(delegationRunId).catch(() => undefined)
              await maybeSettleDelegation(delegationRunId).catch(() => undefined)
            }
            if (terminalProjectionRecorded && status !== "cancelled") {
              const frozen = await waitForExecutionRunPresentationFreeze(presentedRunId)
              if (!frozen) {
                await appendAudit({
                  adapterId: outboundTarget.adapterId,
                  kind: "adapter.error",
                  at: Date.now(),
                  conversationKey: outboundTarget.conversationKey,
                  reason: "run_projection_freeze_timeout",
                  message: "Execution timeline freeze timed out before the final reply",
                  fields: { runId: executionRunId },
                }).catch(() => undefined)
              }
            }
          }

          // ── Project text + A2UI surfaces into MessageSegment[] ──
          // The captured reply may include any combination of plain text
          // and A2UI surfaces (created via the builtin:a2ui-bridge MCP
          // tools). `assistantReplyToSegments` projects each surface into
          // a {type:"a2ui", surfaceId, content, plainTextMirror} segment
          // and appends the trailing markdown text — adapter serialisers
          // then route a2ui segments through `_shared/a2ui-mapper.ts` per
          // platform (Slack Block Kit / Lark Interactive Card / Telegram
          // InlineKeyboardMarkup / Discord Embed+Components / OneBot
          // basic segments + plainTextMirror).
          const recoveredPrefix = previousRecoveryAnchor?.partialOutput ?? ""
          // A member's reply loses the room's protocol (`<dispatch>`, the stop
          // token) before anyone reads it; the planner reads the raw text.
          const capturedText = member
            ? visibleRoomReplyText(member.step, captured.text)
            : captured.text
          const answerText =
            recoveredPrefix && !capturedText.startsWith(recoveredPrefix)
              ? `${recoveredPrefix}${capturedText}`
              : capturedText
          // The partial answer is still worth delivering, but never as if it
          // were the whole one: the note is the only signal an IM user without
          // the live card gets that the run hit its ceiling. Folded into the
          // answer text rather than sent as its own segment, because the Lark
          // result card takes the last text segment as the answer.
          const recoveredText = limitStop
            ? answerText.trim()
              ? `${answerText}\n\n${limitStop.note}`
              : limitStop.note
            : answerText
          // A member answering through a shared bot leads with its name; one
          // whose own bot carries the reply is already known by it.
          const deliveredText =
            member &&
            voiceNeedsSignature(
              override,
              member.step.character.id,
              outboundTarget.adapterId,
              event.adapterId
            )
              ? signImRoomReply(member.step.character.name, recoveredText)
              : recoveredText
          let outboundSegments: MessageSegment[] = assistantReplyToSegments({
            text: deliveredText,
            a2uiSurfaces: captured.a2uiSurfaces,
            a2uiSurfaceOrder: captured.a2uiSurfaceOrder,
            telemetry: {
              adapterId: outboundTarget.adapterId,
              platform: outboundTarget.deliveryTarget.address.platform,
            },
          })
          const twinDisclosure = twinId
            ? replyStream
              ? discloseReplyStreamSegments(outboundSegments, twinId)
              : discloseTwinOutboundSegments(outboundSegments, twinId)
            : undefined
          if (twinDisclosure) outboundSegments = twinDisclosure.segments
          const idempotencyKey = `airun:${captured.messageId}`
          // ── Reply quoting (ADR-0009) ──
          // In group / thread scopes, quote the triggering message so a busy
          // channel can tell which message the bot is answering. Only when the
          // reply goes back through the RECEIVING conversation (a respond-via
          // sibling posts into a conversation where `event.messageId` does not
          // exist), the platform declares `send.reply`, and neither the
          // conversation override nor the bot default opted out. Private chats
          // never quote — there is a single interlocutor.
          const quoteReply =
            event.canReplyToMessage !== false &&
            streamsThroughReceiver &&
            event.channel.kind !== "private" &&
            hasEffectiveCapability(
              effectiveCapabilitiesForRow(adapterRow, { scopeKind: event.channel.kind }),
              "send.reply"
            ) &&
            (override?.replyQuoting ?? adapterRow.replyQuoting ?? true)
          const outboundRequest = {
            conversationRef: outboundTarget.conversationRef,
            deliveryTarget: outboundTarget.deliveryTarget,
            segments: outboundSegments,
            ...(quoteReply ? { replyTo: { messageId: event.messageId } } : {}),
            metadata: {
              idempotencyKey,
              ...(replyStream ? { streamKey: replyStream.streamKey } : {}),
              sourceMessageId: storedMsg.id,
              ...(twinDisclosure ? { provenance: twinDisclosure.provenance } : {}),
            },
          }
          // ── The one place acceptance changes anything ──
          //
          // The person may have changed the conversation while the turn ran.
          // What counts is what is in force now: a conversation they took over
          // gets the finished answer as a draft, and so does one whose settings
          // cannot be read. A muted one gets nothing. The outbound runner asks
          // once more before the answer leaves the queue.
          const latestPolicy = await readConversationReplyPolicy(
            event.adapterId,
            event.conversationKey
          ).catch(() => undefined)
          const latestPermission = latestPolicy?.permission ?? "hold"
          if (latestPolicy?.suppression.muted && latestPermission !== "none") {
            const { mutedScope } = latestPolicy.suppression
            if (!runController.signal.aborted) {
              runController.abort("conversation_mode_tightened")
            }
            await settleExecutionRunAndFreeze("cancelled", "Suppressed before delivery")
            await appendAudit({
              adapterId: event.adapterId,
              kind: suppressedReasonToAuditKind("muted"),
              at: Date.now(),
              conversationKey: event.conversationKey,
              reason: "muted",
              fields: {
                sourceMessageId: storedMsg.id,
                ...(mutedScope ? { mutedScope } : {}),
              },
            })
            return { kind: "halted" }
          }
          const takenOver = !requireAcceptance && latestPermission !== "send"
          if (takenOver && !runController.signal.aborted) {
            runController.abort("conversation_mode_tightened")
          }
          const effectiveRequireAcceptance = requireAcceptance || takenOver

          // Canonical member history survives an outbound privacy withhold.
          // Its readers still pass through the 2B history projection.
          if (member)
            await recordImRoomMemberReply(member, recoveredText, captured.text, executionRunId)
          // The turn is finished and identical either way; what differs is
          // whether its product ships or waits for a human. That is why `draft`
          // stopped being a route: routing it separately meant deciding WHO runs
          // the turn from a flag about WHO signs off on it.
          const capturedDeliverables = captured.deliverables ?? []
          if (effectiveRequireAcceptance) {
            const deliverableSegments = capturedDeliverables.map(deliverableToFileSegment)
            const draftSegments: MessageSegment[] =
              outboundSegments.length || deliverableSegments.length
                ? [...outboundSegments, ...deliverableSegments]
                : [{ type: "text", text: deliveredText }]
            const draft = await holdReplyAsDraft({
              adapter: targetAdapter,
              conversationKey: event.conversationKey,
              sessionId: session.id,
              personalContext: { sessionId: session.id, executionRunId },
              sourceMessageId: storedMsg.id,
              request: { ...outboundRequest, segments: draftSegments },
            })
            if (!draft) {
              await settleExecutionRunAndFreeze("cancelled", "Draft withheld by personal sink")
              return { kind: "halted" }
            }
            await settleExecutionRunAndFreeze(
              limitStop ? "failed" : "completed",
              limitStop?.summary ?? "Draft prepared"
            )
            await appendAudit({
              adapterId: event.adapterId,
              kind: "draft.prepared",
              at: Date.now(),
              conversationKey: event.conversationKey,
              ...(takenOver ? { reason: CONVERSATION_TAKEN_OVER } : {}),
              fields: {
                draftId: draft.id,
                sourceMessageId: storedMsg.id,
                assistantMessageId: captured.messageId,
                // Recorded because the old branch could not: a draft now names
                // the target that produced it, so "the team was bound and the
                // draft came from one character anyway" is auditable rather than
                // invisible.
                ...(effectiveTeamId ? { teamId: effectiveTeamId } : {}),
                ...(effectiveWorkflowId ? { workflowId: effectiveWorkflowId } : {}),
              },
            })
            return {
              kind: "delivered",
              text: captured.text,
              messageId: captured.messageId,
              executionRunId,
            }
          }

          // ── Vendor-drawn final answer ──
          // A vendor may ship the completed answer as its own cards (Lark's
          // result card). The transform runs AFTER the draft branch, so an
          // acceptance draft always keeps the raw generated segments.
          const finalGroups = connectorVendor(outboundTarget.deliveryTarget.address.platform)?.reply
            ?.finalGroups
          let vendorGroups: MessageSegment[][] | undefined
          const { hasNoLeakingPiiDeep } = await import("@cognia/redact")
          if (finalGroups && hasNoLeakingPiiDeep(outboundSegments)) {
            const presentationAdapter =
              outboundTarget.adapterId === adapterRow.id
                ? adapterRow
                : await getAdapterInstance(outboundTarget.adapterId)
            vendorGroups = await finalGroups(outboundSegments, {
              presentationAdapter,
              receivingAdapter: adapterRow,
              runId: executionRunId,
              status: limitStop ? "interrupted" : "done",
              // The quote stands in for the platform reply-quote only when
              // quoting is off; a private chat never needs it.
              quote: !quoteReply && event.channel.kind !== "private" ? event.plainText : undefined,
              elapsedMs: Date.now() - turnStartedAt,
              privateChat: event.channel.kind === "private",
              initiator: event.sender.remoteUserId,
              conversationKey: outboundTarget.conversationKey,
              locale: runLocale,
              fallbackAnswer: deliveredText,
            })
          }

          // Enqueue the final reply (atomically via `enqueueGovernedMany`
          // for multi-part vendor groups) BEFORE marking the run/delegation
          // `completed`. If enqueue fails, mark the run `failed` and rethrow so
          // the inbound job remains recoverable and no completed lie is persisted.
          const replyOptions = {
            executionContext: { sessionId: session.id, executionRunId },
            slaReply: { conversationKey: event.conversationKey, messageId: event.messageId },
          }
          const finishesPreview = previewGate.begun() ? { finishesPreview: true as const } : {}
          const aiReply = {
            adapterId: event.adapterId,
            conversationKey: event.conversationKey,
            sessionId: session.id,
          }
          try {
            if (vendorGroups || capturedDeliverables.length > 0) {
              const baseReplyGroups = vendorGroups ?? [outboundSegments]
              const atomicGroups =
                capturedDeliverables.length > 0
                  ? buildOutboundDeliverableGroups({
                      baseIdempotencyKey: idempotencyKey,
                      replyGroups: baseReplyGroups,
                      deliverables: capturedDeliverables,
                    })
                  : baseReplyGroups.map((group, index) => ({
                      segments: group,
                      idempotencyKey:
                        baseReplyGroups.length > 1
                          ? `${idempotencyKey}:part:${index}`
                          : idempotencyKey,
                      isDeliverable: false,
                    }))
              const queuedInputs = atomicGroups.map((group, index) => ({
                personalContext: { sessionId: session.id, executionRunId },
                adapterId: outboundTarget.adapterId,
                conversationKey: outboundTarget.conversationKey,
                request: {
                  conversationRef: outboundRequest.conversationRef,
                  deliveryTarget: outboundRequest.deliveryTarget,
                  segments: group.segments,
                  // The reply anchor rides on the first message of the turn.
                  ...(index === 0 && quoteReply ? { replyTo: { messageId: event.messageId } } : {}),
                  metadata: {
                    ...outboundRequest.metadata,
                    // Multi-part turns and deliverables need distinct keys —
                    // each deliverable becomes its own single-POST outbound job
                    // so non-idempotent platforms (Telegram) never mix multiple
                    // HTTP calls inside one retryable job.
                    idempotencyKey: group.idempotencyKey,
                    // Card-bearing groups carry the terminal-card marker the
                    // `onConnectorOutbound` hook exposes as `resultCard`.
                    ...(group.segments.some((segment) => segment.type === "card")
                      ? {
                          resultCard: {
                            runId: executionRunId,
                            status: limitStop ? ("interrupted" as const) : ("done" as const),
                            sourceMessageId: storedMsg.id,
                          },
                        }
                      : {}),
                  },
                },
                source: "ai-run" as const,
                aiReply,
                ...(index === 0 && !group.isDeliverable ? finishesPreview : {}),
                authorization: {
                  kind: "origin-reply" as const,
                  inboundConversationKey: event.conversationKey,
                },
              }))
              await enqueueGovernedMany(queuedInputs, replyOptions)
              if (!vendorGroups) replyStream?.handoff()
            } else {
              await enqueueOutbound(
                {
                  personalContext: { sessionId: session.id, executionRunId },
                  adapterId: outboundTarget.adapterId,
                  conversationKey: outboundTarget.conversationKey,
                  request: outboundRequest,
                  source: "ai-run",
                  aiReply,
                  ...finishesPreview,
                  // The respond-via target is the same chat through a sibling bot.
                  authorization: {
                    kind: "origin-reply",
                    inboundConversationKey: event.conversationKey,
                  },
                },
                replyOptions
              )
              replyStream?.handoff()
            }
          } catch (enqueueError) {
            await replyStream?.cancel()
            await settleExecutionRunAndFreeze("failed", "Final reply enqueue failed")
            throw enqueueError
          }

          await settleExecutionRunAndFreeze(
            limitStop ? "failed" : "completed",
            limitStop?.summary ?? "Response ready"
          )

          await appendAudit({
            adapterId: event.adapterId,
            kind: "outbound.ai_run_enqueued",
            at: Date.now(),
            conversationKey: event.conversationKey,
            idempotencyKey,
            message: captured.messageId,
            fields: {
              assistantMessageId: captured.messageId,
              sourceMessageId: storedMsg.id,
              ...(outboundTarget.adapterId !== event.adapterId
                ? { respondViaAdapterId: outboundTarget.adapterId }
                : {}),
            },
          })

          // Close the agent-trace root span with the turn's token usage + cost.
          // The inbound path routes through `safeSendPrompt`, which — ONLY when a
          // provider override is configured (`sendOptions.provider`) — records a
          // `recordProviderOutcome` child span under this same root that already
          // carries the LLM cost/usage. To avoid double-booking, the root span
          // owns the accounting only when there is NO provider child span; with a
          // provider set it closes with metadata alone. No-op when minting was
          // skipped (suppressed turns).
          if (sendOptions.spanId) {
            const u = captured.usage
            const ownsAccounting = !attemptOptions.provider
            endSpan(sendOptions.spanId, {
              responseModel: attemptOptions.model,
              ...(ownsAccounting && typeof u?.totalCostUsd === "number"
                ? { costUsdEstimate: u.totalCostUsd }
                : {}),
              ...(ownsAccounting && u
                ? {
                    usage: {
                      inputTokens: u.inputTokens ?? 0,
                      outputTokens: u.outputTokens ?? 0,
                      cacheCreationTokens: u.cacheCreationInputTokens ?? 0,
                      cacheReadTokens: u.cacheReadInputTokens ?? 0,
                    },
                  }
                : {}),
              metadata: { assistantMessageId: captured.messageId },
            })
          }
          return {
            kind: "delivered",
            text: captured.text,
            messageId: captured.messageId,
            executionRunId,
          }
        }

        if (!roomTeam) {
          await runDirectReply(null).finally(cancelUnstartedReply)
          break
        }

        // ── The room's turn ──
        // `ImRoomTurn` decides who speaks, in order, from the same functions
        // `RoomRunner` uses; each member's reply runs through the reply path
        // above. A step a replay of this message already answered is fed back
        // from its stored row instead of running again.
        const roomSettings = resolveRoomSettings(session)
        const turnInput = {
          team: roomTeam.team,
          characters: roomTeam.characters,
          userText: event.plainText,
          messages: await readImRoomMessages(session.id),
          mutedMemberIds: roomSettings.mutedMemberIds,
          ...(owedTo?.length ? { targetMemberIds: owedTo } : {}),
        }
        const primaryRouting = primaryRoutingOf(turnInput)
        const primary = primaryRouting
          ? await selectPrimaryResponder({
              client: buildUtilityLlmClient({
                session,
                appSettings: await getSettings().catch(() => undefined),
                featureId: "team-primary-router",
              }),
              userText: event.plainText,
              members: primaryRouting.candidates,
              memberByCharId: new Map(
                roomTeam.team.members.map((slot) => [slot.characterId, slot] as const)
              ),
              sticky: primaryRouting.sticky,
            }).catch(() => undefined)
          : undefined
        const roomTurn = new ImRoomTurn({
          ...turnInput,
          ...(primary ? { primaryCharacterId: primary.id } : {}),
          now: Date.now,
        })
        const protection = await connectorInjectionProtection(event.adapterId)
        const memberCeilings = new Map<string, AgentPermissionCeiling>()
        let stepsRun = 0
        let halted = false
        for (let step = roomTurn.next(); step; step = roomTurn.next()) {
          const roomRows = await readImRoomMessages(session.id)
          const answered = deliveredImRoomStep(roomRows, storedMsg.id, step)
          if (answered) {
            roomTurn.record(step, storedReplyText(answered))
            continue
          }
          let memberCeiling = memberCeilings.get(step.character.id)
          if (!memberCeiling) {
            memberCeiling = await ceilingFor(step.character)
            memberCeilings.set(step.character.id, memberCeiling)
          }
          const memberSessionId = imRoomMemberSessionId(
            session.id,
            step.character.id,
            `${storedMsg.id}.${step.stepKey}`
          )
          // The member may hand work to a Squad while it speaks (ADR-0252):
          // the conversation's own Squad stands in when it names none,
          // and a conversation whose replies wait for sign-off waits for a
          // user on the hand-off too.
          const handoff = openImRoomHandoffStep({
            roomId: session.id,
            characterId: step.character.id,
            memberSessionId,
            ...(effectiveTeamId ? { defaultSquadId: effectiveTeamId } : {}),
            autoAllowed: !requireAcceptance,
          })
          let outcome: DirectReplyOutcome
          try {
            outcome = await runDirectReply({
              step,
              roomSessionId: session.id,
              sourceMessageId: storedMsg.id,
              sessionId: memberSessionId,
              ...buildImRoomMemberSection({
                step,
                team: roomTeam.team,
                characters: roomTeam.characters,
                messages: roomRows,
                scratchpad: session.scratchpad,
                instructions: roomSettings.instructions,
                protection,
              }),
              permissionCeiling: memberCeiling,
              handoff,
            }).finally(cancelUnstartedReply)
          } finally {
            handoff.close()
          }
          stepsRun += 1
          // The reply path already said what went wrong and, where the work
          // can be continued, parked the inbound job: the room stops there.
          if (outcome.kind === "halted") {
            halted = true
            break
          }
          roomTurn.record(step, outcome.text)
          // Asked again after each member: once a person answers here, the rest
          // of the room stays quiet, and so does the group about its proposals.
          const allowed = await readConversationReplyPolicy(event.adapterId, event.conversationKey)
            .then((policy) => policy.permission)
            .catch((): ReplyPermission => "hold")
          if (allowed === "none") {
            halted = true
            break
          }
          // The group answers what the member proposed on a card of its own.
          // Where replies wait for sign-off, the operator answers on the
          // desktop card instead, next to the draft.
          if (!requireAcceptance && allowed === "send") {
            await postImRoomHandoffCards({
              event,
              roomId: session.id,
              proposer: step.character,
              executionRunId: outcome.executionRunId,
              calls: handoff.calls(),
            })
          }
        }
        const roomEnd = halted ? null : roomTurn.end
        await appendAudit({
          adapterId: event.adapterId,
          kind: "room.turn",
          at: Date.now(),
          conversationKey: event.conversationKey,
          fields: {
            characterTeamId: roomTeamId,
            sourceMessageId: storedMsg.id,
            steps: stepsRun,
            end: roomEnd?.kind ?? "halted",
            ...(roomEnd?.kind === "held" ? { held: roomEnd.reason } : {}),
            ...(roomEnd?.kind === "done" && roomEnd.autoStop ? { stop: roomEnd.autoStop } : {}),
          },
        })
        // A supervisor team without its supervisor is a configuration the
        // group cannot see; silence would read as the bot ignoring it.
        if (roomEnd?.kind === "no-supervisor") {
          if (requireAcceptance) {
            notifyImFailure(
              event.conversationKey,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
          } else {
            await replyImFailure(
              event,
              IM_FAILURE_NOTICE.dispatchFailed,
              `dispatch-error:${event.conversationKey}`
            )
          }
        }
        break
      }

      case "manual-store":
      case "store-only":
        // StoredMessage already inserted; nothing more to do.
        break
    }
  }
}
