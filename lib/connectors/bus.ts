/**
 * ConnectorBus singleton — central inbound/outbound IM connector dispatcher.
 *
 * Manages active platform adapter registrations, inbound/outbound fan-in and
 * fan-out, and the `dispatchInbound` pipeline:
 *   1. Deduplication (inbound ledger)
 *   2. Adapter instance lookup
 *   3. Conversation override lookup
 *   4. Character lookup (optional)
 *   5. Three-layer binding resolution
 *   6. Policy evaluation
 *   7. Mode routing
 *   8. Policy state bookkeeping
 *   9. Audit logging
 *  10. Route-handler callback (registered by the connector runtime bootstrap)
 */

import { meetPermissionMode } from "@cognia/agent-contracts/permission-lattice"
import type { AdapterSendOptions } from "@cognia/plugin-contract/types/connectors/adapter"
import * as personalSinkHost from "@/lib/execution/personal-sink"
import { connectorRequester, recordAbsorbedRequester } from "@/lib/execution/acting-authority"
import { bootReplayAllowed, heldAsLeftOver, whenBootReplayAllowed } from "@/lib/runtime/boot-replay"
import { waitForConversationAutomation } from "./automation-control"
import {
  captureSystemDeliveryContext,
  listeningWorkflowTriggers,
  systemEventAuditFields,
  systemTargetDeliveredByUs,
  capturedSystemAuditKind,
} from "./event-context"
import { validateOutboundFeatures } from "./outbound-features"
import { settleApprovalCard, type ApprovalCardState } from "./hitl/approval-card-state"

import type {
  ConnectorCallbackEvent,
  NormalizedInboundEvent,
  PlatformAdapter,
  OutboundRequest,
  OutboundResult,
  AttachmentDescriptor,
  AdapterAttachmentRef,
  HistoryFetchOpts,
  StreamReplyRequest,
  A2UICapabilityMatrix,
  ForwardMessageInput,
  ReadReceipt,
  UrgentChannel,
} from "@cognia/plugin-contract/types/connectors/index"
import type { PlatformSkillCapability } from "@cognia/plugin-contract/types/connectors/skill-capability"
import type { ConnectorCallbackDecision } from "@cognia/plugin-contract/types/connectors/interaction"
import type { StoredMessage } from "@cognia/agent-config-types"
import type {
  ConversationOverrideRow,
  AdapterInstanceRow,
  ConnectorInboundJobRow,
} from "@/lib/db/connector-types"
import { getAdapterInstance, listAdapterInstancesByType } from "@/lib/db/adapter-instances"
import { CONNECTION_OFF_ERROR, KEPT_AS_RECORD_ERROR } from "@/lib/db/outbound-jobs"
import { readForResolution, setStatus, setSlaDue } from "@/lib/db/conversation-overrides"
import { computeDueAt } from "@/lib/connectors/sla"
import { findSessionByConversationKey, findActiveSessionForConversation } from "./session-bindings"
import { resolveImHostCapabilities, restrictQueuedImPermissions } from "./permission-resolve"
import { upsertIdentity } from "@/lib/db/platform-identities"
import { resolveCharacterById } from "@/lib/db/characters"
import {
  captureDatabaseScope,
  getDb,
  activeDatabaseSignal,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"
import { reportGovernanceProjectionFailure } from "@/lib/db/governance-ledger"
import {
  isRecordedInbound,
  recordAndCheckInbound,
  recordCallbackSettled,
  recordCallbackStarted,
  recordedCallback,
} from "./dedup"
import { recordDelivery, wasDeliveredByUs } from "./delivered-messages"
import { isReactionSystemEvent, recordInboundReaction } from "@/lib/connectors/reactions-inbound"
import { resolveCallbackBinding } from "./adapters/_shared/a2ui-mapper"
import { projectInboundToA2UI } from "./adapters/_shared/inbound-a2ui-dispatch"
import {
  inboundEventToStoredParts,
  inboundEventFromStoredMessage,
  inboundPartsForReplay,
  isReadBackMessage,
} from "@/lib/db/inbound-stored-parts"
import {
  inboundEditRevision,
  isNewerInboundEdit,
  mutationConversationMatches,
  inboundEditBase,
  isAuthorizedInboundEdit,
  withPendingInboundEdit,
  type InboundEditRevision,
} from "./inbound-revision"
import { arrivedAt, offPeriodHold, type OffPeriodHold } from "./off-period"
import {
  invalidateTranscriptRuntime,
  withTranscriptRuntimeLock,
} from "@/lib/chat/transcript/revision-events"
import { appendAudit } from "./audit"
import { runInboundOcr, hasOcrableInboundImage } from "./inbound-ocr"
import { hasTranscribableInboundVoice, runInboundVoiceTranscription } from "./inbound-voice"
import {
  evaluatePolicy,
  rateBucketKey,
  senderTriggerRefusal,
  type PolicyEvalState,
} from "./policy-eval"
import { conversationCharacterId, resolveBinding, type ResolvedBinding } from "./policy-resolve"
import { routeInboundFromComposition, toRouteDecision, type RouteDecision } from "./mode-router"
import { resolveImEffectiveConfig } from "./effective-config"
import { narrowAutonomy } from "@cognia/agent-config-types/agent-composition"
import { recordConnectorRouteGovernance } from "@/lib/governance/producers/connector"
import {
  ensureTriggerSubscriptions,
  findMatchingWorkflows,
  triggerKey,
} from "@/lib/workflow/runtime/trigger-subscriptions"
import { trackInboxEvent } from "@/lib/telemetry/inbox-events"
import { loadPort } from "@/lib/modules/ports"
import type { BotConnectorInboundResult } from "@/types/modules/ports/bot-dispatch"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { maybeHandleHelpCommand, maybeSendWelcome } from "./help/help-dispatch"
import { maybeHandleControlCommand } from "./commands/dispatch"
import {
  FOLLOW_UP_CONTROL_RECOVERY_REASON,
  LarkFollowUpControlDispatchError,
  maybeHandleRunControlFollowUp,
} from "./follow-up-control"
import { parseControlCommand, isSafetyControlCommand } from "./commands/parse"
import { parseConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { inspectConnectorEvent, inspectConnectorText } from "./content-safety"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  segmentsToPlainText,
  type MessageSegment,
} from "@cognia/plugin-contract/types/connectors/segment"
import {
  claimConnectorInboundJob,
  markConnectorInboundJobKeptWhileOff,
  releaseConnectorInboundJob,
  latestConversationInboundJob,
  listPendingConnectorInboundJobs,
  bindConnectorInboundJobExecutionRun,
  completeConnectorInboundJob,
  acceptConnectorAutomationFanOut,
  settleConnectorAutomationFanOut,
  beginConnectorAutomationHandOff,
  deferConnectorAutomationFanOut,
  type ConnectorAutomationHandOff,
  listPendingConnectorAutomationFanOuts,
  workflowTriggersOwedBefore,
  INBOUND_HISTORY_RETENTION_MS,
  ensureConnectorInboundJob,
  listRecoverableConnectorInboundJobs,
  conversationInboundJobs,
  markConnectorInboundJobHistoryOnly,
  markConnectorInboundJobRecoveryRequired,
  recoverStaleConnectorInboundJobs,
  stampConnectorInboundJobPrincipal,
  updateConnectorInboundJobPayload,
  recordConnectorInboundRecall,
  findConnectorInboundMutation,
  recordConnectorInboundEdit,
  recordTelegramAlbumEdit,
  listConnectorInboundMutationJobs,
  acknowledgeConnectorInboundMutation,
} from "@/lib/db/connector-inbound-jobs"
import {
  admitConversationEvent,
  isPrivateConversation,
  resolveInboundActivationPolicy,
} from "./conversation-admission"
import {
  evaluateGroupAutoSpeak,
  groupAutoSpeakRetentionMs,
  recordGroupAutoSpeak,
  type GroupAutoSpeakJudge,
  type GroupAutoSpeakState,
} from "./group-auto-speak"
import {
  automatedRoomTurnOf,
  buildAutomatedRoomTurnEvent,
  claimsAutomatedRoomTurn,
  type AutomatedRoomTurnInput,
} from "./room/automated-room-turn"
import { classifySiblingSender, type SiblingClassification } from "./sibling-bots"
import {
  findRespondViaEcho,
  personaVoiceRoomOf,
  type PersonaVoiceDeps,
  type RespondViaEchoDeps,
} from "./room/persona-voices"
import { applyMediaModelGate, resolveMediaModelPolicy } from "./media-model-gate"
import { consumeSiblingInterplayBudget, DEFAULT_BOT_INTERPLAY_BUDGET } from "./at-gate"
import { observeUnmentionedDeliveryProbe } from "./at-gate"
import {
  connectorOccurrenceKey,
  deliveryTargetFromEvent,
  isConnectorSystemEventKind,
} from "@cognia/plugin-contract/types/connectors/event"
import {
  refreshConnectorConversationDeliveryTarget,
  stampConnectorConversationPrincipal,
} from "@/lib/db/connector-conversation-state"
import { getActiveRuntimeAccountId, type PrincipalResolution } from "./principal/resolve"
import { connectorVendor } from "./vendor-contribution"
import { recordConnectorMetric } from "./metrics"
import {
  SKILL_INVOKE_PREFIX,
  SKILL_CANCEL_PREFIX,
} from "@/lib/ai/agent/execution/hitl/callback-prefixes"
import {
  authorizeConnectorCallback,
  isSchedulerSkillConfirmation,
  notifyCallbackDenied,
  notifyClickUnfinished,
  notifyRunControlRejected,
  resolveHostRunControlBinding,
  resolveLarkCallbackConversation,
  type UnfinishedClick,
} from "./callback-authorization"
import { safeStableActivityId } from "@/lib/execution/run-activity"
import { invalidatePersistSnapshot, stampSessionLastMessage } from "@/lib/db/messages"
import { assertLocalMutationAllowed } from "@/lib/collab/shared-session-access"

function callbackActorKey(event: ConnectorCallbackEvent): string {
  return JSON.stringify([
    event.triggerId,
    event.originatingMessageId,
    event.user?.remoteUserId ?? event.user?.id ?? "",
  ])
}

async function auditDuplicateCallback(event: ConnectorCallbackEvent): Promise<void> {
  await appendAudit({
    adapterId: event.adapterId,
    kind: "callback.deduped",
    at: Date.now(),
    conversationKey: event.conversationKey,
    reason: "callback:duplicate",
    message: `triggerId=${event.triggerId}`,
    fields: { actionType: event.actionType },
  })
}

function inboundTenant(event: NormalizedInboundEvent): string | undefined {
  return (event.channelData?.identityScope as { tenantKey?: string } | undefined)?.tenantKey
}

export interface BusInboundHandler {
  (event: NormalizedInboundEvent): Promise<void>
}

export interface RouteHandlerContext {
  inboundJobId: string
  /** Active lease fence for this turn attempt (L04). */
  claim?: import("@/lib/db/connector-inbound-jobs").ConnectorInboundJobClaimFence
  acceptedPolicy?: {
    adapter: AdapterInstanceRow
    override: ConversationOverrideRow | null
    resolved: ResolvedBinding
  }
  bindExecutionRun(executionRunId: string): Promise<void>
  markRecoveryRequired?(
    reason: string,
    options?: { error?: string; now?: number }
  ): Promise<boolean>
}

export interface LiveSteerResult {
  activeRun: boolean
  accepted: boolean
  executionRunId?: string
}

export type LiveSteerHandler = (event: NormalizedInboundEvent) => Promise<LiveSteerResult>

/**
 * Called by the runtime to handle the final routing decision.
 *
 * `override` and `adapterRow` are the rows the bus already fetched in
 * `dispatchInboundFull` (Steps 2 & 3). They are passed through so the
 * runtime's ai-run path doesn't re-read the same immutable rows from Dexie —
 * `adapterRow` is guaranteed non-null (the bus returns early on a missing
 * adapter instance), `override` is null when the conversation has none.
 */
export type RouteHandler = (
  event: NormalizedInboundEvent,
  decision: RouteDecision,
  resolved: ResolvedBinding,
  override: ConversationOverrideRow | null,
  adapterRow: AdapterInstanceRow,
  context: RouteHandlerContext
) => void | Promise<void>

/**
 * Called when a connector-side inbound callback (Slack block_actions /
 * Lark interactive card / Telegram callback_query / Discord component
 * interaction) lands and has passed dedup + binding lookup. Wired by
 * the connector runtime to the A2UI bridge MCP server's
 * `a2ui_handle_connector_action` tool, which injects an A2UI ActionEvent
 * onto the matching surface so the assistant's next turn sees the
 * interaction as if it had fired inside the renderer.
 *
 * `boundConversationKey` is whatever the connectorCallbackBindings row
 * resolved to — null when no binding exists (the callback's
 * `conversationKey` is the only hint). Handler decides whether to drop
 * orphan callbacks or treat them as raw action events.
 *
 * The handler calls `onStart` right before it does anything that must not
 * happen twice, and stops when that rejects: from then on the click is spent.
 * It resolves with why the click did not come to an end, if it did not.
 */
export type CallbackHandler = (
  event: ConnectorCallbackEvent,
  boundConversationKey: string | null,
  onStart: () => Promise<void>
) => void | Promise<UnfinishedClick | void>

/**
 * Retention window for the per-conversation last-bot-reply timestamp used by
 * the `cooldown-after-bot-reply` blocker. Entries older than this are pruned on
 * write. 10 minutes comfortably exceeds any realistic cooldown (the default is
 * 3 s) while keeping the map bounded across long-lived sessions.
 */
const BOT_REPLY_RETENTION_MS = 10 * 60_000

/**
 * Sliding window the `rate-limit` blocker evaluates over
 * (`policy-eval.ts:checkBlocker`). The per-user/channel buckets are pruned to
 * this window on every write so `policyState.recentByUserAndChannel` stays
 * bounded across long-lived sessions.
 */
const RATE_BUCKET_WINDOW_MS = 60_000

/**
 * Max queued-or-running route-handler turns per conversation. A conversation
 * whose turns cannot drain (wedged handler, message flood) drops further
 * inbound turns with an `adapter.error` / `turn_queue_overflow` audit instead
 * of queueing unboundedly.
 */
const MAX_TURN_QUEUE_DEPTH = 100
/** Unanswered messages one conversation may leave with the operator before the rest stay history. */
const MAX_PARKED_OVERFLOW = 20

/**
 * What the chat is told about a message that got no turn. Sending it again is
 * the wrong advice when something else already acts on it, or when it can be
 * answered as it is.
 */
function turnOverflowNotice(message: { recoverable: boolean; automations: boolean }): string {
  const zh = ["当前会话排队的请求已达上限，AI 没有回复这条消息。"]
  const en = [
    "Too many requests are waiting in this conversation, so the AI did not answer this message.",
  ]
  if (message.recoverable) {
    zh.push("消息已保留，管理员可以在收件箱里让 AI 重新处理。")
    en.push("It is kept: an operator can have it answered from the inbox.")
  }
  if (message.automations) {
    zh.push("订阅了本会话的自动化仍会收到它，重发会让它们再执行一次。")
    en.push(
      "Automations that follow this conversation still receive it; sending it again would run them twice."
    )
  } else if (!message.recoverable) {
    zh.push("请等前面的请求完成后再发一次。")
    en.push("Please send it again once the earlier ones are done.")
  }
  return `${zh.join("")} / ${en.join(" ")}`
}
/** How soon, and how late, a Bot that was not ready is offered a message again. */
const BOT_RETRY_MIN_MS = 5_000
const BOT_RETRY_MAX_MS = 5 * 60_000

/**
 * How long after each failure a workflow is started again for a message. After
 * the last one a person is asked, and the conversation's later messages, which
 * waited so the workflow gets them in order, go on.
 */
const WORKFLOW_RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000]

/** From when a receipt counts as held: a person's decision is newer than the message. */
function observersOwedSince(receipt: NonNullable<ConnectorInboundJobRow["automationFanOut"]>) {
  return receipt.decidedAt ?? receipt.acceptedAt
}

/** A recorded message, and the connection it came through. */
interface OwedMessage {
  id: string
  adapter: AdapterInstanceRow | undefined
}

/** What starting a message's workflows left to do. */
interface WorkflowStarts {
  /** By `triggerKey`: how often starting it has failed, `0` for one waiting its turn. */
  owed: Record<string, number>
  /** Given up on, by `triggerKey`, with the workflow's id. */
  failed: Record<string, string>
}

/**
 * The fan-out queue a record waits in. Gestures have their own: they never
 * wait for a message's workflow, nor a message for theirs.
 */
function automationLane(job: ConnectorInboundJobRow): string {
  return job.event.kind === "system" ? `${job.conversationKey}\u0000system` : job.conversationKey
}

const MAX_PREPARING_CONVERSATIONS = 64
const MAX_PREPARING_PER_ADAPTER = 16
const TURN_OVERFLOW_NOTICE_COOLDOWN_MS = 60_000
const INBOUND_JOB_LEASE_MS = 20 * 60_000
/** A failed claim is retried here, inside the conversation's own turn, so nothing overtakes it. */
const CLAIM_RETRY_DELAYS_MS = [250, 1_000, 3_000]
const STRANDED_RETRY_MIN_MS = 5_000
const STRANDED_RETRY_MAX_MS = 5 * 60_000

/** When an operator told an interrupted job to run, if one did. */
function operatorDecidedAt(job: ConnectorInboundJobRow): number | undefined {
  return job.recoveryReason === "operator_retry_from_start" ||
    job.recoveryReason === "operator_continue_at_safe_boundary"
    ? job.updatedAt
    : undefined
}

/** Work left by an earlier run waits for the boot gate, unless an operator decided it since. */
function isHeldInboundJob(job: ConnectorInboundJobRow): boolean {
  return heldAsLeftOver(operatorDecidedAt(job) ?? job.createdAt)
}

/** Whether a message belongs to a time its connection was off, unless an operator decided it since. */
function messageOffHold(
  adapterRow: AdapterInstanceRow,
  job: ConnectorInboundJobRow
): OffPeriodHold | undefined {
  return offPeriodHold(adapterRow, operatorDecidedAt(job) ?? arrivedAt(job))
}

/** Changes whenever the sender edits or recalls the message. */
function inboundMutationVersion(mutation: ConnectorInboundJobRow | undefined): string {
  return mutation ? `${mutation.id}:${mutation.mutationRevision ?? 0}` : ""
}

/** What the persona-voice hold reads (`lib/connectors/room/persona-voices.ts`). */
const PERSONA_VOICE_DEPS: PersonaVoiceDeps = {
  listAdapters: listAdapterInstancesByType,
  readOverride: (conversationKey) => readForResolution(conversationKey),
}

/** What the respond-via echo check reads: a sibling conversation's recent outbound jobs. */
const RESPOND_VIA_ECHO_DEPS: RespondViaEchoDeps = {
  listJobs: (conversationKey, since) =>
    getDb()
      .outboundQueue.where("[conversationKey+createdAt]")
      .between([conversationKey, since], [conversationKey, Number.MAX_SAFE_INTEGER])
      .toArray(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

export interface InboundAcceptanceHooks {
  /** Fired right after durable persistence (or terminal non-job handling) commits. */
  onAccepted?: () => void
  /** Best-effort post-acceptance enrichment (e.g. network media download) before OCR/turn. */
  afterAccepted?: () => Promise<void>
}

const inboundAcceptanceHooks = new WeakMap<NormalizedInboundEvent, InboundAcceptanceHooks>()
const SKILL_CONFIRMATION_PREFIXES = [SKILL_INVOKE_PREFIX, SKILL_CANCEL_PREFIX]

/**
 * Attach lifecycle hooks to an inbound event without altering the plugin-contract
 * `AdapterContext.emit` signature. Consumed once inside `ConnectorBus.runInboundPipeline`.
 */
export function registerInboundAcceptanceHook(
  event: NormalizedInboundEvent,
  hooks: InboundAcceptanceHooks
): void {
  inboundAcceptanceHooks.set(event, hooks)
}

export class ConnectorBus {
  readonly inboundLeaseOwner = `connector-bus:${crypto.randomUUID()}`
  private adapters = new Map<string, PlatformAdapter>()
  private inboundMediaEnrichers = new Map<
    string,
    (event: NormalizedInboundEvent) => Promise<void>
  >()
  private inboundHandler: BusInboundHandler | null = null
  /**
   * Passive inbound observers (plugin `ctx.connectors.onInbound`). Notified
   * for every event the bus processes, BEFORE the routing pipeline. Purely
   * read-only — a throwing observer is swallowed and never affects routing.
   * Distinct from `inboundHandler`/`routeHandler`, which own the single
   * authoritative routing decision.
   */
  private inboundObservers = new Set<(event: NormalizedInboundEvent) => void>()
  /**
   * Passive interactive-callback observers (plugin
   * `ctx.connectors.onCallback`). Notified for every callback that passes
   * dedup + binding resolution, with the resolved `boundConversationKey`,
   * BEFORE any kind-specific short-circuit or the authoritative
   * `callbackHandler`. Purely read-only — a throwing observer is swallowed
   * and never affects callback routing. The plugin parallel of
   * `inboundObservers` for the interactive (button / select / form) channel,
   * which `dispatchInbound`/`subscribeInbound` never sees.
   */
  private callbackObservers = new Set<
    (event: ConnectorCallbackEvent, boundConversationKey: string | null) => void
  >()
  /** Optional: set by the connector runtime. */
  routeHandler: RouteHandler | null = null
  /** Optional safe live-injection bridge supplied by an active runtime. */
  liveSteerHandler: LiveSteerHandler | null = null
  /**
   * Optional pluggable relevance judge for `groupAutoSpeak.selectiveAbstention`.
   * When unset, selective abstention fails closed (abstains).
   */
  autoSpeakJudge: GroupAutoSpeakJudge | null = null
  /** Bounded per-conversation auto-speak rate/cooldown timestamps. */
  private groupAutoSpeakStates = new Map<string, GroupAutoSpeakState>()
  /**
   * Optional connector-callback handler. Wired in production to
   * `lib/connectors/hitl/connector-callback-handler.ts`, which forwards the event
   * to the `builtin:a2ui-bridge` MCP server's
   * `a2ui_handle_connector_action` tool. Left null in tests until
   * explicitly assigned.
   */
  callbackHandler: CallbackHandler | null = null

  /** In-memory policy state for rate-limit / cooldown bookkeeping. */
  private policyState: PolicyEvalState = {
    recentBotReplyAtByConversation: {},
    recentByUserAndChannel: {},
  }

  /**
   * Per-conversation FIFO of route-handler turns. The route handler runs the
   * ENTIRE model turn (minutes), so it is chained here and NOT awaited by
   * `dispatchInboundFull` — see `enqueueRouteHandlerTurn`. Entries are removed
   * when their tail settles, so the map stays bounded by the number of
   * conversations with in-flight turns.
   */
  private turnQueues = new Map<string, { tail: Promise<void>; depth: number }>()
  /**
   * Per-conversation FIFO preparation barrier. Serializes post-ACK
   * enrichment (media download, OCR, voice transcription) and turn/fan-out
   * enqueueing so a fast text message cannot overtake an earlier image/file
   * message in the same conversation while transport ACK stays non-blocking.
   */
  private readonly preparing = new Map<string, { adapterId: string; depth: number }>()
  private inboundPrepQueues = new Map<string, Promise<void>>()
  /** Singleflight per-adapter history recovery sweeps (IM04). */
  private historyRecoveryInFlight = new Map<
    string,
    Promise<{ conversations: number; executed: number; historyOnly: number }>
  >()
  /** Queued jobs this process is preparing, or holds in a conversation's turn queue. */
  private readonly preparingJobs = new Set<string>()
  private readonly turnJobs = new Set<string>()
  /** Conversations with a queued job nobody carries, and when to try it again. */
  private readonly stranded = new Map<string, { failures: number; retryAt: number }>()
  private strandedRecoveryTimer: ReturnType<typeof setTimeout> | null = null
  /** Last overflow rejection notice timestamp per conversation (W07 coalescing). */
  private turnOverflowNotifiedAt = new Map<string, number>()

  /** Told when a conversation's last queued turn settles (`onConversationTurnsIdle`). */
  private readonly turnIdleListeners = new Set<(conversationKey: string) => void>()

  /**
   * Per-conversation FIFO of workflow fan-outs — the same shape as
   * {@link turnQueues} but a SEPARATE map on purpose.
   *
   * `dispatchTrigger` runs a whole workflow, which can be as slow as a model
   * turn (it may contain agent nodes). Awaiting it on the transport's for-await
   * loop head-of-line-blocked the adapter exactly the way the route handler used
   * to: one slow inbound-subscribed workflow stalled every other conversation
   * AND delayed the callback envelopes that a co-triggered HITL approval arrives
   * on. Sharing `turnQueues` would instead serialise the fan-out behind a
   * 15-minute model turn for the same conversation, which is the opposite
   * mistake — the two are independent consumers of the same event, so they get
   * independent lanes and keep only per-conversation ordering.
   */
  private automationFanOutInFlight = new Set<string>()
  private automationPump: Promise<void> | null = null
  /** A pass over the owed messages that has not started yet; wakes join it. */
  private automationWake: {
    ownsAdapter: ((id: string) => boolean | Promise<boolean>) | undefined
  } | null = null
  private fanOutQueues = new Map<string, { tail: Promise<void>; depth: number }>()

  /**
   * Trigger ids currently being processed by `dispatchConnectorCallback`.
   * The persistent ledger is only written on a terminal outcome (so transient
   * failures stay retryable); this set guards against a double-fire arriving
   * while the first delivery is still in flight.
   */
  private callbackInFlight = new Set<string>()

  /**
   * Record that the bot delivered a reply on `conversationKey` at `at`.
   *
   * This is the sole writer of `policyState.recentBotReplyAtByConversation`,
   * which the `cooldown-after-bot-reply` trigger blocker reads. That blocker is
   * part of the default group-chat policy (`defaultGroupChatPolicy`), so without
   * this write the group anti-spam cooldown never fired. Production wires this
   * to the outbound runner's `onDelivered` callback so it covers every reply
   * path (ai-run / team / workflow / digest) at the single delivery choke point.
   *
   * Prunes entries older than the largest plausible cooldown window on write so
   * the map cannot grow without bound across long-lived sessions.
   */
  recordBotReply(conversationKey: string, at: number = Date.now()): void {
    const map = this.policyState.recentBotReplyAtByConversation
    map[conversationKey] = at
    const cutoff = at - BOT_REPLY_RETENTION_MS
    for (const key in map) {
      if (map[key] < cutoff) delete map[key]
    }
  }

  registerAdapter(adapter: PlatformAdapter): void {
    this.adapters.set(adapter.id, adapter)
  }

  unregisterAdapter(adapterId: string): void {
    this.adapters.delete(adapterId)
  }

  setInboundHandler(handler: BusInboundHandler): void {
    this.inboundHandler = handler
  }

  /**
   * Subscribe a passive observer to every inbound event the bus processes.
   * Returns a disposer. Used by plugins via `ctx.connectors.onInbound`.
   * Observers run synchronously before routing and must not throw (errors
   * are caught); they cannot alter the routing decision.
   */
  subscribeInbound(observer: (event: NormalizedInboundEvent) => void): () => void {
    this.inboundObservers.add(observer)
    return () => {
      this.inboundObservers.delete(observer)
    }
  }

  private notifyInboundObservers(event: NormalizedInboundEvent): void {
    for (const observer of this.inboundObservers) {
      try {
        observer(structuredClone(event))
      } catch {
        // A throwing plugin observer must never break inbound routing.
      }
    }
  }

  /**
   * Subscribe a passive observer to every interactive callback the bus
   * resolves (button / select / form submit / dismiss). Returns a disposer.
   * Used by plugins via `ctx.connectors.onCallback`. Observers run
   * synchronously after binding resolution and before the authoritative
   * `callbackHandler`; they must not throw (errors are caught) and cannot
   * alter the callback routing decision.
   */
  subscribeCallback(
    observer: (event: ConnectorCallbackEvent, boundConversationKey: string | null) => void
  ): () => void {
    this.callbackObservers.add(observer)
    return () => {
      this.callbackObservers.delete(observer)
    }
  }

  private notifyCallbackObservers(
    event: ConnectorCallbackEvent,
    boundConversationKey: string | null
  ): void {
    for (const observer of this.callbackObservers) {
      try {
        observer(structuredClone(event), boundConversationKey)
      } catch {
        // A throwing plugin observer must never break callback routing.
      }
    }
  }

  /**
   * Direct inbound dispatch to the registered inbound handler.
   *
   * Real events flow through {@link dispatchInboundFull}; this minimal entry
   * point is retained for direct-handler tests.
   */
  async dispatchInbound(event: NormalizedInboundEvent): Promise<void> {
    this.notifyInboundObservers(event)
    if (!this.inboundHandler) throw new Error("ConnectorBus: inbound handler not set")
    await this.inboundHandler(event)
  }

  /**
   * Register a best-effort inbound media enricher for an adapter so both live
   * post-ACK delivery and crash-recovered `connectorInboundJobs` replays
   * download platform attachments without blocking the transport ACK.
   */
  registerInboundMediaEnricher(
    adapterId: string,
    enricher: (event: NormalizedInboundEvent) => Promise<void>
  ): void {
    this.inboundMediaEnrichers.set(adapterId, enricher)
  }

  unregisterInboundMediaEnricher(adapterId: string): void {
    this.inboundMediaEnrichers.delete(adapterId)
  }

  /**
   * Full inbound dispatch pipeline.
   *
   * Runs dedup → adapter lookup → override lookup → character lookup →
   * resolve binding → evaluate policy → route → bookkeep → audit →
   * handler → workflow fan-out.
   *
   * Edit / delete / system events branch out at the very top: they don't
   * carry a fresh user message, so they bypass the full pipeline and get
   * applied to the existing StoredMessage directly. They still write an
   * audit row and (where relevant) fire workflow triggers.
   *
   * Pipeline failures are audited and contained by default. Receivers that
   * checkpoint a provider cursor or ACK a native inbox request acceptance
   * errors explicitly and own their retry/containment loop.
   *
   * The two slow tail steps — the route-handler model turn and the workflow
   * fan-out — are each enqueued on their own per-conversation FIFO and NOT
   * awaited, so callers get control back as soon as the synchronous pipeline
   * (dedup → policy → mode-route → control-commands → audit) settles. Tests
   * that assert on turn or fan-out side-effects must
   * `await flushInboundTurns()` after dispatching.
   */
  async dispatchInboundFull(
    event: NormalizedInboundEvent,
    options: { requireAcceptance?: boolean } = {}
  ): Promise<void> {
    try {
      await this.runInboundPipeline(event)
    } catch (err) {
      console.error("[connector-bus] inbound pipeline failed", err)
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: event.conversationKey,
        reason: "inbound_pipeline_failed",
        message: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined)
      // These receivers advance a durable provider cursor or ACK a native
      // inbox record only after this promise resolves. A pre-insert failure
      // must remain retryable rather than masquerading as accepted input.
      if (options.requireAcceptance) throw err
    }
  }

  /** Execute a reconnect catch-up event while evaluating sliding expiry at its wire timestamp. */
  async dispatchBackfilledInbound(
    event: NormalizedInboundEvent
  ): Promise<"executed" | "deduped" | "skipped" | "failed"> {
    try {
      const tagged: NormalizedInboundEvent = {
        ...event,
        channelData: { ...event.channelData, backfilled: true },
      }
      return await this.runInboundPipeline(tagged, undefined, { admissionNow: event.timestamp })
    } catch (err) {
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: event.conversationKey,
        reason: "history_catchup_failed",
        message: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined)
      return "failed"
    }
  }

  async recoverActiveConversationHistory(
    options: { adapterId?: string; now?: number; catchupMs?: number; executionLimit?: number } = {}
  ): Promise<{
    conversations: number
    executed: number
    historyOnly: number
  }> {
    const scopeKey = options.adapterId ?? "*"
    const existing = this.historyRecoveryInFlight.get(scopeKey)
    if (existing) return existing
    const run = import("./history-recovery")
      .then(({ recoverActiveConversationHistory }) =>
        recoverActiveConversationHistory(this, options)
      )
      .finally(() => {
        if (this.historyRecoveryInFlight.get(scopeKey) === run) {
          this.historyRecoveryInFlight.delete(scopeKey)
        }
      })
    this.historyRecoveryInFlight.set(scopeKey, run)
    return run
  }

  /** Whether what this bot missed while it was offline is being read back now. */
  isCatchingUp(adapterId: string): boolean {
    return this.historyRecoveryInFlight.has(adapterId) || this.historyRecoveryInFlight.has("*")
  }

  /** Note that a conversation has queued work nobody carries, and wake up for it once. */
  private strand(conversationKey: string): void {
    const failures = (this.stranded.get(conversationKey)?.failures ?? 0) + 1
    const delay = Math.min(STRANDED_RETRY_MIN_MS * 2 ** (failures - 1), STRANDED_RETRY_MAX_MS)
    this.stranded.set(conversationKey, { failures, retryAt: Date.now() + delay })
    this.scheduleStrandedJobSweep()
  }

  private scheduleStrandedJobSweep(): void {
    if (this.strandedRecoveryTimer) clearTimeout(this.strandedRecoveryTimer)
    this.strandedRecoveryTimer = null
    if (this.stranded.size === 0) return
    const next = Math.min(...Array.from(this.stranded.values(), (entry) => entry.retryAt))
    const timer = setTimeout(
      () => {
        this.strandedRecoveryTimer = null
        const now = Date.now()
        void this.resumeStrandedQueuedJobs((key) => (this.stranded.get(key)?.retryAt ?? now) <= now)
          .catch(() => undefined)
          .finally(() => this.scheduleStrandedJobSweep())
      },
      Math.max(0, next - Date.now())
    )
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      ;(timer as { unref: () => void }).unref()
    }
    this.strandedRecoveryTimer = timer
  }

  private isCarriedJob(id: string): boolean {
    return this.preparingJobs.has(id) || this.turnJobs.has(id)
  }

  /**
   * Put every queued job nobody carries back into its conversation's lane. A
   * busy conversation is no reason to skip: the job waits its turn there.
   */
  async resumeStrandedQueuedJobs(
    due: (conversationKey: string) => boolean = () => true
  ): Promise<number> {
    const settled = Array.from(this.stranded).filter(([key]) => due(key))
    const owed = await this.settleInboundMutations(due)
    const jobs = this.holdBack(
      (await listRecoverableConnectorInboundJobs()).filter((job) => due(job.conversationKey)),
      owed
    )
    const full = new Set<string>()
    let resumed = 0
    for (const job of jobs) {
      const key = job.conversationKey
      if (full.has(key) || this.isCarriedJob(job.id) || isHeldInboundJob(job)) continue
      const before = this.stranded.get(key)
      try {
        await this.runInboundPipeline(job.event, job)
        resumed++
        // Its conversation had no room for it: what follows stays behind it.
        if (this.stranded.has(key) && this.stranded.get(key) !== before) full.add(key)
      } catch (err) {
        await this.auditStrandedFailure(job, err)
      }
    }
    // One stranded again meanwhile, by this pass or anything else, keeps its new turn.
    for (const [key, entry] of settled)
      if (this.stranded.get(key) === entry) this.stranded.delete(key)
    return resumed
  }

  private async auditStrandedFailure(job: ConnectorInboundJobRow, err: unknown): Promise<void> {
    await appendAudit({
      adapterId: job.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: job.conversationKey,
      reason: "inbound_stranded_recovery_failed",
      message: err instanceof Error ? err.message : String(err),
      fields: { inboundJobId: job.id },
    }).catch(() => undefined)
  }

  /**
   * Bring earlier messages nobody carries back in front of a new one. Runs under
   * the conversation's preparation lock. One that fails again is tried later: it
   * must not hold up everything said after it. `false` when the conversation
   * still owes an edit or recall: nothing may be answered from what it changes,
   * so the new message stays queued with the rest.
   */
  private async resumeStrandedBefore(next: ConnectorInboundJobRow): Promise<boolean> {
    if (!this.stranded.delete(next.conversationKey)) return true
    const owed = await this.settleInboundMutations((key) =>
      mutationConversationMatches(key, next.conversationKey)
    )
    if (this.holdBack([next], owed).length === 0) return false
    for (const job of await listPendingConnectorInboundJobs(next.conversationKey)) {
      if (job.id === next.id) return true
      if (this.isCarriedJob(job.id) || isHeldInboundJob(job)) continue
      this.preparingJobs.add(job.id)
      try {
        if (claimsAutomatedRoomTurn(job.event)) await this.runAutomatedRoomTurn(job.event, job)
        else
          await this.continueInboundAfterDurableAccept(job.event, job, {
            now: Date.now(),
            recoveredJob: job,
            context: {},
          })
        // No room for it yet: what follows stays behind it.
        if (this.stranded.has(job.conversationKey)) return true
      } catch (err) {
        this.strand(job.conversationKey)
        await this.auditStrandedFailure(job, err)
      } finally {
        this.preparingJobs.delete(job.id)
      }
    }
    return true
  }

  /**
   * A connection's backlog is about to be taken up. From now on a new message
   * brings its conversation's backlog in front of itself. The returned function
   * starts on the rest, or leaves it be when the connection did not come up.
   */
  async queueBacklogFirst(adapterId: string): Promise<(start: boolean) => void> {
    const waiting = new Set<string>()
    for (const job of await listRecoverableConnectorInboundJobs())
      if (job.adapterId === adapterId && !this.isCarriedJob(job.id))
        waiting.add(job.conversationKey)
    const own = Array.from(waiting, (key) => {
      const entry = { failures: 0, retryAt: Date.now() + STRANDED_RETRY_MAX_MS }
      this.stranded.set(key, entry)
      return [key, entry] as const
    })
    this.scheduleStrandedJobSweep()
    return (start) => {
      for (const [key, entry] of own) {
        if (start) entry.retryAt = Date.now()
        else if (this.stranded.get(key) === entry) this.stranded.delete(key)
      }
      this.scheduleStrandedJobSweep()
      if (start) void this.resumeAutomationFanOuts().catch(() => undefined)
    }
  }

  /** Serialize post-ACK preparation per conversation so downloads/OCR preserve FIFO. */
  private async withConversationPrepLock<T>(
    conversationKey: string,
    work: () => Promise<T>
  ): Promise<T> {
    const previous = this.inboundPrepQueues.get(conversationKey) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.catch(() => undefined).then(() => current)
    this.inboundPrepQueues.set(conversationKey, tail)
    try {
      await previous.catch(() => undefined)
      return await work()
    } finally {
      release()
      if (this.inboundPrepQueues.get(conversationKey) === tail) {
        this.inboundPrepQueues.delete(conversationKey)
      }
    }
  }

  /**
   * Reclaim durable work that was inserted but never started before a restart.
   * Expired running leases are deliberately converted to `recovery_required`
   * and are not replayed because model/tool side effects may already exist.
   */
  async resumeDurableInboundJobs(
    options: { reclaimRunning?: boolean } = {}
  ): Promise<{ resumed: number; recoveryRequired: number }> {
    const owed = await this.settleInboundMutations()
    const recoveryRequired = options.reclaimRunning
      ? await recoverStaleConnectorInboundJobs({
          reclaimAllRunning: true,
          exceptOwner: this.inboundLeaseOwner,
        })
      : 0
    if (!bootReplayAllowed()) {
      void whenBootReplayAllowed(
        "connector-inbound",
        async () =>
          (await listRecoverableConnectorInboundJobs()).length +
          (await listPendingConnectorAutomationFanOuts()).length
      )
        .then(async () => this.replayRecoverableInboundJobs(await this.settleInboundMutations()))
        .catch((err) => console.error("[connector-bus] held inbound recovery failed", err))
      return { resumed: 0, recoveryRequired }
    }
    return { resumed: await this.replayRecoverableInboundJobs(owed), recoveryRequired }
  }

  /**
   * Carry out edits and recalls that were accepted but not written yet. They
   * commit before native runtime invalidation, so they are repaired before any
   * turn is resumed, including those on terminal source jobs. One that fails is
   * tried again later and holds up only its own conversation: the returned keys
   * are those still owed one.
   */
  private async settleInboundMutations(
    due: (conversationKey: string) => boolean = () => true
  ): Promise<ReadonlySet<string>> {
    const owed = new Set<string>()
    for (const job of await listConnectorInboundMutationJobs()) {
      const key = job.conversationKey
      if (!due(key)) {
        // Its own turn comes later; until then its threads wait with it.
        if (this.stranded.has(key)) owed.add(key)
        continue
      }
      try {
        await this.settleInboundMutation(job)
      } catch (err) {
        if (!owed.has(key)) this.strand(key)
        owed.add(key)
        await this.auditStrandedFailure(job, err)
      }
    }
    return owed
  }

  /** The jobs that may run now; the others come back once their edit or recall is written. */
  private holdBack(
    jobs: ConnectorInboundJobRow[],
    owed: ReadonlySet<string>
  ): ConnectorInboundJobRow[] {
    if (owed.size === 0) return jobs
    const held = new Set(owed)
    return jobs.filter(({ conversationKey }) => {
      if (![...owed].some((key) => mutationConversationMatches(key, conversationKey))) return true
      if (!held.has(conversationKey)) this.strand(conversationKey)
      held.add(conversationKey)
      return false
    })
  }

  private async settleInboundMutation(job: ConnectorInboundJobRow): Promise<void> {
    const identity = { ...job.event, messageId: job.sourceMessageId }
    const target = await this.findStoredPlatformMessage(identity, job.sourceMessageId)
    if (job.recalledAt !== undefined) {
      await this.applyMessageDelete(
        { ...identity, kind: "delete", replacesMessageId: job.sourceMessageId },
        job.recalledAt
      )
    } else if (!target) {
      return
    } else if (job.event.platform === "matrix") {
      await this.reconcileMatrixRevisions(identity, target, Date.now())
    } else if (job.pendingEdit) {
      await this.applyMessageEdit(job.pendingEdit, Date.now())
    }
    await acknowledgeConnectorInboundMutation(job.id, job.mutationRevision)
  }

  /** An operator decision authorizes just this job, even while boot replay is held. */
  async resumeInboundJob(id: string): Promise<void> {
    const job = await getDb().connectorInboundJobs.get(id)
    if (job && (job.status === "queued" || job.status === "steering")) {
      await this.runInboundPipeline(job.event, job)
    }
  }

  /** Run every job accepted but never started, then the observers left pending. */
  private async replayRecoverableInboundJobs(owed: ReadonlySet<string>): Promise<number> {
    const jobs = this.holdBack(await listRecoverableConnectorInboundJobs(), owed)
    for (const job of jobs) {
      try {
        await this.runInboundPipeline(job.event, job)
      } catch (err) {
        await appendAudit({
          adapterId: job.adapterId,
          kind: "adapter.error",
          at: Date.now(),
          conversationKey: job.conversationKey,
          reason: "inbound_recovery_failed",
          message: err instanceof Error ? err.message : String(err),
          fields: { inboundJobId: job.id },
        }).catch(() => undefined)
      }
    }
    await this.resumeAutomationFanOuts()
    return jobs.length
  }

  /**
   * Hand over what observers are still owed; a completed responder is never run
   * again. Wakes that arrive while a pass is reading share one more pass.
   */
  resumeAutomationFanOuts(ownsAdapter?: (id: string) => boolean | Promise<boolean>): Promise<void> {
    const waiting = this.automationWake
    // A wake for every adapter covers one for some of them.
    this.automationWake = { ownsAdapter: waiting && !waiting.ownsAdapter ? undefined : ownsAdapter }
    this.automationPump ??= (async () => {
      try {
        while (this.automationWake) {
          const wake = this.automationWake
          this.automationWake = null
          await this.pumpAutomationFanOuts(wake.ownsAdapter)
        }
      } finally {
        this.automationPump = null
      }
    })()
    return this.automationPump
  }

  private async pumpAutomationFanOuts(
    ownsAdapter?: (id: string) => boolean | Promise<boolean>
  ): Promise<void> {
    const owned = new Map<string, AdapterInstanceRow | undefined>()
    for (const adapterId of this.adapters.keys()) {
      if (!ownsAdapter || (await ownsAdapter(adapterId)))
        owned.set(adapterId, await getAdapterInstance(adapterId))
    }
    const reserved = new Map<string, number>()
    // By queue: triggers a message waiting for its retry holds up for those behind it.
    const heldUp = new Map<string, Set<string>>()
    const now = Date.now()
    const jobs = await listPendingConnectorAutomationFanOuts(
      MAX_TURN_QUEUE_DEPTH,
      this.automationFanOutInFlight,
      (job) => {
        if (!owned.has(job.adapterId)) return false
        const receipt = job.automationFanOut!
        if (this.observersHeld(job, owned.get(job.adapterId))) return false
        const lane = automationLane(job)
        const owedTriggers = Object.keys(receipt.workflowAttempts ?? {})
        const waiting = heldUp.get(lane)
        const onlyWaits =
          receipt.taken?.bots === true &&
          receipt.workflowAttempts !== undefined &&
          owedTriggers.every((key) => waiting?.has(key))
        if (onlyWaits || (receipt.retryAt !== undefined && receipt.retryAt > now)) {
          heldUp.set(lane, new Set([...(waiting ?? []), ...owedTriggers]))
          return false
        }
        const depth = reserved.get(lane) ?? this.fanOutQueues.get(lane)?.depth ?? 0
        if (depth >= MAX_TURN_QUEUE_DEPTH) return false
        reserved.set(lane, depth + 1)
        return true
      }
    )
    for (const job of jobs) this.enqueueAutomationFanOut(job)
  }

  /** Whether a receipt waits for its connection, or for the replay gate, rather than for its turn. */
  private observersHeld(
    job: ConnectorInboundJobRow,
    adapterRow: AdapterInstanceRow | undefined
  ): boolean {
    const since = observersOwedSince(job.automationFanOut!)
    return (
      (adapterRow !== undefined && offPeriodHold(adapterRow, since) === "wait") ||
      // An observer left pending by an earlier run waits for the boot
      // replay gate; observers of new messages keep flowing.
      heldAsLeftOver(since)
    )
  }

  /**
   * Conversations already asked for media consent this process. In memory on
   * purpose: the point is not to carpet a chat that sends photos all day with
   * consent prompts, and a restart re-asking once is the correct failure — the
   * alternative is a durable "asked" flag that outlives the reason for asking.
   */
  private readonly mediaGrantAsked = new Set<string>()

  /**
   * Project the media-consent card, at most once per conversation.
   *
   * Deliberately does not suspend the turn: this runs inside the inbound
   * pipeline, and awaiting a human here would hold the durable inbound job for
   * as long as they take. The card says the grant applies from the next
   * message, which is true.
   */
  private async resolveSessionProviderOverride(
    conversationKey: string,
    override: ConversationOverrideRow | null
  ): Promise<string | undefined> {
    if (override?.providerOverride) return undefined
    const session = await findActiveSessionForConversation(
      conversationKey,
      override ?? undefined
    ).catch(() => undefined)
    return session?.providerOverride
  }

  private async maybeRequestMediaGrant(
    event: NormalizedInboundEvent,
    adapterRow: AdapterInstanceRow,
    override: ConversationOverrideRow | null,
    now: number,
    sessionProviderOverride?: string
  ): Promise<void> {
    if (this.mediaGrantAsked.has(event.conversationKey)) return
    // A grant already covering another provider is still a grant the operator
    // wrote; re-asking would read as the bot forgetting. The provider mismatch
    // is already audited as `provider_not_granted`. An EXPIRED grant is not
    // that — its window is what the operator chose to let run out — so it does
    // not suppress the ask.
    const existingGrant = override?.mediaModelGrant
    if (
      existingGrant?.policy === "allow_cloud_binary" &&
      !(typeof existingGrant.expiresAt === "number" && existingGrant.expiresAt <= now)
    ) {
      return
    }
    const provider =
      override?.providerOverride ?? sessionProviderOverride ?? adapterRow.defaultProvider
    if (!provider) return
    // Marked BEFORE the await so two inbound jobs racing on the same
    // conversation cannot both project a card, and released again on failure so
    // a delivery-gateway outage does not silence the ask for the whole process.
    this.mediaGrantAsked.add(event.conversationKey)
    try {
      const { requestMediaGrant } = await import("@/lib/connectors/hitl/media-grant")
      await requestMediaGrant({
        adapterId: event.adapterId,
        conversationKey: event.conversationKey,
        conversationRef: event.conversationRef,
        deliveryTarget: deliveryTargetFromEvent(event),
        provider,
        // The PLATFORM id, which is what `authorizeConnectorCallback` compares
        // the presser against — a local identity id would deny the very person
        // whose message was blocked.
        initiatorUserId: event.sender.remoteUserId,
        now,
      })
    } catch (err) {
      this.mediaGrantAsked.delete(event.conversationKey)
      throw err
    }
  }

  private async runInboundPipeline(
    event: NormalizedInboundEvent,
    recoveredJob?: ConnectorInboundJobRow,
    context: { admissionNow?: number } = {}
  ): Promise<"executed" | "deduped" | "skipped" | "failed"> {
    if ((event.kind && event.kind !== "create") || isSafetyControlCommand(event.plainText)) {
      return this.acceptInbound(event, recoveredJob, context, true)
    }
    const key = event.conversationKey
    const scope = this.preparing.get(key)
    if (
      scope
        ? scope.depth >= MAX_TURN_QUEUE_DEPTH
        : this.preparing.size >= MAX_PREPARING_CONVERSATIONS ||
          Array.from(this.preparing.values()).filter((s) => s.adapterId === event.adapterId)
            .length >= MAX_PREPARING_PER_ADAPTER
    ) {
      if (recoveredJob) this.strand(key)
      throw new Error("Inbound preparation capacity reached")
    }
    const reservation = scope ?? { adapterId: event.adapterId, depth: 0 }
    reservation.depth++
    this.preparing.set(key, reservation)
    try {
      return await this.acceptInbound(event, recoveredJob, context, false)
    } finally {
      if (--reservation.depth === 0) this.preparing.delete(key)
    }
  }

  private async acceptInbound(
    event: NormalizedInboundEvent,
    recoveredJob: ConnectorInboundJobRow | undefined,
    context: { admissionNow?: number },
    bypassPrep: boolean
  ): Promise<"executed" | "deduped" | "skipped" | "failed"> {
    const now = Date.now()

    // An automated room turn is this host's own (`enqueueAutomatedRoomTurn`):
    // it skips admission, observers and commands, and only runs from the
    // durable job that wrote it. One a transport delivers is refused.
    if (claimsAutomatedRoomTurn(event)) {
      if (recoveredJob && automatedRoomTurnOf(event)) {
        await this.runAutomatedRoomTurn(event, recoveredJob)
        return "executed"
      }
      await appendAudit({
        adapterId: event.adapterId,
        kind: "inbound.policy_blocked",
        at: now,
        conversationKey: event.conversationKey,
        reason: "automated_turn_from_transport",
      }).catch(() => undefined)
      if (recoveredJob) {
        await markConnectorInboundJobHistoryOnly(recoveredJob.id, "automated_turn_invalid", {
          now,
        })
      }
      return "skipped"
    }

    const acceptHooks = inboundAcceptanceHooks.get(event)
    if (acceptHooks) inboundAcceptanceHooks.delete(event)
    let acceptedSignaled = false
    const notifyAccepted = () => {
      if (acceptedSignaled) return
      acceptedSignaled = true
      try {
        acceptHooks?.onAccepted?.()
      } catch {
        // Best-effort ACK callback must not break the inbound pipeline.
      }
    }

    // Capture provider authority before untrusted observers run. Each observer
    // receives an isolated copy and cannot change another consumer's event.
    if (event.kind === "system") {
      const captured = await captureSystemDeliveryContext(event, {
        onDeliveryConfirmed: (key) => this.recordBotReply(key),
      })
      if (!captured.accepted) {
        notifyAccepted()
        return "deduped"
      }
      // The record now owes the workflows their run, so the transport is free.
      if (captured.job) {
        notifyAccepted()
        this.enqueueAutomationFanOut(captured.job)
      }
    }

    // ── Edit / Delete / System short-circuit ─────────────────────────────────
    if (event.kind === "edit" || event.kind === "delete") {
      this.notifyInboundObservers(event)
      try {
        if (event.kind === "edit") await this.applyMessageEdit(event, now)
        else await this.applyMessageDelete(event, now)
      } catch (err) {
        // Once recorded it holds up its conversation, so it must not wait for a
        // restart or for the platform to send it again.
        this.strand(event.conversationKey)
        throw err
      }
      notifyAccepted()
      return "executed"
    }
    if (event.kind === "system") {
      this.notifyInboundObservers(event)
      await this.applySystemEvent(event, now)
      notifyAccepted()
      return "executed"
    }

    // Commit the occurrence and its placement evidence before releasing the transport.
    let inboundJob: ConnectorInboundJobRow
    if (recoveredJob) {
      inboundJob = recoveredJob
    } else {
      const stored = await this.findStoredPlatformMessage(event, event.messageId)
      // Somebody reading a message back does not mean it was ever handled.
      const canonical =
        isReadBackMessage(stored) &&
        !(await isRecordedInbound(
          event.adapterId,
          event.messageId,
          "inbound",
          event.conversationKey
        ))
          ? undefined
          : stored
      const db = getDb()
      const accepted = await db.transaction(
        "rw",
        db.connectorInboundJobs,
        db.inboundLedger,
        async () => {
          const { job, inserted } = await ensureConnectorInboundJob(event, "queue", {
            now,
            historyOnly: canonical !== undefined,
          })
          if (canonical) return "deduped"
          if (inserted) {
            await recordAndCheckInbound(
              event.adapterId,
              event.messageId,
              "inbound",
              event.conversationKey
            )
            return job
          }
          // A queued history copy may still be resolving its sender, or may
          // have been interrupted there. Keep the live envelope before ACK.
          if (
            job.status === "queued" &&
            job.event.channelData?.backfilled &&
            event.platform === "lark" &&
            !inboundTenant(job.event)
          ) {
            if (!inboundTenant(event)) return "failed"
            await db.connectorInboundJobs.update(job.id, { event, updatedAt: now })
            return "identity_updated"
          }
          if (job.status !== "recovery_required") return "deduped"
          if (job.recoveryReason === "history_identity_missing") {
            if (!inboundTenant(event)) return "failed"
          } else if (
            !event.channelData?.backfilled ||
            (job.recoveryReason !== "control_command_failed" &&
              job.recoveryReason !== FOLLOW_UP_CONTROL_RECOVERY_REASON)
          )
            return "deduped"

          // Persist the verified redelivery in the same transaction that checked
          // its recovery reason. A second delivery now sees a queued job.
          const resumed: ConnectorInboundJobRow = {
            ...job,
            event,
            status: "queued",
            dispatchMode: "queue",
            updatedAt: now,
            recoveryReason: undefined,
            lastError: undefined,
          }
          await db.connectorInboundJobs.put(resumed)
          return resumed
        }
      )
      notifyAccepted()
      if (accepted === "identity_updated") {
        // The original preparation consumes the upgrade. A stranded job
        // (restart before admission) has no active preparation to do so.
        this.strand(event.conversationKey)
        return "deduped"
      }
      if (accepted === "failed") return "failed"
      if (accepted === "deduped") {
        if (!canonical)
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.deduped",
            at: now,
            conversationKey: event.conversationKey,
          })
        return "deduped"
      }
      inboundJob = accepted
      const acceptedAt = Date.now()
      void trackInboxEvent("inbound.received", {
        adapterId: event.adapterId,
        conversationKey: event.conversationKey,
        occurrence: event,
        fields: { platform: event.platform, acceptMs: acceptedAt - now },
        at: acceptedAt,
      })
    }
    const jobId = inboundJob.id
    let owned = !recoveredJob
    if (owned) this.preparingJobs.add(jobId)
    const runPrepared = async () => {
      if (recoveredJob) {
        const current = await getDb().connectorInboundJobs.get(jobId)
        if (!current || (current.status !== "queued" && current.status !== "steering"))
          return "deduped" as const
        if (this.isCarriedJob(jobId)) return "deduped" as const
        owned = true
        this.preparingJobs.add(jobId)
        event = current.event
        inboundJob = current
      } else if (!bypassPrep && !(await this.resumeStrandedBefore(inboundJob))) {
        return "skipped" as const
      }
      return this.continueInboundAfterDurableAccept(event, inboundJob, {
        now,
        recoveredJob,
        acceptHooks,
        context,
      })
    }

    try {
      return bypassPrep
        ? await runPrepared()
        : await this.withConversationPrepLock(event.conversationKey, runPrepared)
    } catch (err) {
      // The job is durable and still queued, so it must not wait for a restart.
      this.strand(event.conversationKey)
      throw err
    } finally {
      if (owned) this.preparingJobs.delete(jobId)
    }
  }

  private async continueInboundAfterDurableAccept(
    event: NormalizedInboundEvent,
    inboundJob: ConnectorInboundJobRow,
    params: {
      now: number
      recoveredJob?: ConnectorInboundJobRow
      acceptHooks?: { onAccepted?: () => void; afterAccepted?: () => Promise<void> }
      context: { admissionNow?: number }
    }
  ): Promise<"executed" | "deduped" | "skipped" | "failed"> {
    const { now, recoveredJob, acceptHooks, context } = params
    const database = captureDatabaseScope()
    const mutation = await findConnectorInboundMutation(event)
    if (inboundJob.recalledAt !== undefined || mutation?.recalledAt !== undefined) {
      await markConnectorInboundJobHistoryOnly(inboundJob.id, "source_recalled", { now })
      return "skipped"
    }
    const stored = recoveredJob
      ? await this.findStoredPlatformMessage(event, event.messageId)
      : undefined
    const canonical = isReadBackMessage(stored) ? undefined : stored
    if (canonical?.metadata?.deletedAt !== undefined) {
      await markConnectorInboundJobHistoryOnly(inboundJob.id, "source_recalled", { now })
      return "skipped"
    }
    // Admission, policy and commands all judge the message as its sender last left it.
    // One that waited while its connection was off is still whole in its job; the
    // stored row holds only what the staff see of it.
    const kept = inboundJob.keptWhileOff
    const version = inboundMutationVersion(mutation)
    if (canonical && !kept) event = inboundEventFromStoredMessage(event, canonical)
    else if (mutation?.pendingEdit) event = withPendingInboundEdit(event, mutation.pendingEdit)
    else event = inboundEditBase(event)
    const editedSince = async () =>
      inboundMutationVersion(await findConnectorInboundMutation(event)) !== version
    let forgetCounted = () => {}
    const judgeAgain = async (held?: RouteHandlerContext["claim"]) => {
      forgetCounted()
      if (held) await releaseConnectorInboundJob(inboundJob.id, held)
      const current = await getDb().connectorInboundJobs.get(inboundJob.id)
      if (!current || (current.status !== "queued" && current.status !== "steering"))
        return "deduped" as const
      return this.continueInboundAfterDurableAccept(current.event, current, {
        now,
        recoveredJob: current,
        context,
      })
    }
    void trackEvent("connector.message.received", {
      adapterId: event.adapterId,
      platform: event.platform,
    })
    // ── Step 2: adapter instance lookup ──────────────────────────────────────
    const adapterRow = await getAdapterInstance(event.adapterId)
    if (!adapterRow) {
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: now,
        reason: "missing_adapter_instance",
      })
      return "skipped"
    }
    await refreshConnectorConversationDeliveryTarget(deliveryTargetFromEvent(event), {
      deliveryReadiness: adapterRow.deliveryReadiness ?? "unknown",
      now,
    })
    if (await observeUnmentionedDeliveryProbe(event.adapterId, event, adapterRow)) {
      await markConnectorInboundJobHistoryOnly(inboundJob.id, "delivery_probe_observed", { now })
      return "skipped"
    }
    // The connection is off, or was when this arrived. The staff still see it
    // in the conversation and its response deadline still runs; every step
    // below that would ask an AI, a plugin or a command about it is left out.
    const offHold = messageOffHold(adapterRow, inboundJob)
    if (offHold && canonical) {
      if (offHold === "record") await this.fileAsRecord(inboundJob.id)
      return "skipped"
    }

    // ── Step 2.5: principal resolution (Lark unified identity)
    // Runs after the durable insert (a rejected event stays auditable) and
    // before ANY downstream work — admission, session, control commands,
    // route handler, workflow fan-out. Fail closed: with the registry flag on,
    // a sender that does not positively resolve to the active account never
    // creates an agent turn and never falls back to the default local account.
    // Recovery replays re-enter this pipeline, so recovered jobs re-resolve
    // against the current registry state (a principal disabled between crash
    // and replay is rejected here).
    // The platform's vendor resolves the sender against its registry, healing
    // what the first event can heal (Lark seeds an unseeded registry and
    // re-admits the signed-in owner) before it fails closed.
    const principals = connectorVendor(event.platform)?.principals
    const principalResolution: PrincipalResolution = principals
      ? await principals.resolveInbound({
          event,
          adapterRow,
          transportModes: this.adapters.get(event.adapterId)?.meta.transportModes,
          activeAccountId: getActiveRuntimeAccountId(),
        })
      : { status: "legacy" }
    if (principalResolution.status !== "legacy" && principalResolution.status !== "resolved") {
      if (
        event.channelData?.backfilled &&
        principalResolution.status === "unbound" &&
        (!principalResolution.tenantKey || !principalResolution.appId)
      ) {
        const db = getDb()
        const upgraded = await db.transaction("rw", db.connectorInboundJobs, async () => {
          const current = await db.connectorInboundJobs.get(inboundJob.id)
          if (!current || current.status !== "queued") return
          if (!inboundTenant(event) && inboundTenant(current.event)) return current
          await markConnectorInboundJobRecoveryRequired(inboundJob.id, "history_identity_missing")
        })
        if (upgraded)
          return this.continueInboundAfterDurableAccept(upgraded.event, upgraded, {
            ...params,
            context: {},
          })
        return "failed"
      }
      if (offHold) {
        await this.keepWhileOff(inboundJob.id, offHold, {
          workflowTriggers: await listeningWorkflowTriggers("trigger.connector.inbound"),
        })
        return "skipped"
      }
      // A non-legacy outcome only comes from a vendor registry, which answers it.
      await principals?.handleUnresolved(event, adapterRow, principalResolution, inboundJob.id)
      return "skipped"
    }
    if (principalResolution.status === "resolved") {
      await stampConnectorInboundJobPrincipal(inboundJob.id, {
        accountId: principalResolution.accountId,
        principalId: principalResolution.principal.id,
      })
      await stampConnectorConversationPrincipal(event.conversationKey, {
        localAccountId: principalResolution.accountId,
        principalId: principalResolution.principal.id,
      }).catch(() => undefined)
      // In-memory stamp for downstream run-initiator attribution (recovery
      // replays re-enter this pipeline and re-stamp, so this never goes stale).
      event.channelData = {
        ...event.channelData,
        resolvedPrincipal: {
          principalId: principalResolution.principal.id,
          accountId: principalResolution.accountId,
        },
      }
    }

    // ── Step 3: conversation override lookup ──────────────────────────────────
    const override = (await readForResolution(event.conversationKey)) ?? null
    const dispatchMode =
      override?.activeRunDispatchMode ?? adapterRow.activeRunDispatchMode ?? "queue"

    // ── Step 3.05: resolve the replied-to author ────────────────────────────
    // Adapters fill `replyTo.parentSenderId` when the wire shape carries the
    // parent author. When it doesn't, consult the delivered-message ledger: a
    // hit means the parent is one of OUR messages, so stamp `selfId`.
    //
    // This MUST precede admission, not just `evaluatePolicy`. Admission's
    // mention gate treats a reply to us as a direct address, and it can only
    // see that once the parent author is resolved — otherwise a ledger-resolved
    // reply is dropped as `at_mention_required` before the `reply-to-bot`
    // trigger rule can fire in a group. The stamp still lands before the
    // payload update, so the persisted job stays self-describing and
    // `evaluatePolicy` remains pure.
    let replyParentResolvedBy: "ledger" | undefined
    if (
      event.replyTo &&
      event.replyTo.parentSenderId === undefined &&
      (await wasDeliveredByUs(event.adapterId, event.conversationKey, event.replyTo.messageId))
    ) {
      event = { ...event, replyTo: { ...event.replyTo, parentSenderId: event.selfId } }
      replyParentResolvedBy = "ledger"
    }

    // ── Step 3.1: conversation-aware admission ──────────────────────────────
    // This runs after the durable insert so ignored messages remain auditable,
    // and after override resolution so a topic can override adapter defaults.
    // Bare/slash safety stop commands (`stop`, `/stop`, `停止`, etc.)
    // must also bypass expired-topic admission refusal so they reach
    // `maybeHandleRunControlFollowUp` during offline catch-up.
    const parsedControl = parseControlCommand(event.plainText)
    const isUrgentSafetyStop =
      /^\/?(stop|cancel|停止|取消)$/i.test(event.plainText.trim()) ||
      (parsedControl.kind === "unknown" &&
        (parsedControl.name === "stop" || parsedControl.name === "cancel"))
    const admission =
      parsedControl.kind === "known" || isUrgentSafetyStop
        ? { allowed: true, activated: false }
        : await admitConversationEvent(event, adapterRow, {
            // A message left over from before counts as of when it was accepted.
            now: context.admissionNow ?? recoveredJob?.createdAt ?? now,
            override,
          })
    if (!admission.allowed) {
      if (await editedSince()) return await judgeAgain()
      await markConnectorInboundJobHistoryOnly(inboundJob.id, admission.reason ?? "not_admitted", {
        now,
      })
      await appendAudit({
        adapterId: event.adapterId,
        kind: "inbound.policy_blocked",
        at: now,
        conversationKey: event.conversationKey,
        reason: admission.reason,
      })
      return "skipped"
    }

    // Notify work-triggering observers (waitReply, plugins, notifications)
    // ONLY after durable dedup, principal resolution, and conversation
    // admission have all succeeded, and never for crash-recovered replays.
    // One that waited while its connection was off is news to them once it is taken up.
    if (!offHold && (kept ? !kept.observed : !recoveredJob)) {
      if (kept) await markConnectorInboundJobKeptWhileOff(inboundJob.id, { observed: true })
      this.notifyInboundObservers(event)
    }

    // Post-acceptance media enrichment runs after durable persistence (so
    // platform ACK budgets are unaffected by attachment downloads) and also
    // runs during crash recovery if the host stopped before enrichment finished.
    if (acceptHooks?.afterAccepted) {
      await acceptHooks.afterAccepted().catch(() => undefined)
    } else if (recoveredJob || event.channelData?.backfilled) {
      const enricher = this.inboundMediaEnrichers.get(event.adapterId)
      if (enricher) {
        await enricher(event).catch(() => undefined)
      }
    }
    // A download can outlast a switch to another account. The message waits in
    // the database of the one it came to, and is taken up again there.
    if (!database.isActive()) return "skipped"

    // Enrich only admitted media under the current conversation and adapter policy.
    if (
      resolveImHostCapabilities({ adapter: adapterRow, override }).ocr &&
      hasOcrableInboundImage(event.segments)
    ) {
      await runInboundOcr(event).catch(() => undefined)
    }

    // ── Step 3.5: lifecycle auto-reopen (CRM, schema v83) ─────────────────────
    // A fresh inbound on a resolved or snoozed conversation reopens it
    // (Chatwoot behaviour). Only `create` events reach this point (edit /
    // delete / system short-circuited above), so this is genuinely a new
    // message. STRICT no-op for open / pending / absent status, so existing
    // routing for every adapter is unchanged. Best-effort — a lifecycle write
    // failure must never break the inbound pipeline.
    if (override && (override.status === "resolved" || override.status === "snoozed")) {
      await setStatus(event.conversationKey, "open", {
        sessionId: override.sessionId,
        newMessage: true,
      }).catch(() => undefined)
    }

    // ── Steps 3.6 / 3.7 / 4: SLA deadline, identity directory, character ──────
    // These three touch distinct Dexie tables (conversationOverrides /
    // platformIdentities / characters) and have no inter-dependency, so they
    // run concurrently. Step 3.5's lifecycle reopen above stays sequential —
    // it shares the override row with the SLA write, so it must settle first.
    //   • 3.6 response-SLA deadline (v83): stamp next-response deadline so the
    //     inbox SlaBadge can count down; quiet hours excluded (computeDueAt
    //     reuses the outbound-runner math). No-op when no SLA is configured.
    //   • 3.7 platform-identity directory (v83): record the sender for the
    //     contact-profile drawer + cross-platform identity merge.
    //   • 4 character lookup: only this result feeds downstream binding.
    // All three are best-effort — a write/read failure must never break the
    // inbound pipeline.
    const charId = conversationCharacterId(adapterRow, override)
    // Slice 1B: the SLA target falls back to the bot-wide default. Without an
    // override row the write needs the bound session id (`ensureRow`); a
    // first-ever inbound has none yet, so the runtime re-stamps right after
    // `createPlatformSession` via `stampSlaDeadline` (idempotent).
    const slaMinutes = override?.slaResponseMinutes ?? adapterRow.defaultSlaResponseMinutes
    const [, , character] = await Promise.all([
      // Taking a message up again is no new wait for its sender.
      slaMinutes && slaMinutes > 0 && kept === undefined
        ? (async () => {
            const sessionId =
              override?.sessionId ?? (await findSessionByConversationKey(event.conversationKey))?.id
            if (!sessionId) return
            await setSlaDue(
              event.conversationKey,
              {
                slaInboundMessageId: event.messageId,
                nextResponseDueAt: computeDueAt(
                  recoveredJob?.createdAt ?? now,
                  slaMinutes,
                  override?.quietHours ?? adapterRow.quietHours ?? null
                ),
              },
              sessionId
            )
          })().catch(() => undefined)
        : Promise.resolve(undefined),
      upsertIdentity({
        platform: event.platform,
        adapterId: event.adapterId,
        remoteUserId: event.sender.remoteUserId,
        displayName: event.sender.displayName,
        avatarUrl: event.sender.avatarUrl,
      }).catch(() => undefined),
      charId ? resolveCharacterById(charId).then((c) => c ?? null) : Promise.resolve(null),
    ])

    // ── Step 4.5: plugin onConnectorInbound (observe + veto + transform) ──────
    // A subscribed plugin may block this inbound (stop the turn) or rewrite its
    // segments before binding / policy / routing see it. A transform is
    // re-checked through the PII gate (fail-closed): a rewrite that would leak
    // PII is rejected and the original kept — a plugin can never smuggle PII
    // past the redaction line. Plugin errors are treated as allow upstream.
    try {
      const decision = offHold
        ? { action: "allow" as const }
        : await getPluginEventHooks().dispatchConnectorDecision("onConnectorInbound", {
            adapterId: event.adapterId,
            conversationKey: event.conversationKey,
            platform: event.platform,
            segments: event.segments,
            plainText: event.plainText,
            messageId: event.messageId,
          })
      if (decision.action === "block") {
        await appendAudit({
          adapterId: event.adapterId,
          kind: "plugin.inbound_blocked",
          at: now,
          conversationKey: event.conversationKey,
          reason: decision.reason ?? "plugin_blocked",
        })
        await markConnectorInboundJobHistoryOnly(inboundJob.id, "plugin_blocked", { now })
        return "skipped"
      }
      // Annotations ride along with allow / transform (a block returned above).
      // Already validated + capped by the dispatcher; persisted onto the
      // message row by `insertInboundMessage`.
      if (decision.labels?.length) {
        event = { ...event, inboundLabels: decision.labels }
        await appendAudit({
          adapterId: event.adapterId,
          kind: "plugin.inbound_annotated",
          at: now,
          conversationKey: event.conversationKey,
          reason: decision.labels.map((label) => `${label.source}:${label.key}`).join(","),
        })
      }
      if (decision.action === "transform") {
        const segments = decision.segments as MessageSegment[]
        if (hasNoLeakingPiiDeep(segments)) {
          event = { ...event, segments, plainText: segmentsToPlainText(segments) }
          await appendAudit({
            adapterId: event.adapterId,
            kind: "plugin.inbound_transformed",
            at: now,
            conversationKey: event.conversationKey,
          })
        } else {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "plugin.transform_pii_blocked",
            at: now,
            conversationKey: event.conversationKey,
            reason: "inbound_transform_pii",
          })
        }
      }
    } catch (err) {
      // Hook dispatch must never break the inbound pipeline.
      console.error("[connector-bus] onConnectorInbound dispatch failed", err)
    }

    event = {
      ...event,
      channelData: {
        ...event.channelData,
        activeRunDispatchMode: dispatchMode,
        ...(replyParentResolvedBy ? { replyParentResolvedBy } : {}),
      },
    }
    await updateConnectorInboundJobPayload(inboundJob.id, event, dispatchMode, { now })

    // ── Step 5: resolve binding ───────────────────────────────────────────────
    const resolved = resolveBinding({ adapter: adapterRow, character, override })

    // ── Step 6: evaluate policy ───────────────────────────────────────────────
    const threaded =
      "threadContinuation" in admission && admission.threadContinuation
        ? {
            ...resolved.trigger,
            rules: [
              ...resolved.trigger.rules,
              { kind: "channel-allowlist" as const, channelIds: [event.channel.id] },
            ],
          }
        : resolved.trigger
    // The rate limits had their say when it arrived: a backlog taken up all at
    // once is no flood.
    const trigger = kept
      ? {
          ...threaded,
          blockers: threaded.blockers.filter(
            ({ kind }) => kind !== "rate-limit" && kind !== "cooldown-after-bot-reply"
          ),
        }
      : threaded
    let evalResult = evaluatePolicy(trigger, event, this.policyState, now)
    let autoSpeakConsumesSlot = false
    const autoSpeakPolicy =
      !isPrivateConversation(event) && override?.groupAutoSpeak?.enabled && !evalResult.blocked
        ? override.groupAutoSpeak
        : undefined
    /** While the connection is off nobody asks an AI, so whether to answer can stay open. */
    let openWhileOff = offHold !== undefined && autoSpeakPolicy !== undefined
    if (!offHold && autoSpeakPolicy) {
      const autoSpeak = await evaluateGroupAutoSpeak({
        policy: autoSpeakPolicy,
        event,
        state: this.getGroupAutoSpeakState(event.conversationKey),
        now,
        judge: this.autoSpeakJudge,
      })
      if (!autoSpeak.directAddress) {
        if (!autoSpeak.speak) {
          evalResult = {
            matched: false,
            blocked: true,
            reason: `group_auto_speak:${autoSpeak.reason ?? "abstained"}`,
          }
        } else {
          if (
            !evalResult.matched &&
            resolveInboundActivationPolicy(adapterRow, override ?? undefined) === "always"
          ) {
            evalResult = { matched: true, blocked: false, reason: "group_auto_speak" }
          }
          autoSpeakConsumesSlot = autoSpeak.consumesAutoSpeakSlot === true
        }
      }
    }

    // ── Step 7: route ─────────────────────────────────────────────────────────
    // Routed from the composition axes, not from `mode`. `mode` cannot express
    // what a conversation actually stores: `setAssignee` and the SLA
    // `switchMode` step both write `autonomy`/`engagement` directly, and
    // `confirm` / `autopilot` have no legacy spelling at all — routed through
    // the three-value mirror they were unreachable.
    //
    // `rule: null` is exact here, not a shortcut: a `DispatchRuleAction` can
    // only redirect the character, team, workflow or sending bot. None of
    // those can turn a turn into a human hand-off, and the only thing a rule
    // could shift — `engagement` between `inline` and `background` — does not
    // change WHETHER the turn runs. The runtime resolves the same facade again
    // WITH the matched rule, where the target actually matters.
    const axes = resolveImEffectiveConfig({
      adapter: adapterRow,
      override,
      rule: null,
      system: {
        mode: resolved.mode,
        characterId: resolved.characterId,
        modeSource: resolved.modeSource,
      },
      scope: event.channel.kind,
    })
    let routed = routeInboundFromComposition({
      engagement: axes.engagement.effective,
      autonomy: axes.autonomy.effective,
      evalResult,
      storeUnmatchedInDraftMode: resolved.trigger.storeUnmatchedInDraftMode,
    })
    // Projected back to the legacy five-value decision the route handler and
    // every existing test speak. `requireAcceptance` survives the projection
    // as `draft-prepare`, which the runtime reads as "run, hold the product".
    let decision: RouteDecision = toRouteDecision(routed)

    // Fallback transcription for untexted voice notes (PG6): runs ONLY when the
    // conversation can actually invoke AI (never on blocked, `observe`/store-only,
    // or non-text-dropped messages), respects `mediaModelPolicy`, syncs
    // `event.plainText`, and re-evaluates text-dependent triggers & blockers
    // BEFORE Step 9.7 (`applyMediaModelGate`) PII-gates the transcript.
    if (
      hasTranscribableInboundVoice(event.segments) &&
      !evalResult.blocked &&
      axes.engagement.effective !== "human" &&
      axes.autonomy.effective !== "observe"
    ) {
      const hasTextDependentTrigger = trigger.rules.some(
        (rule) => rule.kind === "keyword" || rule.kind === "regex" || rule.kind === "slash-command"
      )
      const shouldTranscribeVoice =
        decision === "ai-run" ||
        decision === "draft-prepare" ||
        (!evalResult.matched && hasTextDependentTrigger)
      if (shouldTranscribeVoice && offHold) {
        openWhileOff = true
      } else if (shouldTranscribeVoice) {
        const sessionProviderOverride = await this.resolveSessionProviderOverride(
          event.conversationKey,
          override
        )
        const voicePolicy = resolveMediaModelPolicy({
          adapter: adapterRow,
          override,
          sessionProviderOverride,
          adapterDefaultProvider: adapterRow.defaultProvider,
          now,
        })
        const transcribed = await runInboundVoiceTranscription(event, {
          mediaModelPolicy: voicePolicy,
          preferredProviderId:
            override?.providerOverride ?? sessionProviderOverride ?? adapterRow.defaultProvider,
          preferredModelId: override?.modelOverride ?? adapterRow.defaultModel,
          grantedProviders: override?.mediaModelGrant?.providers,
        }).catch(() => false)
        if (transcribed) {
          event = { ...event, plainText: segmentsToPlainText(event.segments) }
          await updateConnectorInboundJobPayload(inboundJob.id, event, dispatchMode, { now })
          evalResult = evaluatePolicy(trigger, event, this.policyState, now)
          autoSpeakConsumesSlot = false
          if (
            !isPrivateConversation(event) &&
            override?.groupAutoSpeak?.enabled &&
            !evalResult.blocked
          ) {
            const autoSpeak = await evaluateGroupAutoSpeak({
              policy: override.groupAutoSpeak,
              event,
              state: this.getGroupAutoSpeakState(event.conversationKey),
              now,
              judge: this.autoSpeakJudge,
            })
            if (!autoSpeak.directAddress) {
              if (!autoSpeak.speak) {
                evalResult = {
                  matched: false,
                  blocked: true,
                  reason: `group_auto_speak:${autoSpeak.reason ?? "abstained"}`,
                }
              } else {
                if (
                  !evalResult.matched &&
                  resolveInboundActivationPolicy(adapterRow, override) === "always"
                ) {
                  evalResult = { matched: true, blocked: false, reason: "group_auto_speak" }
                }
                autoSpeakConsumesSlot = autoSpeak.consumesAutoSpeakSlot === true
              }
            }
          }
          routed = routeInboundFromComposition({
            engagement: axes.engagement.effective,
            autonomy: axes.autonomy.effective,
            evalResult,
            storeUnmatchedInDraftMode: resolved.trigger.storeUnmatchedInDraftMode,
          })
          decision = toRouteDecision(routed)
        }
      }
    }
    const refused = decision === "drop" || evalResult.blocked
    if (refused && (await editedSince())) return await judgeAgain()
    if (offHold && openWhileOff && refused && !evalResult.blocked) {
      await this.keepWhileOff(inboundJob.id, offHold, {
        workflowTriggers: await listeningWorkflowTriggers("trigger.connector.inbound"),
      })
      return "skipped"
    }
    try {
      await recordConnectorRouteGovernance({
        adapterId: event.adapterId,
        messageId: event.messageId,
        conversationKey: event.conversationKey,
        mode: resolved.mode,
        evaluation: evalResult,
        route: decision,
        decidedAt: now,
      })
    } catch (error) {
      await reportGovernanceProjectionFailure(
        {
          producer: "connector-route",
          operation: "record",
          subjectRef: {
            namespace: "cognia",
            type: "connector-route",
            id: `${event.adapterId}:${event.messageId}`,
          },
          occurredAt: now,
        },
        error
      )
    }

    // ── Step 8: policy state bookkeeping ──────────────────────────────────────
    if (
      autoSpeakConsumesSlot &&
      override?.groupAutoSpeak?.enabled &&
      (decision === "ai-run" || decision === "draft-prepare")
    ) {
      recordGroupAutoSpeak(
        this.getGroupAutoSpeakState(event.conversationKey),
        now,
        groupAutoSpeakRetentionMs(override.groupAutoSpeak)
      )
    }
    if (evalResult.blocked || kept) {
      // No-op for state — blocked events don't reset cooldowns, and one that
      // waited while its connection was off counted when it arrived.
    } else {
      // Update the rate-limit bucket, pruning on write to the 60 s window the
      // `rate-limit` blocker evaluates (mirrors recordBotReply's prune-on-write)
      // so the map cannot grow without bound across long-lived sessions.
      const map = this.policyState.recentByUserAndChannel
      const bucketKey = rateBucketKey(event)
      const cutoff = now - RATE_BUCKET_WINDOW_MS
      map[bucketKey] = [...(map[bucketKey] ?? []).filter((t) => t > cutoff), now]
      for (const key in map) {
        if (key === bucketKey) continue
        const kept = map[key].filter((t) => t > cutoff)
        if (kept.length === 0) delete map[key]
        else if (kept.length !== map[key].length) map[key] = kept
      }
    }
    // Judged again, it is still one message, and must not find itself in its own way.
    forgetCounted = () => {
      const less = (times: number[]) => {
        const own = times.lastIndexOf(now)
        return times.filter((_, index) => index !== own)
      }
      const bucketKey = rateBucketKey(event)
      const recent = this.policyState.recentByUserAndChannel[bucketKey]
      if (recent && !evalResult.blocked && !kept)
        this.policyState.recentByUserAndChannel[bucketKey] = less(recent)
      if (autoSpeakConsumesSlot) {
        const speakState = this.getGroupAutoSpeakState(event.conversationKey)
        speakState.recentSpeakAt = less(speakState.recentSpeakAt)
      }
    }

    // ── Step 9: audit ─────────────────────────────────────────────────────────
    if (evalResult.blocked) {
      // Rate-limit trips get their own series. Outbound has had
      // `rate_limit.tripped` since the beginning; inbound only ever wrote an
      // audit row, so "one tenant is flooding us" was invisible on the
      // dashboard the runbook points at.
      if (evalResult.reason?.startsWith("rate-limit")) {
        recordConnectorMetric("lark_inbound_rate_limited_total")
      }
      await appendAudit({
        adapterId: event.adapterId,
        kind: "inbound.policy_blocked",
        at: now,
        conversationKey: event.conversationKey,
        reason: evalResult.reason,
      })
    } else if (decision !== "drop") {
      await appendAudit({
        adapterId: event.adapterId,
        kind: "inbound.received",
        at: now,
        conversationKey: event.conversationKey,
      })
    }

    if (refused) {
      await markConnectorInboundJobHistoryOnly(
        inboundJob.id,
        evalResult.blocked ? "policy_blocked" : "routing_dropped",
        { now }
      )
      // A policy block already has its own audit row above. A routing drop had
      // none — it was recorded only as a generic history-only job, which left
      // "the bot saw my message and said nothing" with no explanation anywhere
      // an operator could read.
      if (!evalResult.blocked) {
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.routing_dropped",
          at: now,
          conversationKey: event.conversationKey,
          reason: evalResult.reason,
          fields: { mode: resolved.mode, matched: evalResult.matched },
        }).catch(() => undefined)
      }
    }

    if (offHold && !refused) {
      await this.keepWhileOff(
        inboundJob.id,
        offHold,
        { workflowTriggers: await listeningWorkflowTriggers("trigger.connector.inbound") },
        () => this.storeUnanswered(inboundJob.id, event, resolved, override, adapterRow)
      )
      return "skipped"
    }

    // ── Step 9.6: sibling-bot anti-loop guard ────────────────────────────────
    // Deliberately here and not in the transport gate. Everything above has
    // already run, so the message is durably stored and its route is known;
    // that means a suppressed sibling message still appears in history, and the
    // per-chat interplay budget is spent ONLY when a response is genuinely
    // about to be enqueued. In the old placement a sibling posting into a
    // blocked chat, or one whose trigger matched nothing, burned budget anyway.
    if (decision !== "drop" && !evalResult.blocked && (!event.kind || event.kind === "create")) {
      // A bot that is a room member's voice answers only as that member, so
      // its own conversation in the same chat runs no turn (ADR-0252).
      const voiceRoom = await personaVoiceRoomOf(event, adapterRow, PERSONA_VOICE_DEPS).catch(
        () => undefined
      )
      if (voiceRoom) {
        await markConnectorInboundJobHistoryOnly(inboundJob.id, "persona_voice", { now })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.persona_voice_held",
          at: now,
          conversationKey: event.conversationKey,
          fields: { roomConversationKey: voiceRoom },
        }).catch(() => undefined)
        return "skipped"
      }

      const classification = await classifySiblingSender(event).catch(
        (): SiblingClassification => ({ kind: "identity_unknown", unverifiedAdapterIds: [] })
      )
      const policy = adapterRow.siblingBotPolicy ?? "ignore"

      // There is no "guard off" setting: both policies suppress or meter a
      // sibling, so neither can tolerate a sender it cannot classify. Note this
      // only triggers when another enabled same-platform instance actually
      // exists and lacks an identity — a lone bot never reaches here.
      if (classification.kind === "identity_unknown") {
        // We cannot prove the sender is a human, and the guard is switched on.
        // Fail closed: keep the message, skip the turn, and name the instances
        // whose identity probe has to succeed before this resolves itself.
        await markConnectorInboundJobHistoryOnly(inboundJob.id, "sibling_identity_unknown", {
          now,
        })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.sibling_identity_unknown",
          at: now,
          conversationKey: event.conversationKey,
          fields: { unverifiedAdapterIds: classification.unverifiedAdapterIds },
        }).catch(() => undefined)
        return "skipped"
      }

      if (classification.kind === "sibling") {
        if (policy === "ignore") {
          await markConnectorInboundJobHistoryOnly(inboundJob.id, "sibling_bot_ignored", { now })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.sibling_bot_ignored",
            at: now,
            conversationKey: event.conversationKey,
            fields: { siblingAdapterId: classification.row.id },
          }).catch(() => undefined)
          return "skipped"
        }
        if (policy === "respond") {
          // Our own reply coming back through the bot that carried it is
          // already in this conversation: answering it would be talking to
          // ourselves. (Under "ignore" it is history only anyway.)
          const echo = await findRespondViaEcho(
            event,
            classification.row.id,
            RESPOND_VIA_ECHO_DEPS
          ).catch(() => undefined)
          if (echo) {
            await markConnectorInboundJobHistoryOnly(inboundJob.id, "respond_via_echo", { now })
            await appendAudit({
              adapterId: event.adapterId,
              kind: "inbound.respond_via_echo",
              at: now,
              conversationKey: event.conversationKey,
              fields: { siblingAdapterId: classification.row.id, outboundJobId: echo.id },
            }).catch(() => undefined)
            return "skipped"
          }
          const budget = adapterRow.botInterplayBudget ?? DEFAULT_BOT_INTERPLAY_BUDGET
          const chatId = event.channel.platformChannelId ?? event.channel.id
          if (!consumeSiblingInterplayBudget(event.adapterId, chatId, budget, now)) {
            await markConnectorInboundJobHistoryOnly(
              inboundJob.id,
              "sibling_bot_budget_exhausted",
              { now }
            )
            await appendAudit({
              adapterId: event.adapterId,
              kind: "inbound.sibling_bot_budget_exhausted",
              at: now,
              conversationKey: event.conversationKey,
              fields: { siblingAdapterId: classification.row.id, budget },
            }).catch(() => undefined)
            return "skipped"
          }
        }
      }
    }

    // ── Step 9.7: media model gate ───────────────────────────────────────────
    // Decide ONCE what this turn's attachments may hand to a model, and stamp
    // it on the event. `inboundEventToSendContent` is the only place inbound
    // bytes can become model input, and it reads this stamp — so a photo, voice
    // note or contract does not reach a third party because a bot happened to
    // be in the chat.
    //
    // Runs after the routing decision for the same reason as the sibling guard:
    // there is nothing to decide about a message no model will ever see. The
    // PII re-gate on extracted text does mutate the event, so it has to happen
    // before the prompt is built.
    if (decision !== "drop" && !evalResult.blocked) {
      const sessionProviderOverride = await this.resolveSessionProviderOverride(
        event.conversationKey,
        override
      )
      const mediaPolicy = resolveMediaModelPolicy({
        adapter: adapterRow,
        override,
        sessionProviderOverride,
        adapterDefaultProvider: adapterRow.defaultProvider,
        now,
      })
      const mediaDecision = applyMediaModelGate(event, mediaPolicy)
      // Persist the post-gate sanitized event so crash-recovered workflow
      // fan-outs never read back PII-blocked local OCR/transcript text from
      // the earlier pre-gate job snapshot.
      await updateConnectorInboundJobPayload(inboundJob.id, event, dispatchMode, { now })
      for (const block of mediaDecision.blocked) {
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.media_model_blocked",
          at: now,
          conversationKey: event.conversationKey,
          reason: block.reason,
          fields: { segmentType: block.segmentType, policy: mediaDecision.policy },
        }).catch(() => undefined)
      }
      // Ask, once, when a grant is what would unblock this. `pii_gate` is not
      // grant-fixable — that text failed redaction, and consent to send media
      // is not consent to send the identifiers inside it.
      //
      // Only where a turn actually runs. `manual-store` and `store-only` mean
      // the work belongs to a person and no model will be invoked, so a consent
      // card there is a bot the operator silenced speaking up to ask permission
      // for something it will never do — and collecting a grant with nothing to
      // unblock. The gate itself still runs above: the stamp has to be on the
      // event either way.
      const turnWillRun = decision === "ai-run" || decision === "draft-prepare"
      const grantWouldHelp =
        turnWillRun &&
        mediaDecision.blocked.some(
          (block) => block.reason === "no_local_text" || block.reason === "provider_not_granted"
        )
      if (grantWouldHelp) {
        await this.maybeRequestMediaGrant(
          event,
          adapterRow,
          override,
          now,
          sessionProviderOverride
        ).catch(() => undefined)
      }
    }

    // Host safety runs after plugin transforms, before model-producing commands, before
    // every execution consumer (including live steering and automation fan-out).
    if (decision !== "drop" && !evalResult.blocked) {
      const safety = inspectConnectorEvent(event, axes.contentSafety.injectionProtection.effective)
      if (safety.action !== "allow") {
        await markConnectorInboundJobHistoryOnly(inboundJob.id, "content_safety_blocked", { now })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.policy_blocked",
          at: now,
          conversationKey: event.conversationKey,
          reason: "content_safety_blocked",
          fields: { sourceMessageId: event.messageId, reasonCodes: safety.reasonCodes },
        })
        return "skipped"
      }
    }

    // ── Step 9.5: help / welcome short-circuit (cross-provider) ──────────────
    // A help-trigger message serves a help card and skips the AI turn +
    // workflow fan-out entirely. Otherwise, the first inbound on a fresh
    // conversation gets a one-time welcome card (deduped per conversation)
    // BEFORE the normal reply, so onboarding lands ahead of the answer.
    // Both are best-effort: a help/welcome failure must never break the
    // inbound pipeline.
    if (decision !== "drop" && !evalResult.blocked) {
      const command = parseControlCommand(event.plainText)
      const ownsCommand =
        adapterRow.controlCommands?.enabled !== false &&
        command.kind !== "not-a-command" &&
        command.name !== "help"
      let claim: RouteHandlerContext["claim"]
      try {
        if (await editedSince()) return await judgeAgain()
        if (
          await maybeHandleRunControlFollowUp(event, adapterRow, {
            allowSteer: decision === "ai-run",
          })
        ) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.received",
            at: Date.now(),
            conversationKey: event.conversationKey,
            reason: "lark_follow_up_control",
            fields: { sourceMessageId: event.messageId },
          })
          await completeConnectorInboundJob(inboundJob.id, { now: Date.now() })
          return "executed"
        }
        if (ownsCommand) {
          const acquired = await claimConnectorInboundJob(inboundJob.id, {
            leaseOwner: this.inboundLeaseOwner,
            leaseMs: INBOUND_JOB_LEASE_MS,
          })
          if (!acquired) return "deduped"
          claim = { leaseOwner: this.inboundLeaseOwner, attempts: acquired.attempts }
          // The claim freezes what is executed; a later edit starts nothing anew.
          if (await editedSince()) return await judgeAgain(claim)
        }
        if (
          await maybeHandleControlCommand(event, adapterRow, override ?? undefined, resolved, {
            inboundJobId: inboundJob.id,
          })
        ) {
          await completeConnectorInboundJob(inboundJob.id, { claim, now: Date.now() })
          return "executed"
        }
        if (await maybeHandleHelpCommand(event, adapterRow)) {
          await completeConnectorInboundJob(inboundJob.id, { now: Date.now() })
          return "executed"
        }
      } catch (err) {
        const reason =
          err instanceof LarkFollowUpControlDispatchError
            ? err.recoveryReason
            : ownsCommand
              ? "control_command_failed"
              : "help_dispatch_failed"
        const message = err instanceof Error ? err.message : String(err)
        if (reason !== "help_dispatch_failed") {
          await markConnectorInboundJobRecoveryRequired(inboundJob.id, reason, {
            claim,
            pendingOnly: !claim,
            error: message,
          })
        }
        await appendAudit({
          adapterId: event.adapterId,
          kind: "adapter.error",
          at: Date.now(),
          conversationKey: event.conversationKey,
          reason,
          message,
        })
        if (reason !== "help_dispatch_failed") return "failed"
      }
      await maybeSendWelcome(event, adapterRow).catch(() => undefined)
    }

    // ── Step 10: route handler (enqueued per conversation, NOT awaited) ──────
    // Thread the already-fetched adapter + override rows so the runtime's
    // ai-run path reuses them instead of re-reading the same immutable rows.
    //
    // The route handler runs the ENTIRE model turn (up to the 15-min connector
    // turn timeout). Awaiting it here held the adapter's transport for-await
    // loop hostage: when an ask-tier tool suspended the turn on a HITL
    // approval, the user's Allow click arrived as another envelope on the SAME
    // blocked loop, so the approval could only be processed after the TTL
    // auto-deny — and one slow turn head-of-line-blocked every other
    // conversation on the adapter. Chaining the turn onto a per-conversation
    // FIFO preserves same-conversation ordering, lets other conversations run
    // in parallel, and frees the loop so `dispatchConnectorCallback` (approval
    // clicks) executes while a turn is suspended.
    // Preserve the accepted consumer across restart, even if a responder was
    // installed after an observer-only job entered the durable queue.
    let responderOwnsJob =
      Boolean(this.routeHandler) && !inboundJob.automationFanOut?.completeJobOnSettle
    const automationAccepted =
      !evalResult.blocked &&
      decision !== "drop" &&
      (await acceptConnectorAutomationFanOut(inboundJob.id, {
        completeJobOnSettle: !responderOwnsJob,
        workflowTriggers:
          kept?.workflowTriggers ?? (await listeningWorkflowTriggers("trigger.connector.inbound")),
      }))
    if (responderOwnsJob) {
      // Recovery may have collected its snapshot before another pipeline
      // committed observer-only intake. The durable owner wins that race.
      const committed = await getDb().connectorInboundJobs.get(inboundJob.id)
      responderOwnsJob = Boolean(committed && !committed.automationFanOut?.completeJobOnSettle)
    }
    if (responderOwnsJob && decision !== "drop") {
      await this.enqueueRouteHandlerTurn(
        inboundJob.id,
        event,
        decision,
        resolved,
        override,
        adapterRow,
        automationAccepted
      )
    }

    // ── Step 11: workflow fan-out (enqueued per conversation, NOT awaited) ───
    // Workflows subscribed to `trigger.connector.inbound` get the event
    // payload regardless of the routing decision — a workflow may want
    // to react to a draft-mode message just as much as an ai-run one.
    // Fan-out is suppressed when the policy gate blocked the event so
    // we don't bypass the rate-limit / cooldown rules indirectly.
    //
    // We DO suppress fan-out for `decision === "drop"` because dropped
    // events leave no StoredMessage for the workflow to act on, and
    // every existing trigger expects a real conversation context.
    //
    // When no route handler owns this job, the fan-out is its only consumer, so
    // the durable completion rides the same chain — a crash mid-workflow must
    // still leave the job resumable by `resumeDurableInboundJobs`.
    if (automationAccepted) {
      this.enqueueAutomationFanOut(inboundJob, { completeJob: !responderOwnsJob })
    } else if (!responderOwnsJob) {
      await completeConnectorInboundJob(inboundJob.id, { now: Date.now() })
    }
    return decision === "drop" || evalResult.blocked ? "skipped" : "executed"
  }

  /**
   * Hand an admitted inbound message to the Bot control plane, through the
   * `bot-dispatch` port (the bot module imports its source on first use, so a
   * deployment with no Bot installed does not pay for the control plane's
   * module graph on every message). With no bot module there is nothing to
   * hand it to, so the transfer is done.
   */
  private async dispatchBotFanOut(
    event: NormalizedInboundEvent,
    acceptedAt: number,
    installationIds?: string[]
  ): Promise<BotConnectorInboundResult> {
    const bots = await loadPort("bot-dispatch")
    if (!bots) return {}
    return bots.connectorInbound({
      event,
      acceptedAt,
      ...(installationIds ? { installationIds } : {}),
    })
  }

  /**
   * Chain the hand-off of one recorded message to its observers onto the
   * conversation's fan-out FIFO and return immediately. The queue holds the
   * record's id only: {@link handOffAutomation} reads the message when its turn
   * comes, so an edit or a recall in between counts. Depth is capped at
   * {@link MAX_TURN_QUEUE_DEPTH} (the same bound the turn queue uses); beyond it
   * the durable receipt waits with an audit rather than growing without limit.
   * Entries are deleted once their tail settles.
   *
   * `completeJob` when no route-handler turn owns the inbound job's lifecycle.
   */
  private enqueueAutomationFanOut(
    job: ConnectorInboundJobRow,
    options: { completeJob?: boolean } = {}
  ): boolean {
    const { id, adapterId, conversationKey, sourceMessageId } = job
    if (this.automationFanOutInFlight.has(id)) return true
    const acceptedAt = job.automationFanOut?.acceptedAt ?? job.createdAt
    const owedSince = job.automationFanOut ? observersOwedSince(job.automationFanOut) : acceptedAt
    const key = automationLane(job)
    let queue = this.fanOutQueues.get(key)
    if (!queue) {
      queue = { tail: Promise.resolve(), depth: 0 }
      this.fanOutQueues.set(key, queue)
    }
    if (queue.depth >= MAX_TURN_QUEUE_DEPTH) {
      void appendAudit({
        adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey,
        reason: "workflow_fanout_queue_overflow",
        message: `deferred workflow fan-out for message ${sourceMessageId} (${queue.depth} fan-outs queued)`,
      }).catch(() => undefined)
      return false
    }
    queue.depth += 1
    this.automationFanOutInFlight.add(id)
    let settled = false
    const step: Promise<void> = queue.tail
      .catch(() => undefined)
      .then(async () => {
        settled = await this.handOffAutomation({
          id,
          adapterId,
          conversationKey,
          acceptedAt,
          owedSince,
        })
        if (settled && options.completeJob)
          await completeConnectorInboundJob(id, { now: Date.now() })
      })
      .catch((err) => {
        // The chain must never reject, or one failure would poison every later
        // fan-out on this conversation. The receipt stays pending and is retried.
        console.error("[connector-bus] workflow fan-out chain failed", err)
      })
      .finally(() => {
        this.automationFanOutInFlight.delete(id)
        if (this.fanOutQueues.get(key) !== queue) return
        queue.depth -= 1
        if (queue.depth === 0 && queue.tail === step) this.fanOutQueues.delete(key)
        if (settled && queue.depth === 0) void this.resumeAutomationFanOuts().catch(() => undefined)
      })
    queue.tail = step
    return true
  }

  /**
   * Hand one recorded message to the observers it is still owed to. `true` once
   * the receipt is settled; `false` when some of them get it later: a Bot that
   * is not ready, a workflow that could not be started, or one that has yet to
   * take an earlier message. Throws when a transfer failed: the receipt stays
   * pending, without the observers that already have the message.
   */
  private async handOffAutomation(job: {
    id: string
    adapterId: string
    conversationKey: string
    acceptedAt: number
    owedSince: number
  }): Promise<boolean> {
    const { id, adapterId, conversationKey, acceptedAt, owedSince } = job
    let gaveUpOn: Record<string, string> = {}
    while (await waitForConversationAutomation(conversationKey, owedSince)) {
      const adapter = await getAdapterInstance(adapterId)
      const offHold = adapter && offPeriodHold(adapter, owedSince)
      if (offHold === "wait") return false
      if (offHold === "record") break
      const override = (await readForResolution(conversationKey)) ?? null
      const sessionProviderOverride = adapter
        ? await this.resolveSessionProviderOverride(conversationKey, override)
        : undefined
      const owed = await beginConnectorAutomationHandOff(id)
      if (!owed) return true
      const event = structuredClone(owed.event)
      const gesture = event.kind === "system"
      // Re-apply the media model & PII gate under current policy on every
      // fan-out (including crash recovery of pre-gate snapshots).
      if (adapter && !gesture) {
        applyMediaModelGate(
          event,
          resolveMediaModelPolicy({
            adapter,
            override,
            sessionProviderOverride,
            adapterDefaultProvider: adapter.defaultProvider,
            now: Date.now(),
          })
        )
      }
      if (!gesture && !(await this.executionContentAllowed(event, adapter ?? undefined))) break
      const [workflows, bots] = await Promise.allSettled([
        owed.taken.workflows
          ? ({ owed: {}, failed: {} } satisfies WorkflowStarts)
          : gesture
            ? this.dispatchSystemTriggers(event, { id, adapter }, acceptedAt, owed)
            : this.fanOutWorkflowTriggers(
                event,
                { id, adapter },
                acceptedAt,
                adapter && conversationCharacterId(adapter, override),
                owed
              ),
        // Bots take messages only.
        owed.taken.bots || gesture
          ? ({} as BotConnectorInboundResult)
          : this.dispatchBotFanOut(event, acceptedAt, owed.retryInstallationIds),
      ])
      const botResult = bots.status === "fulfilled" ? bots.value : undefined
      const waiting = botResult?.deferred ? [] : (botResult?.retryInstallationIds ?? [])
      const starts = workflows.status === "fulfilled" ? workflows.value : undefined
      const retries = Object.values<number>(starts?.owed ?? {}).filter((attempts) => attempts > 0)
      const workflowsTaken = starts !== undefined && Object.keys(starts.owed).length === 0
      gaveUpOn = starts?.failed ?? {}
      const botsTaken = botResult !== undefined && !botResult.deferred && waiting.length === 0
      if (workflowsTaken && botsTaken) break
      const now = Date.now()
      const age = now - acceptedAt
      if (workflowsTaken && waiting.length > 0 && age >= INBOUND_HISTORY_RETENTION_MS) {
        await appendAudit({
          adapterId,
          kind: "adapter.error",
          at: now,
          conversationKey,
          reason: "bot_never_registered",
          fields: { inboundJobId: id, installationIds: waiting },
        }).catch(() => undefined)
        break
      }
      const delays = [
        ...retries.map((attempts) => WORKFLOW_RETRY_DELAYS_MS[attempts - 1]!),
        // Wait as long again as the message has waited, within bounds: a plugin
        // that is loading registers in seconds, one that is off in days.
        ...(waiting.length > 0
          ? [Math.min(BOT_RETRY_MAX_MS, Math.max(BOT_RETRY_MIN_MS, age))]
          : []),
      ]
      await deferConnectorAutomationFanOut(id, {
        taken: {
          ...(workflowsTaken ? { workflows: true as const } : {}),
          ...(botsTaken ? { bots: true as const } : {}),
        },
        ...(waiting.length > 0 ? { retryInstallationIds: waiting } : {}),
        ...(starts && !workflowsTaken ? { workflowAttempts: starts.owed } : {}),
        ...(Object.keys(gaveUpOn).length > 0 ? { failedWorkflows: gaveUpOn } : {}),
        ...(starts && delays.length > 0 ? { retryAt: now + Math.min(...delays) } : {}),
      })
      gaveUpOn = {}
      if (workflows.status === "rejected") throw workflows.reason
      if (bots.status === "rejected") throw bots.reason
      if (waiting.length > 0 || !workflowsTaken) return false
      // A pause got in first: wait it out and hand the message over again.
    }
    await settleConnectorAutomationFanOut(id, gaveUpOn)
    return true
  }

  /**
   * Start a turn this host owes an IM room (ADR-0249, ADR-0177): a
   * Squad's result for the member that handed it the work. It is queued
   * behind whatever the group sent before it, on the conversation's own turn
   * queue, and the route handler answers it as a room turn addressed to
   * `targetMemberIds`. `true` once the room has the turn, which a second send
   * of the same delivery also is: the delivery id is the turn's message id.
   * `false` when the conversation's bot is off or no responder runs here.
   *
   * Nobody in the group wrote it, so it passes no admission and no trigger:
   * the result is owed. A room the conversation put to sleep stores it and
   * answers nobody, as an asleep desktop room does.
   */
  async enqueueAutomatedRoomTurn(input: AutomatedRoomTurnInput): Promise<boolean> {
    // The bot's own id, as the conversation's newest platform message named it.
    const latest = await latestConversationInboundJob(
      input.binding.conversationKey,
      (job) => job.adapterId === input.binding.adapterId && !claimsAutomatedRoomTurn(job.event)
    ).catch(() => undefined)
    const event = buildAutomatedRoomTurnEvent(input, latest?.event.selfId ?? "", Date.now())
    return this.runAutomatedRoomTurn(event)
  }

  /** Whether no turn of the conversation is running or queued on this host. */
  isConversationTurnIdle(conversationKey: string): boolean {
    return !this.turnQueues.has(conversationKey)
  }

  /**
   * Hear when a conversation's last queued turn settles: its turn boundary,
   * where a result owed to the room may start the next turn. Returns an
   * unsubscribe.
   */
  onConversationTurnsIdle(listener: (conversationKey: string) => void): () => void {
    this.turnIdleListeners.add(listener)
    return () => {
      this.turnIdleListeners.delete(listener)
    }
  }

  private async runAutomatedRoomTurn(
    event: NormalizedInboundEvent,
    recoveredJob?: ConnectorInboundJobRow
  ): Promise<boolean> {
    const now = Date.now()
    const adapterRow = await getAdapterInstance(event.adapterId)
    if (!adapterRow || !this.routeHandler) return false
    const offHold = recoveredJob
      ? messageOffHold(adapterRow, recoveredJob)
      : offPeriodHold(adapterRow, now)
    if (offHold === "wait") return false
    if (offHold === "record" && recoveredJob) {
      await this.fileAsRecord(recoveredJob.id)
      return true
    }
    // W07: check queue capacity BEFORE inserting an inbound job for automated
    // room turns so an overflow never poisons the delivery idempotency key.
    if (!recoveredJob) {
      const existingQueue = this.turnQueues.get(event.conversationKey)
      if (existingQueue && existingQueue.depth >= MAX_TURN_QUEUE_DEPTH) return false
    }
    let job = recoveredJob
    if (!job) {
      const ensured = await ensureConnectorInboundJob(event, "queue", { now })
      // Sent before: that turn is this delivery's.
      if (!ensured.inserted) return true
      job = ensured.job
    }
    const override = (await readForResolution(event.conversationKey)) ?? null
    const charId = conversationCharacterId(adapterRow, override)
    const character = charId ? ((await resolveCharacterById(charId)) ?? null) : null
    const resolved = resolveBinding({ adapter: adapterRow, character, override })
    let decision: RouteDecision = "manual-store"
    if (resolveInboundActivationPolicy(adapterRow, override ?? undefined) !== "off") {
      const axes = resolveImEffectiveConfig({
        adapter: adapterRow,
        override,
        rule: null,
        system: {
          mode: resolved.mode,
          characterId: resolved.characterId,
          modeSource: resolved.modeSource,
        },
        scope: event.channel.kind,
      })
      decision = toRouteDecision(
        routeInboundFromComposition({
          engagement: axes.engagement.effective,
          autonomy: axes.autonomy.effective,
          evalResult: { matched: true, blocked: false },
          storeUnmatchedInDraftMode: resolved.trigger.storeUnmatchedInDraftMode,
        })
      )
    }
    if (decision === "drop") decision = "manual-store"
    await appendAudit({
      adapterId: event.adapterId,
      kind: "inbound.received",
      at: now,
      conversationKey: event.conversationKey,
      reason: "automated_room_turn",
      fields: { inboundJobId: job.id, decision },
    }).catch(() => undefined)
    return this.enqueueRouteHandlerTurn(job.id, event, decision, resolved, override, adapterRow)
  }

  /**
   * Chain a route-handler turn onto the conversation's FIFO. Depth is capped
   * at {@link MAX_TURN_QUEUE_DEPTH}; beyond it there is no turn, only an
   * `adapter.error` / `turn_queue_overflow` audit, a notice in the chat and,
   * for a message that waits for an answer, an entry in the inbox's recovery
   * list. Queue entries are deleted once their tail settles so the map stays
   * bounded. `automations`: observers get the message whatever happens here.
   */
  private async enqueueRouteHandlerTurn(
    inboundJobId: string,
    event: NormalizedInboundEvent,
    decision: RouteDecision,
    resolved: ResolvedBinding,
    override: ConversationOverrideRow | null,
    adapterRow: AdapterInstanceRow,
    automations = false
  ): Promise<boolean> {
    const key = event.conversationKey
    let queue = this.turnQueues.get(key)
    if (!queue) {
      queue = { tail: Promise.resolve(), depth: 0 }
      this.turnQueues.set(key, queue)
    }
    if (queue.depth >= MAX_TURN_QUEUE_DEPTH) {
      if ((await getDb().connectorInboundJobs.get(inboundJobId))?.keptWhileOff) {
        // A person asked for this backlog, so it takes as long as it takes.
        this.strand(key)
        return false
      }
      const overflowAt = Date.now()
      void appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: overflowAt,
        conversationKey: key,
        reason: "turn_queue_overflow",
        message: `no turn for inbound message ${event.messageId} (${queue.depth} turns queued)`,
      }).catch(() => undefined)
      const automatedTurn = claimsAutomatedRoomTurn(event)
      // Somebody waits for this answer: the operator can still have it given,
      // without the automations below getting the message a second time.
      const recoverable =
        (decision === "ai-run" || decision === "draft-prepare") &&
        !automatedTurn &&
        (await conversationInboundJobs(key, "recovery_required").count()) < MAX_PARKED_OVERFLOW &&
        (await markConnectorInboundJobRecoveryRequired(inboundJobId, "pending_limit_exceeded", {
          pendingOnly: true,
        }))
      if (!recoverable)
        await markConnectorInboundJobHistoryOnly(inboundJobId, "pending_limit_exceeded")
      // W07: emit a coalesced task-level rejection receipt for interactive turns
      // (suppressed for silent/muted conversations and automated room turns).
      const interactiveTurn =
        (decision === "ai-run" || decision === "draft-prepare") &&
        !automatedTurn &&
        adapterRow.muted !== true &&
        override?.muted !== true
      const lastNotifiedAt = this.turnOverflowNotifiedAt.get(key) ?? 0
      if (interactiveTurn && overflowAt - lastNotifiedAt >= TURN_OVERFLOW_NOTICE_COOLDOWN_MS) {
        this.turnOverflowNotifiedAt.set(key, overflowAt)
        const noticeText = turnOverflowNotice({ recoverable, automations })
        void import("./delivery-gateway")
          .then(({ enqueueGoverned }) =>
            enqueueGoverned({
              personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
              adapterId: event.adapterId,
              conversationKey: key,
              request: {
                conversationRef: event.conversationRef,
                deliveryTarget: deliveryTargetFromEvent(event),
                ...(event.messageId ? { replyTo: { messageId: event.messageId } } : {}),
                segments: [{ type: "text", text: noticeText }],
                metadata: {
                  idempotencyKey: `turn-overflow:${event.adapterId}:${key}:${event.messageId}`,
                },
              },
              source: "ai-run",
              authorization: { kind: "origin-reply", inboundConversationKey: key },
            })
          )
          .catch(() => undefined)
      }
      return false
    }
    // Live-steer and steer-replay are valid ONLY when the conversation's
    // current route decision is still `ai-run`. Tightening to Silent
    // (`manual-store` / `store-only`) or Draft (`draft-prepare`) while an
    // earlier run is in flight must never inject subsequent messages into that
    // auto-acting run.
    const steerAllowedForDecision = decision === "ai-run"
    const wantsLiveSteer =
      steerAllowedForDecision &&
      queue.depth > 0 &&
      event.channelData?.activeRunDispatchMode === "steer" &&
      this.liveSteerHandler !== null
    const liveSteerPayloadSafe =
      !wantsLiveSteer ||
      hasNoLeakingPiiDeep({ plainText: event.plainText, segments: event.segments })
    if (wantsLiveSteer && liveSteerPayloadSafe && this.liveSteerHandler) {
      const liveSteer = await this.liveSteerHandler(event)
      if (liveSteer.accepted) {
        if (liveSteer.executionRunId) {
          void recordAbsorbedRequester(liveSteer.executionRunId, connectorRequester(event)).catch(
            () => undefined
          )
        }
        await completeConnectorInboundJob(inboundJobId, {
          executionRunId: liveSteer.executionRunId,
          now: Date.now(),
        })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.received",
          at: Date.now(),
          conversationKey: key,
          reason: "inbound_live_steered",
          fields: { inboundJobId, executionRunId: liveSteer.executionRunId },
        }).catch(() => undefined)
        return true
      }
      if (liveSteer.activeRun) {
        event = {
          ...event,
          channelData: { ...event.channelData, dispatchIntent: "steer-replay" },
        }
        await updateConnectorInboundJobPayload(inboundJobId, event, "steer")
      }
    } else if (
      steerAllowedForDecision &&
      queue.depth > 0 &&
      event.channelData?.activeRunDispatchMode === "steer"
    ) {
      if (wantsLiveSteer && !liveSteerPayloadSafe) {
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.policy_blocked",
          at: Date.now(),
          conversationKey: key,
          reason: "live_steer_pii_blocked",
          fields: { inboundJobId },
        }).catch(() => undefined)
      }
      event = {
        ...event,
        channelData: { ...event.channelData, dispatchIntent: "steer-replay" },
      }
      await updateConnectorInboundJobPayload(inboundJobId, event, "steer")
    }
    const isFirst = queue.depth === 0
    if (!isFirst && !override?.activeSessionId) {
      const session = await findActiveSessionForConversation(key, override ?? undefined)
      if (session)
        override = {
          createdAt: Date.now(),
          updatedAt: Date.now(),
          id: override?.id ?? `queued:${inboundJobId}`,
          conversationKey: key,
          sessionId: session.id,
          ...override,
          activeSessionId: session.id,
        }
    }
    queue.depth += 1
    this.turnJobs.add(inboundJobId)
    const previousTail = queue.tail
    const started = isFirst
      ? this.startRouteHandlerTurn(inboundJobId, event, decision, resolved, override, adapterRow)
      : undefined
    const completion = started
      ? started.then((turn) => turn.completion).catch(() => undefined)
      : previousTail
          .catch(() => undefined)
          .then(() =>
            this.runRouteHandlerTurn(inboundJobId, event, decision, resolved, override, adapterRow)
          )
    // Cleanup runs in `.finally` so a claim failure or unexpected error
    // can never leave `queue.tail` rejected or leak `queue.depth` and stall
    // subsequent messages in the conversation.
    const step: Promise<void> = completion
      .catch((err) => {
        console.error("[connector-bus] turn queue step failed unexpectedly", err)
      })
      .finally(() => {
        this.turnJobs.delete(inboundJobId)
        if (this.turnQueues.get(key) !== queue) return
        queue.depth -= 1
        if (queue.depth === 0 && queue.tail === step) {
          this.turnQueues.delete(key)
          this.turnOverflowNotifiedAt.delete(key)
          for (const listener of this.turnIdleListeners) {
            try {
              listener(key)
            } catch (err) {
              console.error("[connector-bus] turn idle listener failed", err)
            }
          }
        }
      })
    queue.tail = step
    // For the head turn, wait only until the durable claim has completed and
    // the handler has been invoked. Long model/tool work remains detached so
    // callback envelopes can still arrive on the adapter transport.
    if (started) await started.catch(() => undefined)
    return true
  }

  /** Claim and invoke one turn without waiting for a long-running handler. */
  private async startRouteHandlerTurn(
    inboundJobId: string,
    event: NormalizedInboundEvent,
    decision: RouteDecision,
    resolved: ResolvedBinding,
    override: ConversationOverrideRow | null,
    adapterRow: AdapterInstanceRow,
    acceptedPolicy?: RouteHandlerContext["acceptedPolicy"],
    failedClaims = 0
  ): Promise<{ completion: Promise<void> }> {
    let claimed: ConnectorInboundJobRow | undefined
    try {
      // The last moment to notice that the connection was turned off meanwhile.
      const [currentAdapter, job] = await Promise.all([
        getAdapterInstance(event.adapterId),
        getDb().connectorInboundJobs.get(inboundJobId),
      ])
      const offHold = currentAdapter && job && messageOffHold(currentAdapter, job)
      if (offHold) {
        // What this Host owes a room is no message anybody sent there.
        await this.keepWhileOff(
          inboundJobId,
          offHold,
          { observed: true },
          claimsAutomatedRoomTurn(event)
            ? undefined
            : () => this.storeUnanswered(inboundJobId, event, resolved, override, currentAdapter)
        )
        return { completion: Promise.resolve() }
      }
      claimed = await claimConnectorInboundJob(inboundJobId, {
        leaseOwner: this.inboundLeaseOwner,
        leaseMs: INBOUND_JOB_LEASE_MS,
      })
    } catch (err) {
      // A rejection here would freeze every later message of the conversation.
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: event.conversationKey,
        reason: "inbound_claim_failed",
        message: err instanceof Error ? err.message : String(err),
        fields: { inboundJobId, failedClaims: failedClaims + 1 },
      }).catch(() => undefined)
      const delay = CLAIM_RETRY_DELAYS_MS[failedClaims]
      if (delay === undefined) {
        this.strand(event.conversationKey)
        return { completion: Promise.resolve() }
      }
      const retry = async () => {
        await new Promise((resolve) => setTimeout(resolve, delay))
        const { completion } = await this.startRouteHandlerTurn(
          inboundJobId,
          event,
          decision,
          resolved,
          override,
          adapterRow,
          acceptedPolicy,
          failedClaims + 1
        )
        await completion
      }
      return { completion: retry() }
    }
    if (!claimed) return { completion: Promise.resolve() }
    void trackInboxEvent("inbound.claimed", {
      adapterId: event.adapterId,
      conversationKey: event.conversationKey,
      occurrence: event,
      fields: { platform: event.platform, claimMs: Date.now() - claimed.createdAt },
    })
    const claimFence = { leaseOwner: claimed.leaseOwner!, attempts: claimed.attempts }
    const handler = this.routeHandler
    try {
      const context: RouteHandlerContext = {
        inboundJobId,
        claim: claimFence,
        ...(acceptedPolicy ? { acceptedPolicy } : {}),
        bindExecutionRun: async (executionRunId) => {
          const bound = await bindConnectorInboundJobExecutionRun(inboundJobId, executionRunId, {
            claim: claimFence,
          })
          if (!bound) throw new Error(`Inbound job ${inboundJobId} is no longer running`)
        },
        markRecoveryRequired: (reason, options) =>
          markConnectorInboundJobRecoveryRequired(inboundJobId, reason, {
            ...options,
            claim: claimFence,
          }),
      }
      const result = handler?.(event, decision, resolved, override, adapterRow, context)
      if (!result || typeof (result as Promise<void>).then !== "function") {
        await completeConnectorInboundJob(inboundJobId, { now: Date.now(), claim: claimFence })
        return { completion: Promise.resolve() }
      }
      return {
        completion: Promise.resolve(result).then(
          async () => {
            await completeConnectorInboundJob(inboundJobId, { now: Date.now(), claim: claimFence })
          },
          async (err: unknown) => {
            await this.handleRouteHandlerFailure(inboundJobId, event, err, claimFence)
          }
        ),
      }
    } catch (err) {
      await this.handleRouteHandlerFailure(inboundJobId, event, err, claimFence)
      return { completion: Promise.resolve() }
    }
  }

  /** Run one queued turn; a throwing route handler is audited, never rethrown. */
  private async runRouteHandlerTurn(
    inboundJobId: string,
    event: NormalizedInboundEvent,
    decision: RouteDecision,
    resolved: ResolvedBinding,
    override: ConversationOverrideRow | null,
    adapterRow: AdapterInstanceRow
  ): Promise<void> {
    const acceptedPolicy = { adapter: adapterRow, override, resolved }
    try {
      const currentAdapter = await getAdapterInstance(event.adapterId)
      if (!currentAdapter) {
        await markConnectorInboundJobHistoryOnly(inboundJobId, "adapter_removed")
        return
      }
      if (!(await this.executionContentAllowed(event, currentAdapter, inboundJobId))) return
      const currentOverride = (await readForResolution(event.conversationKey)) ?? null
      const character = resolved.characterId
        ? ((await resolveCharacterById(resolved.characterId)) ?? null)
        : null
      const currentBinding = resolveBinding({
        adapter: currentAdapter,
        character,
        override: currentOverride,
      })
      const axes = (
        adapter: AdapterInstanceRow,
        conv: ConversationOverrideRow | null,
        binding: ResolvedBinding
      ) =>
        resolveImEffectiveConfig({
          adapter,
          override: conv,
          rule: null,
          system: {
            mode: binding.mode,
            characterId: resolved.characterId,
            modeSource: binding.modeSource,
          },
          scope: event.channel.kind,
        })
      const accepted = axes(adapterRow, override, resolved)
      const current = axes(currentAdapter, currentOverride, currentBinding)
      // Dequeue is a new execution boundary. Honor revocations without widening
      // the authority/autonomy accepted for this source or moving its session.
      const refreshedOverride: ConversationOverrideRow = {
        id: currentOverride?.id ?? override?.id ?? `queued:${inboundJobId}`,
        conversationKey: event.conversationKey,
        sessionId: currentOverride?.sessionId ?? override?.sessionId ?? "",
        createdAt: override?.createdAt ?? Date.now(),
        updatedAt: currentOverride?.updatedAt ?? Date.now(),
        ...currentOverride,
        activeSessionId: override?.activeSessionId,
        autonomy: narrowAutonomy(accepted.autonomy.effective, current.autonomy.effective),
        authority: (accepted.authority.effective
          ? meetPermissionMode(accepted.authority.effective, current.authority.effective)
          : current.authority.effective) as ConversationOverrideRow["authority"],
        engagement:
          accepted.engagement.effective === "human" || current.engagement.effective === "human"
            ? "human"
            : current.engagement.effective,
      }
      const evalResult =
        JSON.stringify(resolved.trigger) === JSON.stringify(currentBinding.trigger)
          ? { matched: decision === "ai-run" || decision === "draft-prepare", blocked: false }
          : evaluatePolicy(currentBinding.trigger, event, this.policyState, Date.now())
      const latestDecision = toRouteDecision(
        routeInboundFromComposition({
          engagement: refreshedOverride.engagement!,
          autonomy: refreshedOverride.autonomy!,
          evalResult,
          storeUnmatchedInDraftMode: currentBinding.trigger.storeUnmatchedInDraftMode,
        })
      )
      if (decision === "ai-run" || decision === "draft-prepare") {
        decision =
          decision === "draft-prepare" && latestDecision === "ai-run" ? decision : latestDecision
      }
      // The skill allowance's intersection can need the registered skills
      // (a list on one side only), so every family must be registered first.
      const builtInSkills = await import("@/lib/skills/built-in")
      await builtInSkills.whenBuiltInSkillsRegistered()
      const restricted = restrictQueuedImPermissions(
        adapterRow,
        override,
        currentAdapter,
        refreshedOverride,
        builtInSkills.getSharedBuiltInSkillRegistry().list()
      )
      adapterRow = restricted.adapter
      override = restricted.override
      resolved = { ...currentBinding, characterId: resolved.characterId }
      // A media grant can be revoked while the event is queued as well.
      const sessionProviderOverride = await this.resolveSessionProviderOverride(
        event.conversationKey,
        override
      )
      applyMediaModelGate(
        event,
        resolveMediaModelPolicy({
          adapter: adapterRow,
          override,
          sessionProviderOverride,
          adapterDefaultProvider: adapterRow.defaultProvider,
          now: Date.now(),
        })
      )
    } catch (error) {
      await this.handleRouteHandlerFailure(inboundJobId, event, error)
      return
    }
    try {
      const { completion } = await this.startRouteHandlerTurn(
        inboundJobId,
        event,
        decision,
        resolved,
        override,
        adapterRow,
        acceptedPolicy
      )
      await completion
    } catch (error) {
      await this.handleRouteHandlerFailure(inboundJobId, event, error)
    }
  }

  /**
   * Leave a message unanswered while its connection is off. One that waits
   * keeps its queued job, so turning the connection on again can still have it
   * answered as the message it was when it arrived.
   */
  private async keepWhileOff(
    inboundJobId: string,
    hold: OffPeriodHold,
    kept: NonNullable<ConnectorInboundJobRow["keptWhileOff"]>,
    store?: () => Promise<void>
  ): Promise<void> {
    if (hold === "wait") await markConnectorInboundJobKeptWhileOff(inboundJobId, kept)
    await store?.()
    if (hold === "record") return await this.fileAsRecord(inboundJobId)
    // The backlog may have been taken up while this message was still on its way into it.
    const job = await getDb().connectorInboundJobs.get(inboundJobId)
    if (!job) return
    const adapterRow = await getAdapterInstance(job.adapterId)
    if (adapterRow && messageOffHold(adapterRow, job) !== "wait") this.strand(job.conversationKey)
  }

  /** Put a message in its conversation, where the staff see it, and do nothing else about it. */
  private async storeUnanswered(
    inboundJobId: string,
    event: NormalizedInboundEvent,
    resolved: ResolvedBinding,
    override: ConversationOverrideRow | null,
    adapterRow: AdapterInstanceRow
  ): Promise<void> {
    await this.routeHandler?.(event, "manual-store", resolved, override, adapterRow, {
      inboundJobId,
      bindExecutionRun: async () => {
        throw new Error(`Inbound job ${inboundJobId} is held: its connection is off`)
      },
    })
  }

  /** Neither an AI nor automation takes the message any more. */
  private async fileAsRecord(inboundJobId: string): Promise<void> {
    await settleConnectorAutomationFanOut(inboundJobId)
    await markConnectorInboundJobHistoryOnly(inboundJobId, KEPT_AS_RECORD_ERROR)
  }

  /** Deferred work must use current Host policy, never the admission snapshot. */
  private async executionContentAllowed(
    event: NormalizedInboundEvent,
    adapter?: AdapterInstanceRow,
    jobId?: string
  ): Promise<boolean> {
    const current = adapter ?? (await getAdapterInstance(event.adapterId))
    const safety = inspectConnectorEvent(event, current?.promptInjectionProtection !== false)
    if (safety.action === "allow") return true
    if (jobId)
      await markConnectorInboundJobHistoryOnly(jobId, "content_safety_blocked", { now: Date.now() })
    await appendAudit({
      adapterId: event.adapterId,
      kind: "inbound.policy_blocked",
      at: Date.now(),
      conversationKey: event.conversationKey,
      reason: "content_safety_blocked",
      fields: {
        sourceMessageId: event.messageId,
        reasonCodes: safety.reasonCodes,
        stage: "deferred-execution",
      },
    })
    return false
  }

  private async handleRouteHandlerFailure(
    inboundJobId: string,
    event: NormalizedInboundEvent,
    err: unknown,
    claim?: import("@/lib/db/connector-inbound-jobs").ConnectorInboundJobClaimFence
  ): Promise<void> {
    console.error("[connector-bus] route handler failed", err)
    await appendAudit({
      adapterId: event.adapterId,
      kind: "adapter.error",
      at: Date.now(),
      conversationKey: event.conversationKey,
      reason: "route_handler_failed",
      message: err instanceof Error ? err.message : String(err),
    }).catch(() => undefined)
    await markConnectorInboundJobRecoveryRequired(inboundJobId, "route_handler_failed", {
      error: err instanceof Error ? err.message : String(err),
      ...(claim ? { claim } : {}),
    }).catch(() => undefined)
  }

  /**
   * Resolve once every queued route-handler turn AND workflow fan-out has
   * settled. Loops until both queue maps quiesce because a running turn may
   * enqueue another (e.g. the `help_quick_command` synthetic re-entry). Used by
   * tests that assert on turn or fan-out side-effects after
   * `dispatchInboundFull`, and safe to call from any shutdown path that wants to
   * drain in-flight work.
   */
  async flushInboundTurns(): Promise<void> {
    while (
      this.inboundPrepQueues.size > 0 ||
      this.turnQueues.size > 0 ||
      this.fanOutQueues.size > 0
    ) {
      await Promise.all([
        ...Array.from(this.inboundPrepQueues.values()),
        ...Array.from(this.turnQueues.values(), (q) => q.tail),
        ...Array.from(this.fanOutQueues.values(), (q) => q.tail),
      ])
    }
  }

  /**
   * Locate the StoredMessage a platform edit/delete event targets, via the
   * v49 `platformMessageId` index.
   *
   * Rows written after the platformMessage scoping fix carry `adapterId` +
   * `conversationKey` inside `metadata.platformMessage`; both must match the
   * event, because per-chat message ids (Telegram `message_id`, Slack `ts`)
   * collide across chats and multi-bot setups collide across adapter
   * instances — a platform-only match could rewrite the WRONG chat's message.
   *
   * Backward compat: legacy rows carry only {messageId, platform, sender},
   * so requiring the event's adapterId against them is impossible (the row
   * never stored one) — they keep the historical platform-only match, which
   * is their strongest available scoping. When both a scoped and a legacy
   * row match, the fully-scoped row wins.
   */
  /**
   * The sender half of the conversation's trigger policy, applied to a card
   * click (`senderTriggerRefusal`). Resolved exactly as Step 5 resolves it for
   * an inbound message, so the two can never disagree about a person.
   */
  private async issueActionSenderRefusal(
    event: ConnectorCallbackEvent,
    adapterRow: AdapterInstanceRow,
    conversationKey: string | null
  ): Promise<string | null> {
    const override = conversationKey ? ((await readForResolution(conversationKey)) ?? null) : null
    const charId = conversationCharacterId(adapterRow, override)
    const character = charId ? ((await resolveCharacterById(charId)) ?? null) : null
    const { trigger } = resolveBinding({ adapter: adapterRow, character, override })
    return senderTriggerRefusal(trigger, event.user.id)
  }

  async findStoredPlatformMessage(
    event: NormalizedInboundEvent,
    replaces: string
  ): Promise<StoredMessage | undefined> {
    // Edit / delete events do not always name the thread the original was
    // filed under: a Lark recall carries only `chat_id`, a Matrix `m.replace`
    // carries no `m.thread` relation. A row stored under a thread of the
    // event's conversation (`<key>:<thread>`) is therefore the same message —
    // the platform message id is unique within its chat.
    const { messages } = getDb()
    const index = "[platformMessageId+platformConversationKey]"
    const matches = (m: StoredMessage) => {
      const pm = m.metadata?.platformMessage
      return (
        pm?.platform === event.platform &&
        (pm.adapterId === undefined || pm.adapterId === event.adapterId) &&
        (pm.conversationKey === undefined ||
          mutationConversationMatches(event.conversationKey, pm.conversationKey))
      )
    }
    const exact = await messages
      .where(index)
      .equals([replaces, event.conversationKey])
      .filter(matches)
      .first()
    if (exact) return exact
    const threadPrefix = event.conversationKey + ":"
    const candidates = await messages
      .where(index)
      .between([replaces, threadPrefix], [replaces, threadPrefix + "\uffff"])
      .filter(matches)
      .toArray()
    // Before v276 messages carried their scope only inside encrypted metadata.
    // Compare index counts before reading any such rows, keeping unrelated
    // Telegram chats out of the common path even on a miss.
    const [total, scoped] = await Promise.all([
      messages.where("platformMessageId").equals(replaces).count(),
      messages.where(index).between([replaces, ""], [replaces, "\uffff"]).count(),
    ])
    if (total !== scoped) {
      candidates.push(
        ...(await messages
          .where("platformMessageId")
          .equals(replaces)
          .filter((m) => m.platformConversationKey === undefined && matches(m))
          .toArray())
      )
    }
    const rank = (m: StoredMessage): number => {
      const pm = m.metadata?.platformMessage
      if (pm?.adapterId !== event.adapterId) return 3
      if (pm.conversationKey === event.conversationKey) return 0
      return pm.conversationKey === undefined ? 2 : 1
    }
    for (const candidate of candidates.sort((a, b) => rank(a) - rank(b))) {
      const pm = candidate.metadata?.platformMessage
      if (pm?.adapterId !== undefined && pm.conversationKey !== undefined) return candidate
      const session = await getDb().sessions.get(candidate.sessionId)
      const binding = session?.platformBinding
      const key = binding?.conversationKey ?? session?.platformConversationKey
      if (binding && binding.adapterId !== event.adapterId) continue
      if (key && mutationConversationMatches(event.conversationKey, key)) return candidate
    }
    return undefined
  }

  /** Re-select Matrix content; removing an edit may intentionally move backwards. */
  private async reconcileMatrixRevisions(
    event: NormalizedInboundEvent,
    target: StoredMessage,
    now: number,
    redactedEditId?: string
  ): Promise<void> {
    type Snapshot = {
      parts: StoredMessage["parts"]
      inboundA2UI?: NonNullable<StoredMessage["metadata"]>["inboundA2UI"]
    }
    type Revision = Snapshot & { revision: InboundEditRevision }
    type History = { edits: Record<string, Revision>; redactedEditIds: string[] }
    const db = getDb()
    const sameRevision = (a: InboundEditRevision | undefined, b: InboundEditRevision | undefined) =>
      a?.at === b?.at && a?.order === b?.order
    const build = async (current: StoredMessage) => {
      const pm = current.metadata?.platformMessage
      const identity = {
        ...event,
        messageId: current.platformMessageId!,
        sender: pm?.sender ?? event.sender,
      }
      const mutation = await findConnectorInboundMutation(identity)
      const saved = current.metadata?.inboundMatrixRevisions as History | undefined
      const edits: History["edits"] = {}
      for (const [id, edit] of Object.entries(saved?.edits ?? {})) {
        if (
          edit &&
          typeof edit === "object" &&
          Array.isArray(edit.parts) &&
          Number.isFinite(edit.revision?.at)
        )
          edits[id] = edit
      }
      const snapshot = (source: StoredMessage): Snapshot => {
        const rich = source.metadata?.inboundA2UI
        const { raw: _raw, ...display } = rich ?? {}
        return {
          parts: inboundPartsForReplay(source.parts),
          ...(rich ? { inboundA2UI: display as typeof rich } : {}),
        }
      }
      const storedBase = current.metadata?.inboundEditBase as Snapshot | undefined
      const original = mutation && inboundEditBase(mutation.event)
      const base =
        storedBase && Array.isArray(storedBase.parts)
          ? storedBase
          : current.metadata?.editedAt === undefined
            ? snapshot(current)
            : original && (original.kind ?? "create") === "create"
              ? {
                  parts: inboundEventToStoredParts(original),
                  inboundA2UI:
                    projectInboundToA2UI("matrix", original.raw, original.segments) ?? undefined,
                }
              : Object.values(mutation?.matrixEditRevisions ?? {}).some((edit) =>
                    sameRevision(
                      current.metadata?.inboundEditRevision as InboundEditRevision | undefined,
                      inboundEditRevision(edit)
                    )
                  )
                ? { parts: [] }
                : snapshot(current)
      const candidates =
        mutation?.matrixEditRevisions ??
        (mutation?.pendingEdit ? { [mutation.pendingEdit.messageId]: mutation.pendingEdit } : {})
      for (const [id, edit] of Object.entries(candidates)) {
        if (!isAuthorizedInboundEdit(edit, pm?.sender?.remoteUserId)) continue
        const rich = projectInboundToA2UI("matrix", edit.raw, edit.segments)
        const { raw: _raw, ...display } = rich ?? {}
        edits[id] = {
          revision: inboundEditRevision(edit),
          parts: inboundEventToStoredParts(edit),
          ...(rich ? { inboundA2UI: display as NonNullable<typeof rich> } : {}),
        }
      }
      const redactedEditIds = [
        ...new Set([
          ...(Array.isArray(saved?.redactedEditIds)
            ? saved.redactedEditIds.filter((id) => typeof id === "string")
            : []),
          ...(mutation?.matrixRedactedEditIds ?? []),
          ...(redactedEditId ? [redactedEditId] : []),
        ]),
      ]
      const winner = Object.entries(edits)
        .filter(([id]) => !redactedEditIds.includes(id))
        .reduce<Revision | undefined>(
          (best, [, edit]) =>
            !best || isNewerInboundEdit(edit.revision, best.revision) ? edit : best,
          undefined
        )
      const recalled =
        current.metadata?.deletedAt !== undefined || mutation?.recalledAt !== undefined
      const selected = winner ?? base
      const changed =
        !recalled &&
        !sameRevision(
          current.metadata?.inboundEditRevision as InboundEditRevision | undefined,
          winner?.revision
        )
      const {
        inboundA2UI: _oldRich,
        inboundLabels: _labels,
        inboundEditRevision: _revision,
        ...metadata
      } = current.metadata ?? {}
      return {
        mutation,
        recalled,
        changed,
        parts: selected.parts,
        metadata: {
          ...metadata,
          ...(selected.inboundA2UI ? { inboundA2UI: selected.inboundA2UI } : {}),
          inboundEditBase: base,
          inboundMatrixRevisions: { edits, redactedEditIds },
          ...(winner ? { inboundEditRevision: winner.revision } : {}),
          ...(mutation
            ? {
                inboundMutationRevision: {
                  jobId: mutation.id,
                  revision: mutation.mutationRevision ?? 0,
                },
              }
            : {}),
          ...(changed
            ? {
                editedAt: now,
                editCount: ((current.metadata?.editCount as number | undefined) ?? 0) + 1,
              }
            : {}),
        },
      }
    }
    await withTranscriptRuntimeLock(target.sessionId, async () => {
      const before = await db.messages.get(target.id)
      if (!before || before.metadata?.deletedAt !== undefined) return
      const session = await db.sessions.get(target.sessionId)
      if (!session) throw new Error("SESSION_NOT_FOUND")
      assertLocalMutationAllowed(session, "message.correctOwn")
      const initial = await build(before)
      if (initial.recalled) return
      if (initial.changed) await invalidateTranscriptRuntime(target.sessionId)
      await db.transaction("rw", db.messages, db.sessions, db.connectorInboundJobs, async () => {
        const current = await db.messages.get(target.id)
        const session = await db.sessions.get(target.sessionId)
        if (!current || !session || current.metadata?.deletedAt !== undefined) return
        assertLocalMutationAllowed(session, "message.correctOwn")
        const latest = await build(current)
        // Another intent may commit while invalidation awaits the host. Re-read
        // under the DB write transaction; never acknowledge un-applied content.
        if (latest.recalled || (!initial.changed && latest.changed)) return
        await db.messages.update(current.id, { parts: latest.parts, metadata: latest.metadata })
        if (latest.changed)
          await stampSessionLastMessage(current.sessionId, {
            parts: latest.parts,
            createdAt: current.createdAt,
          })
        if (latest.mutation)
          await acknowledgeConnectorInboundMutation(
            latest.mutation.id,
            latest.mutation.mutationRevision
          )
      })
      invalidatePersistSnapshot(target.sessionId)
    })
  }

  private async applyMessageEdit(incoming: NormalizedInboundEvent, now: number): Promise<void> {
    const albumEdit = await recordTelegramAlbumEdit(incoming)
    if (albumEdit === "stale") return
    const event = albumEdit ?? incoming
    const replaces = event.replacesMessageId
    if (!replaces) {
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: now,
        conversationKey: event.conversationKey,
        reason: "edit_event_missing_replaces_id",
      })
      return
    }
    // Indexed lookup, scoped by adapterId + conversationKey (with a legacy
    // session-binding fallback) — see `findStoredPlatformMessage`.
    const db = getDb()
    const target = await this.findStoredPlatformMessage(event, replaces)
    if (
      target &&
      !isAuthorizedInboundEdit(event, target.metadata?.platformMessage?.sender?.remoteUserId)
    ) {
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: now,
        conversationKey: event.conversationKey,
        reason: "edit_sender_mismatch",
      })
      return
    }
    if (!albumEdit) await recordConnectorInboundEdit(event)
    if (target && event.platform === "matrix") {
      await this.reconcileMatrixRevisions(event, target, now)
      return
    }
    if (target) {
      const session = await db.sessions.get(target.sessionId)
      if (!session) throw new Error("SESSION_NOT_FOUND")
      assertLocalMutationAllowed(session, "message.correctOwn")
      // Store the new revision exactly as `insertInboundMessage` stores a
      // new message, and re-project its rich block: the old card describes
      // the old text, and an edit that removes the card must remove it here.
      // Labels judged the old text; an edit makes them stale (ADR-0194).
      await withTranscriptRuntimeLock(target.sessionId, async () => {
        const before = await db.messages.get(target.id)
        const accepted = await findConnectorInboundMutation({ ...event, messageId: replaces })
        const candidate = accepted?.pendingEdit ?? event
        const revision = inboundEditRevision(candidate)
        if (
          !before ||
          before.metadata?.deletedAt !== undefined ||
          accepted?.recalledAt !== undefined ||
          !isNewerInboundEdit(revision, before.metadata?.inboundEditRevision)
        )
          return
        const stamp = before.metadata?.inboundMutationRevision as
          { jobId?: string; revision?: number } | undefined
        if (
          accepted &&
          stamp?.jobId === accepted.id &&
          stamp.revision === (accepted.mutationRevision ?? 0)
        ) {
          await acknowledgeConnectorInboundMutation(accepted.id, accepted.mutationRevision)
          return
        }
        await invalidateTranscriptRuntime(target.sessionId)
        await db.transaction("rw", db.messages, db.sessions, db.connectorInboundJobs, async () => {
          const session = await db.sessions.get(target.sessionId)
          if (!session) throw new Error("SESSION_NOT_FOUND")
          assertLocalMutationAllowed(session, "message.correctOwn")
          const current = await db.messages.get(target.id)
          // A delayed edit must never restore a withdrawn message. Read inside
          // the write transaction so a concurrent recall cannot race this guard.
          if (
            !current ||
            current.metadata?.deletedAt !== undefined ||
            !isAuthorizedInboundEdit(event, current.metadata?.platformMessage?.sender?.remoteUserId)
          )
            return
          const mutation = await findConnectorInboundMutation({ ...event, messageId: replaces })
          if (mutation?.recalledAt !== undefined) return
          const latest = mutation?.pendingEdit ?? event
          const revision = inboundEditRevision(latest)
          if (!isNewerInboundEdit(revision, current.metadata?.inboundEditRevision)) return
          const finalParts = inboundEventToStoredParts(latest)
          const inboundA2UI = projectInboundToA2UI(latest.platform, latest.raw, latest.segments)
          const {
            inboundLabels: _staleLabels,
            inboundA2UI: _staleRich,
            ...keptMetadata
          } = current.metadata ?? {}
          await db.messages.update(current.id, {
            parts: finalParts,
            metadata: {
              ...keptMetadata,
              ...(inboundA2UI ? { inboundA2UI } : {}),
              editedAt: now,
              inboundEditRevision: revision,
              ...(mutation
                ? {
                    inboundMutationRevision: {
                      jobId: mutation.id,
                      revision: mutation.mutationRevision ?? 0,
                    },
                  }
                : {}),
              editCount: ((current.metadata?.editCount as number | undefined) ?? 0) + 1,
            },
          })
          await stampSessionLastMessage(current.sessionId, {
            parts: finalParts,
            createdAt: current.createdAt,
          })
          if (mutation)
            await acknowledgeConnectorInboundMutation(mutation.id, mutation.mutationRevision)
        })
      })
      // See `invalidatePersistSnapshot`: an in-place edit does not change the
      // session's id set, so the persist snapshot cannot detect it on its own
      // and would keep reporting this row as unchanged.
      invalidatePersistSnapshot(target.sessionId)
    }
    await appendAudit({
      adapterId: event.adapterId,
      kind: "inbound.edited",
      at: now,
      conversationKey: event.conversationKey,
      message: replaces,
      fields: { matched: !!target },
    })
    // Edits do not fan out to workflows — most subscribers expect new
    // messages, and re-firing on every keystroke would amplify noise.
  }

  /**
   * Apply a `kind === "delete"` event by soft-deleting the matching
   * StoredMessage (set `metadata.deletedAt` + clear `parts`). Audit fires
   * regardless of whether a matching row was found.
   */
  private async applyMessageDelete(event: NormalizedInboundEvent, now: number): Promise<void> {
    const replaces = event.replacesMessageId
    if (!replaces) {
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: now,
        conversationKey: event.conversationKey,
        reason: "delete_event_missing_replaces_id",
      })
      return
    }
    const affected = await recordConnectorInboundRecall(event, now)
    // Indexed lookup, scoped by adapterId + conversationKey (with a legacy
    // session-binding fallback) — see `findStoredPlatformMessage`.
    const db = getDb()
    if (event.platform === "matrix") {
      const parents = new Map<string, StoredMessage>()
      for (const job of affected) {
        const parent = await this.findStoredPlatformMessage(job.event, job.sourceMessageId)
        if (parent) parents.set(parent.id, parent)
      }
      // Canonical revision snapshots outlive the terminal job retention tier.
      const roomPrefix = replaces.slice(0, replaces.lastIndexOf("|") + 1)
      if (roomPrefix) {
        for (const parent of await db.messages
          .where("platformMessageId")
          .startsWith(roomPrefix)
          .filter((row) => {
            const pm = row.metadata?.platformMessage
            const history = row.metadata?.inboundMatrixRevisions as
              { edits?: Record<string, unknown> } | undefined
            return (
              pm?.platform === "matrix" &&
              pm.adapterId === event.adapterId &&
              typeof pm.conversationKey === "string" &&
              mutationConversationMatches(event.conversationKey, pm.conversationKey) &&
              Object.hasOwn(history?.edits ?? {}, replaces)
            )
          })
          .toArray())
          parents.set(parent.id, parent)
      }
      for (const parent of parents.values())
        await this.reconcileMatrixRevisions(event, parent, now, replaces)
    }
    const target = await this.findStoredPlatformMessage(event, replaces)
    if (target) {
      const session = await db.sessions.get(target.sessionId)
      if (!session) throw new Error("SESSION_NOT_FOUND")
      assertLocalMutationAllowed(session, "message.redactOwn")
      // The rich projection, labels and reply quote describe the withdrawn
      // content; keeping them would leave it on screen behind `[deleted]`.
      await withTranscriptRuntimeLock(target.sessionId, async () => {
        const before = await db.messages.get(target.id)
        if (!before || before.metadata?.deletedAt !== undefined) return
        await invalidateTranscriptRuntime(target.sessionId)
        await db.transaction("rw", db.messages, db.sessions, db.connectorInboundJobs, async () => {
          const session = await db.sessions.get(target.sessionId)
          if (!session) throw new Error("SESSION_NOT_FOUND")
          assertLocalMutationAllowed(session, "message.redactOwn")
          const current = await db.messages.get(target.id)
          if (!current) return
          const mutation = await findConnectorInboundMutation({ ...event, messageId: replaces })
          const {
            inboundA2UI: _withdrawnRich,
            inboundLabels: _withdrawnLabels,
            replyTo: _withdrawnReply,
            inboundEditBase: _withdrawnBase,
            inboundMatrixRevisions: _withdrawnRevisions,
            ...keptMetadata
          } = current.metadata ?? {}
          const parts: StoredMessage["parts"] = [{ type: "text", text: "[deleted]" }]
          await db.messages.update(current.id, {
            parts,
            metadata: {
              ...keptMetadata,
              deletedAt: mutation?.recalledAt ?? now,
              ...(mutation
                ? {
                    inboundMutationRevision: {
                      jobId: mutation.id,
                      revision: mutation.mutationRevision ?? 0,
                    },
                  }
                : {}),
            },
          })
          await stampSessionLastMessage(current.sessionId, { parts, createdAt: current.createdAt })
          if (mutation)
            await acknowledgeConnectorInboundMutation(mutation.id, mutation.mutationRevision)
        })
      })
      invalidatePersistSnapshot(target.sessionId)
    }
    await appendAudit({
      adapterId: event.adapterId,
      kind: "inbound.deleted",
      at: now,
      conversationKey: event.conversationKey,
      message: replaces,
      fields: { matched: !!target },
    })
  }

  /**
   * Apply a `kind === "system"` event — read indicators, member joins /
   * leaves. These never produce a StoredMessage; the audit row is the
   * whole record. Map `systemKind` → audit kind so the timeline UI can
   * render them with semantic icons.
   */
  private async applySystemEvent(event: NormalizedInboundEvent, now: number): Promise<void> {
    const sk = event.systemKind
    let kind: "inbound.read_indicator" | "inbound.member_added" | "inbound.member_removed"
    if (sk === "read_indicator") kind = "inbound.read_indicator"
    else if (sk === "member_added") kind = "inbound.member_added"
    else if (sk === "member_removed") kind = "inbound.member_removed"
    else if (isConnectorSystemEventKind(sk)) {
      // Gesture-class system events (a reaction on every emoji, a poke, a
      // join request, a bot lifecycle change). They carry no message body and
      // never enter the AI turn; they get their own audit kind and fan out to
      // `trigger.connector.system` workflow nodes so operators can react to
      // them (e.g. "👍 on the bot's answer → mark resolved").
      const targetMessageId = event.replacesMessageId ?? event.replyTo?.messageId
      const targetDeliveredByUs = await systemTargetDeliveredByUs(event)
      const emojiSeg = event.segments.find((seg) => seg.type === "emoji")
      const emoji = emojiSeg && emojiSeg.type === "emoji" ? emojiSeg.code : undefined
      if (!capturedSystemAuditKind(event))
        await appendAudit({
          adapterId: event.adapterId,
          kind: `inbound.${sk}`,
          at: now,
          conversationKey: event.conversationKey,
          fields: systemEventAuditFields(event, targetDeliveredByUs),
        })
      // A reaction on a message we hold lands on that row too (ADR-0177
      // batch 2), so the renderer and the room transcript see it. Best-effort:
      // the audit row above is already the record of the event itself.
      if (isReactionSystemEvent(sk) && targetMessageId && emoji) {
        try {
          const target = await this.findStoredPlatformMessage(event, targetMessageId)
          if (target) await recordInboundReaction({ event, row: target, emoji })
        } catch (error) {
          await appendAudit({
            adapterId: event.adapterId,
            kind: "adapter.error",
            at: now,
            conversationKey: event.conversationKey,
            reason: `reaction_record_failed:${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
      return
    } else {
      // Unknown system variant — surface it as adapter.error so the
      // trail catches the schema gap on next deploy.
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: now,
        conversationKey: event.conversationKey,
        reason: `unknown_system_kind:${sk ?? "<absent>"}`,
      })
      return
    }
    // Lark chat-member/bot events carry `external:true` when the chat is a
    // cross-tenant (external) group. Surface it in the audit so an operator
    // can tell an external group was joined/left; absent (or non-boolean) on
    // every other platform, so it is only included when actually present.
    const rawExternal = (event.raw as { event?: { external?: boolean } } | undefined)?.event
      ?.external
    await appendAudit({
      adapterId: event.adapterId,
      kind,
      at: now,
      conversationKey: event.conversationKey,
      fields: {
        actorOpenId: event.sender.remoteUserId,
        rawType: (event.raw as { header?: { event_type?: string } } | undefined)?.header
          ?.event_type,
        ...(typeof rawExternal === "boolean" ? { external: rawExternal } : {}),
      },
    })

    // Bot joined a chat → push a one-time welcome card (cross-provider).
    // Deduped per conversation by `maybeSendWelcome`; gated on the
    // adapter's `welcomeCardEnabled`. Best-effort — a missing adapter row
    // or enqueue failure must not break system-event bookkeeping.
    if (kind === "inbound.member_added") {
      try {
        const adapterRow = await getAdapterInstance(event.adapterId)
        if (adapterRow) await maybeSendWelcome(event, adapterRow)
      } catch {
        // swallow — welcome is best-effort
      }
    }
  }

  /**
   * Hand a gesture-class system event (reaction / poke / request / lifecycle)
   * to every matching `trigger.connector.system` workflow node. Resolves once
   * each run is admitted: from there the workflow engine owns it, however long
   * it takes. Rejects when one could not be, and the receipt is retried.
   *
   * The occurrence is the platform's event id (e.g. Lark `header.event_id`),
   * so a redelivery on another host is the same run. A gesture without one is
   * keyed on its record: a retry joins the run it started, and two deliveries
   * are two runs.
   */
  private async dispatchSystemTriggers(
    event: NormalizedInboundEvent,
    job: OwedMessage,
    acceptedAt: number,
    owed: Pick<ConnectorAutomationHandOff, "workflowTriggers" | "workflowAttempts">
  ): Promise<WorkflowStarts> {
    const targetDeliveredByUs = await systemTargetDeliveredByUs(event)
    const matches = await this.matchWorkflows(event, owed.workflowTriggers, () =>
      findMatchingWorkflows("trigger.connector.system", {
        adapterId: event.adapterId,
        conversationKey: event.conversationKey,
        connectorSystemKind: event.systemKind,
        ...(targetDeliveredByUs !== undefined ? { targetDeliveredByUs } : {}),
      })
    )
    const occurrenceKey = event.originEventId
      ? `system:${event.platform}:${event.selfId}:${event.originEventId}`
      : `system:${job.id}`
    return this.startInOrder(
      job,
      matches,
      owed.workflowAttempts,
      (match) =>
        new Promise<void>((resolve, reject) => {
          this.dispatchWorkflowMatch(
            event,
            "trigger.connector.system",
            match,
            { originAt: acceptedAt, occurrenceKey },
            resolve
          ).then(resolve, reject)
        })
    )
  }

  /**
   * Start the workflows a message is owed to, each on its own: one that still
   * owes an earlier message of the conversation a start waits for it, and one
   * that cannot be started keeps nobody else waiting. A start that failed
   * before is made again until {@link WORKFLOW_RETRY_DELAYS_MS} runs out.
   */
  private async startInOrder(
    job: OwedMessage,
    matches: ReturnType<typeof findMatchingWorkflows>,
    attempts: Record<string, number> | undefined,
    start: (match: { workflowId: string; nodeId: string }) => Promise<void>
  ): Promise<WorkflowStarts> {
    const due = attempts ? matches.filter((match) => triggerKey(match) in attempts) : matches
    const starts: WorkflowStarts = { owed: {}, failed: {} }
    if (due.length === 0) return starts
    const behind = await workflowTriggersOwedBefore(job.id, (row) =>
      this.observersHeld(row, job.adapter)
    )
    await Promise.all(
      due.map(async (match) => {
        const key = triggerKey(match)
        const failures = attempts?.[key] ?? 0
        if (behind === "all" || behind.has(key)) {
          starts.owed[key] = failures
          return
        }
        try {
          await start(match)
        } catch {
          // Audited where it failed.
          if (failures < WORKFLOW_RETRY_DELAYS_MS.length) starts.owed[key] = failures + 1
          else starts.failed[key] = match.workflowId
        }
      })
    )
    return starts
  }

  /**
   * Ask the trigger index who takes an event. A broken index would otherwise
   * silently disable the whole fan-out, so it is audited, and the event stays
   * owed. Of the triggers that match, only those that listened when the event
   * was accepted take it.
   */
  private async matchWorkflows(
    event: NormalizedInboundEvent,
    listening: readonly string[] | undefined,
    find: () => ReturnType<typeof findMatchingWorkflows>
  ): Promise<ReturnType<typeof findMatchingWorkflows>> {
    try {
      await ensureTriggerSubscriptions()
      const matches = find()
      return listening ? matches.filter((match) => listening.includes(triggerKey(match))) : matches
    } catch (err) {
      console.warn("[connector-bus] findMatchingWorkflows failed", err)
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: event.conversationKey,
        reason: "workflow_match_failed",
        message: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined)
      throw err
    }
  }

  /** Start one matched workflow and see it through; a failure is audited and rethrown. */
  private async dispatchWorkflowMatch(
    event: NormalizedInboundEvent,
    kind: "trigger.connector.system" | "trigger.connector.inbound",
    match: { workflowId: string; nodeId: string },
    occurrence: { originAt: number; occurrenceKey: string },
    onAdmitted?: () => void
  ): Promise<void> {
    try {
      const { dispatchTrigger } = await import("@/lib/workflow/runtime/trigger-bridge")
      await dispatchTrigger(
        {
          workflowId: match.workflowId,
          kind,
          triggerId: match.nodeId,
          payload: event,
          ...occurrence,
          binding: { adapterId: event.adapterId, conversationKey: event.conversationKey },
        },
        onAdmitted ? { onAdmitted } : undefined
      )
    } catch (err) {
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: event.conversationKey,
        reason: "workflow_dispatch_failed",
        message: err instanceof Error ? err.message : String(err),
        fields: { workflowId: match.workflowId, nodeId: match.nodeId },
      }).catch(() => undefined)
      throw err
    }
  }

  /**
   * Fan a `trigger.connector.inbound` event out to every matching workflow, and
   * wait for all of them before this conversation's FIFO advances: a workflow
   * that keeps conversation state must see message N before N+1. Failures in
   * one workflow don't break the others or the bus; see {@link startInOrder}.
   */
  private async fanOutWorkflowTriggers(
    event: NormalizedInboundEvent,
    job: OwedMessage,
    acceptedAt: number,
    characterId: string | undefined,
    owed: Pick<ConnectorAutomationHandOff, "workflowTriggers" | "workflowAttempts">
  ): Promise<WorkflowStarts> {
    const matches = await this.matchWorkflows(event, owed.workflowTriggers, () =>
      findMatchingWorkflows("trigger.connector.inbound", {
        adapterId: event.adapterId,
        conversationKey: event.conversationKey,
        ...(characterId ? { characterId } : {}),
        // Fine-grained trigger filters (senderIds / channelKinds /
        // keywords / requireMention on the trigger node) match on these.
        senderId: event.sender.remoteUserId,
        channelKind: event.channel.kind,
        plainText: event.plainText,
        selfMentioned: event.mentions.selfMentioned,
      })
    )
    // Keyed on the platform's message, not on the second it arrived in: two
    // messages in one second are two runs, and a message replayed after a
    // restart is still one (ADR-0224).
    const occurrence = { originAt: acceptedAt, occurrenceKey: connectorOccurrenceKey(event) }
    return this.startInOrder(job, matches, owed.workflowAttempts, (match) =>
      this.dispatchWorkflowMatch(event, "trigger.connector.inbound", match, occurrence)
    )
  }

  async sendOutbound(
    adapterId: string,
    req: OutboundRequest,
    options?: AdapterSendOptions
  ): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      const result: OutboundResult = {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
      void trackEvent("connector.message.sent", {
        adapterId,
        platform: "unknown",
        outcome: "failed",
        errorCode: result.error?.code ?? "adapter_not_found",
      })
      return result
    }
    const unsupportedFeature = validateOutboundFeatures(a, req)
    if (unsupportedFeature) return unsupportedFeature
    if (
      req.metadata.larkEphemeral !== undefined &&
      (a.meta.type !== "lark" ||
        !a.meta.capabilities.includes("send.ephemeral") ||
        req.editTargetMessageId)
    ) {
      return {
        ok: false,
        error: {
          code: "validation",
          message: "Recipient-only cards require Lark send, never normal editing",
          retryable: false,
        },
      }
    }
    try {
      const result = await (options ? a.send(req, options) : a.send(req))
      void trackEvent("connector.message.sent", {
        adapterId,
        platform: a.meta.type,
        outcome: result.ok ? "succeeded" : "failed",
        ...(!result.ok && result.error?.code ? { errorCode: result.error.code } : {}),
      })
      // Direct-wire sends bypass the outbound runner, so record the delivered
      // ids here for the exact `reply-to-bot` rule (best-effort, never throws).
      const directTargetKey = req.deliveryTarget?.address.conversationKey
      if (directTargetKey) await recordDelivery(adapterId, directTargetKey, result)
      return result
    } catch (error) {
      void trackEvent("connector.message.sent", {
        adapterId,
        platform: a.meta.type,
        outcome: "failed",
        errorCode: error instanceof Error ? error.name : "Error",
      })
      throw error
    }
  }

  /**
   * Edit an already-sent message in place through an adapter that supports it
   * (`PlatformAdapter.edit`). Mirrors {@link sendOutbound}: returns a failed
   * {@link OutboundResult} (rather than throwing) when the adapter is not
   * registered or the platform does not support editing, so callers get a
   * uniform result shape.
   */
  async editOutbound(
    adapterId: string,
    messageId: string,
    patch: OutboundRequest
  ): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (patch.metadata.larkEphemeral !== undefined) {
      return {
        ok: false,
        error: {
          code: "validation",
          message: "Recipient-only cards cannot use normal message editing",
          retryable: false,
        },
      }
    }
    if (!a.edit) {
      return {
        ok: false,
        error: { code: "unsupported", message: "adapter cannot edit messages", retryable: false },
      }
    }
    return a.edit(messageId, patch)
  }

  /**
   * Delete an already-sent message through an adapter that supports it
   * (`PlatformAdapter.delete`). Returns an `{ ok }` result; `adapter.delete`
   * itself returns void, so success is reported as `{ ok: true }`.
   */
  async deleteOutbound(adapterId: string, messageId: string): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (!a.delete) {
      return {
        ok: false,
        error: { code: "unsupported", message: "adapter cannot delete messages", retryable: false },
      }
    }
    try {
      await a.delete(messageId)
      return { ok: true }
    } catch (err) {
      const typed = err as { outcome?: unknown; retryable?: unknown; message?: unknown } | null
      if (
        typed &&
        typeof typed === "object" &&
        typeof typed.outcome === "string" &&
        typeof typed.retryable === "boolean"
      ) {
        return {
          ok: false,
          error: {
            code: typed.outcome,
            message:
              typeof typed.message === "string" && typed.message ? typed.message : typed.outcome,
            retryable: typed.retryable,
          },
        }
      }
      throw err
    }
  }

  /** Delete a recipient-only card without falling back to ordinary message deletion. */
  async deleteEphemeralCard(adapterId: string, messageId: string): Promise<OutboundResult> {
    const adapter = this.adapters.get(adapterId)
    if (!adapter)
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    if (adapter.meta.type !== "lark" || !adapter.deleteEphemeralCard) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "adapter cannot delete recipient-only cards",
          retryable: false,
        },
      }
    }
    await adapter.deleteEphemeralCard(messageId)
    return { ok: true }
  }

  /**
   * Add an emoji reaction to an already-sent message through an adapter
   * that supports it (`PlatformAdapter.addReaction`). Mirrors
   * {@link deleteOutbound}: returns a uniform `{ ok }` result instead of
   * throwing on a missing adapter / unsupported platform.
   */
  async addReactionOutbound(
    adapterId: string,
    messageId: string,
    emojiType: string
  ): Promise<OutboundResult & { reactionId?: string }> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (!a.addReaction) {
      return {
        ok: false,
        error: { code: "unsupported", message: "adapter cannot add reactions", retryable: false },
      }
    }
    const ref = await a.addReaction(messageId, emojiType)
    // Surface the platform reaction id (when the adapter returns one) so a
    // caller can later `removeReactionOutbound` exactly this reaction.
    return { ok: true, ...(ref && ref.reactionId ? { reactionId: ref.reactionId } : {}) }
  }

  /**
   * Remove a previously added reaction by its platform reaction id (from the
   * `reactionId` of a prior {@link addReactionOutbound}). Mirrors
   * {@link deleteOutbound}'s uniform `{ ok }` result.
   */
  async removeReactionOutbound(
    adapterId: string,
    messageId: string,
    reactionId: string
  ): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (!a.removeReaction) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "adapter cannot remove reactions",
          retryable: false,
        },
      }
    }
    await a.removeReaction(messageId, reactionId)
    return { ok: true }
  }

  /**
   * Forward an existing message (or merge-forward several) to another
   * conversation through an adapter that supports it
   * (`PlatformAdapter.forwardMessage`). Returns the adapter's own
   * `{ ok, platformMessageId, error }` result, or a uniform unsupported /
   * not-found error.
   */
  async forwardOutbound(adapterId: string, input: ForwardMessageInput): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (!a.forwardMessage) {
      return {
        ok: false,
        error: {
          code: "unsupported",
          message: "adapter cannot forward messages",
          retryable: false,
        },
      }
    }
    return a.forwardMessage(input)
  }

  /**
   * Pin a message through an adapter that supports it
   * (`PlatformAdapter.pinMessage`). Mirrors {@link deleteOutbound}.
   */
  async pinOutbound(
    adapterId: string,
    conversationKey: string,
    messageId: string
  ): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (!a.pinMessage) {
      return {
        ok: false,
        error: { code: "unsupported", message: "adapter cannot pin messages", retryable: false },
      }
    }
    await a.pinMessage(conversationKey, messageId)
    return { ok: true }
  }

  /**
   * Remove a previously pinned message through an adapter that supports it
   * (`PlatformAdapter.unpinMessage`). Mirrors {@link deleteOutbound}.
   */
  async unpinOutbound(adapterId: string, messageId: string): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (!a.unpinMessage) {
      return {
        ok: false,
        error: { code: "unsupported", message: "adapter cannot unpin messages", retryable: false },
      }
    }
    await a.unpinMessage(messageId)
    return { ok: true }
  }

  /**
   * Escalate a message to users via an urgent channel through an
   * adapter that supports it (`PlatformAdapter.sendUrgent`). Mirrors
   * {@link deleteOutbound}; a missing platform scope surfaces as a throw the
   * caller maps to `platform_error`.
   */
  async sendUrgentOutbound(
    adapterId: string,
    messageId: string,
    userIds: string[],
    via?: UrgentChannel
  ): Promise<OutboundResult> {
    const a = this.adapters.get(adapterId)
    if (!a) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    if (!a.sendUrgent) {
      return {
        ok: false,
        error: { code: "unsupported", message: "adapter cannot send urgent", retryable: false },
      }
    }
    try {
      await a.sendUrgent(messageId, userIds, via)
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "platform_error",
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
        },
      }
    }
  }

  /**
   * Query read receipts for a message through an adapter that supports it
   * (`PlatformAdapter.getReadReceipt`). Returns `null` when the adapter is
   * missing or the platform has no read-user surface (feature-detect).
   */
  async getReadReceiptOutbound(adapterId: string, messageId: string): Promise<ReadReceipt | null> {
    const a = this.adapters.get(adapterId)
    if (!a || !a.getReadReceipt) return null
    return a.getReadReceipt(messageId)
  }

  /**
   * Toggle a typing indicator in a conversation through an adapter that
   * supports it (`PlatformAdapter.setTyping`). Best-effort: silently no-ops
   * when the adapter is missing or the platform has no typing surface.
   * Returns whether the call was actually delivered.
   */
  async setTypingOutbound(
    adapterId: string,
    conversationKey: string,
    on: boolean
  ): Promise<boolean> {
    const a = this.adapters.get(adapterId)
    if (!a || !a.setTyping) return false
    await a.setTyping(conversationKey, on)
    return true
  }

  /**
   * Upload an attachment through an adapter that supports it
   * (`PlatformAdapter.uploadFile`), returning the platform reference. Returns
   * `null` when the adapter is missing or the platform has no upload surface.
   */
  async uploadFileOutbound(
    adapterId: string,
    file: AttachmentDescriptor
  ): Promise<AdapterAttachmentRef | null> {
    const a = this.adapters.get(adapterId)
    if (!a || !a.uploadFile) return null
    return a.uploadFile(file)
  }

  /**
   * Push an incremental assistant reply through an adapter that supports
   * platform-side streaming (`PlatformAdapter.streamReply`, e.g. WeCom's
   * `stream`-framed responses). Best-effort, mirroring {@link setTypingOutbound}:
   * resolves `false` when the adapter is missing or the platform has no
   * streaming surface, so callers can feature-detect and fall back to a
   * normal {@link sendOutbound}. `req.text` is the full accumulated reply so
   * far (not a delta) — adapters diff against their own last frame.
   */
  async streamReplyOutbound(adapterId: string, req: StreamReplyRequest): Promise<boolean> {
    const a = this.adapters.get(adapterId)
    if (!a || !a.streamReply) return false
    if (
      validateOutboundFeatures(a, {
        conversationRef: req.conversationRef,
        segments: [{ type: "markdown", md: req.text }],
        sendOptions: req.sendOptions,
        metadata: { idempotencyKey: req.streamKey ?? "stream" },
      })
    )
      return false
    await a.streamReply(req)
    return true
  }

  /**
   * Drain an adapter's message-history stream (`PlatformAdapter.fetchHistory`)
   * into a bounded array. Returns `[]` when the adapter is missing or does
   * not implement history fetching. `opts.max` caps the drained count even if
   * the adapter ignores it (defends against an unbounded async iterable).
   */
  async fetchHistoryAll(
    adapterId: string,
    conversationKey: string,
    opts: HistoryFetchOpts = {}
  ): Promise<NormalizedInboundEvent[]> {
    const a = this.adapters.get(adapterId)
    if (!a || !a.fetchHistory) return []
    const cap = typeof opts.max === "number" && opts.max > 0 ? opts.max : 100
    const out: NormalizedInboundEvent[] = []
    for await (const event of a.fetchHistory(conversationKey, opts)) {
      out.push(event)
      if (out.length >= cap) break
    }
    return out
  }

  /**
   * Dispatch a connector-side callback (interactive button / select /
   * form submit / dismiss) into the A2UI Action channel.
   *
   * Pipeline:
   *   1. Dedup against `inboundLedger` with namespace `"callback"` so a
   *      redelivered event (Telegram retries, Slack rebroadcasts) is
   *      not re-processed.
   *   2. Recover the (surfaceId, componentId, conversationKey) binding
   *      from `connectorCallbackBindings` — written at outbound time by
   *      the per-platform A2UI mapper. The event's own `surfaceId` /
   *      `componentId` fields take precedence when the binding is
   *      absent (e.g., adapter computed them inline from the action_id).
   *   3. Write an audit row (`callback.received` or
   *      `callback.deduped` / `callback.unbound`).
   *   4. Hand off to `callbackHandler` if set. The handler is
   *      responsible for projecting the event into an A2UI ActionEvent
   *      and forwarding it through the `builtin:a2ui-bridge` MCP server.
   *
   * Errors thrown by the handler are caught and audited as
   * `callback.handler_failed` so a single bad callback doesn't kill the
   * transport loop; an unexpected pipeline exception is likewise contained
   * (audited as `adapter.error`) — adapters call this from their transport
   * for-await loop, so nothing may escape.
   *
   * Dedup commit protocol: the triggerId is checked up front but only
   * COMMITTED to the persistent ledger on a terminal outcome (success or
   * permanent failure), or when the handler is about to start the AI turn the
   * click asks for, whichever comes first. A transient failure before that —
   * the binding lookup threw on a Dexie hiccup, the conversation's policy could
   * not be read — leaves it unrecorded so the click can be made or delivered
   * again instead of being lost forever. Double-fire while the first delivery is
   * still processing is guarded by the in-memory `callbackInFlight` set. A click
   * recorded as started that nothing is processing was cut short by a restart:
   * it is not run again, and the conversation is told so.
   *
   * Resolves `"retry"` only while the click has no answer, so a transport may
   * hold back what follows and deliver it again. A click that was answered but
   * not consumed (a refused form the user may correct) is `"terminal"` here:
   * sending the same bytes again would get the same answer forever.
   */
  async dispatchConnectorCallback(
    event: ConnectorCallbackEvent,
    options?: { onDecision?: (decision: ConnectorCallbackDecision) => void }
  ): Promise<"terminal" | "retry"> {
    // A copied run action on another message must not consume the real card's click,
    // and an unauthorized member's click must not poison dedup for the legitimate actor.
    let dedupId =
      typeof event.payload?.runId === "string" && event.originatingMessageId
        ? callbackActorKey(event)
        : event.triggerId
    const callbackScope = captureDatabaseScope()
    const flightKey = JSON.stringify([callbackScope.databaseEpoch, event.adapterId, dedupId])
    let terminal = false
    let decisionSent = false
    let answered = false
    const decide = (decision: ConnectorCallbackDecision, denialKey?: string) => {
      if (decisionSent) return
      if (decision.status === "denied" && denialKey) dedupId = denialKey
      decisionSent = true
      answered = decision.status !== "in_flight"
      try {
        options?.onDecision?.(decision)
      } catch (err) {
        // Transport feedback is observational; it must never consume or
        // interrupt the callback's authoritative routing decision.
        console.error("[connector-bus] callback decision observer failed", err)
      }
    }
    try {
      // ── Step 1: Dedup (check now, commit on terminal outcome) ──────
      // An in-flight callback can still fail transiently. Its concurrent
      // delivery must not acknowledge or consume a numeric menu binding.
      if (this.callbackInFlight.has(flightKey)) {
        decide({ status: "in_flight" })
        return "retry"
      }
      const duplicate = await recordedCallback(event.adapterId, dedupId)
      callbackScope.assertActive()
      if (this.callbackInFlight.has(flightKey)) {
        decide({ status: "in_flight" })
        return "retry"
      }
      if (duplicate) {
        decide({ status: "deduped" })
        callbackScope.assertActive()
        await auditDuplicateCallback(event)
        if (duplicate.callbackState === "started") {
          callbackScope.assertActive()
          const conversationKey =
            (
              await resolveCallbackBinding(
                event.adapterId,
                event.bindingActionId ?? event.triggerId,
                { includeExpired: true }
              )
            )?.conversationKey ?? event.conversationKey
          callbackScope.assertActive()
          if (conversationKey) await notifyClickUnfinished(event, conversationKey, "interrupted")
          callbackScope.assertActive()
          await recordCallbackSettled(event.adapterId, dedupId)
        }
        return "terminal"
      }
      this.callbackInFlight.add(flightKey)
      // Terminal by default: an unexpected throw below still commits the
      // triggerId (re-processing an exploding callback forever helps nobody)
      // and is audited by the outer catch.
      terminal = true
      try {
        terminal = await this.runConnectorCallback(
          event,
          decide,
          dedupId,
          callbackScope,
          activeDatabaseSignal()
        )
      } finally {
        if (terminal && callbackScope.isActive()) {
          await recordAndCheckInbound(event.adapterId, dedupId, "callback").catch(() => undefined)
        }
        this.callbackInFlight.delete(flightKey)
      }
      return terminal || answered ? "terminal" : "retry"
    } catch (err) {
      if (!callbackScope.isActive()) {
        decide({ status: "expired" })
        return "terminal"
      }
      console.error("[connector-bus] callback pipeline failed", err)
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: Date.now(),
        conversationKey: event.conversationKey,
        reason: "callback_pipeline_failed",
        message: err instanceof Error ? err.message : String(err),
        fields: { triggerId: event.triggerId },
      }).catch(() => undefined)
      return terminal || answered ? "terminal" : "retry"
    } finally {
      // Covers terminal no-handler branches and failures before a route is known.
      // Non-terminal `"retry"` outcomes intentionally skip the fallback error toast
      // so adapters (e.g. Feishu) can return a transport-level retry signal.
      if (terminal) decide({ status: "failed" })
    }
  }

  /**
   * Callback pipeline body (Steps 2-4). Returns whether the outcome is
   * TERMINAL — `true` commits the triggerId to the dedup ledger, `false`
   * (transient failure) leaves it retryable for a platform redelivery.
   */
  private async runConnectorCallback(
    event: ConnectorCallbackEvent,
    decide: (decision: ConnectorCallbackDecision, denialKey?: string) => void,
    dedupId: string,
    callbackScope: DatabaseScopeSnapshot,
    signal: AbortSignal
  ): Promise<boolean> {
    const now = Date.now()
    const enqueue: typeof import("./delivery-gateway").enqueueGoverned = async (input) => {
      const { enqueueGoverned } = await import("./delivery-gateway")
      callbackScope.assertActive()
      return enqueueGoverned(input, { signal })
    }

    // ── Step 2: Binding lookup (optional — event may already carry
    //            inline-derived surfaceId / componentId) ─────────────
    let resolvedSurfaceId = event.surfaceId
    let resolvedComponentId = event.componentId
    let resolvedConversationKey = event.conversationKey ?? null
    let bindingFound = false
    let resolvedBinding: Awaited<ReturnType<typeof resolveCallbackBinding>> = undefined
    let denialKey: string | undefined
    const lookupActionId = event.bindingActionId ?? event.triggerId
    // Durable Execution Run controls are self-describing CardKit/Slack actions.
    // The actor comes from the signed platform callback envelope; values inside
    // the card are used only for the run/action target and optimistic revision.
    const rawRunId = typeof event.payload?.runId === "string" ? event.payload.runId : ""
    const runAction = typeof event.payload?.action === "string" ? event.payload.action : ""
    const runRevision = Number(event.payload?.revision)
    const RUN_CONTROL_ACTIONS = new Set([
      "stop",
      "pause",
      "resume",
      "approve",
      "deny",
      "retry",
      "open_details",
      // Card-native steering (a CardKit input submitting alongside the action).
      // The text rides on the payload and never enters the run journal; the
      // engine's own steering seam owns its PII gate.
      "steer",
      // Read-only in-card workflow presentation switcher (DAG image <-> pipeline/table).
      "workflow_view",
    ])
    const isRunControl =
      Boolean(rawRunId) &&
      Number.isInteger(runRevision) &&
      runRevision >= 0 &&
      RUN_CONTROL_ACTIONS.has(runAction)

    // Resolve canonical `runId` from the Host-owned ExecutionRunBinding so
    // display-hashed (`opaque-...`) run IDs on Feishu/generic cards still verify
    // provenance and dispatch cleanly against the real run.
    let runId = rawRunId
    let hostRunControlBinding: Awaited<ReturnType<typeof resolveHostRunControlBinding>>
    try {
      // Pick the lookup key the adapter actually used at outbound time:
      // most adapters bake the action_id into the platform-side button
      // (`buildActionId(surfaceId, componentId, action)` formatted), so
      // `triggerId` (when assignable) lives in the `actionId` column.
      // L08: Include expired rows so `authorizeConnectorCallback` can reject
      // them with `binding_expired` instead of falling through to generic turns.
      resolvedBinding = await resolveCallbackBinding(event.adapterId, lookupActionId, {
        includeExpired: true,
      })
      callbackScope.assertActive()
      if (
        !resolvedBinding &&
        SKILL_CONFIRMATION_PREFIXES.some((prefix) => lookupActionId.startsWith(prefix))
      ) {
        decide({ status: "expired" })
        return true
      }
      if (resolvedBinding) {
        bindingFound = true
        resolvedSurfaceId = resolvedBinding.surfaceId
        resolvedComponentId = resolvedBinding.componentId ?? resolvedComponentId
        resolvedConversationKey = resolvedBinding.conversationKey ?? resolvedConversationKey
        if (isSchedulerSkillConfirmation(resolvedBinding)) {
          denialKey = callbackActorKey(event)
          const denied = await isRecordedInbound(event.adapterId, denialKey, "callback")
          callbackScope.assertActive()
          if (denied) {
            decide({ status: "deduped" })
            await auditDuplicateCallback(event)
            return false
          }
        }
      }
      hostRunControlBinding = isRunControl
        ? await resolveHostRunControlBinding(event, rawRunId)
        : undefined
      if (hostRunControlBinding) {
        runId = hostRunControlBinding.runId
      }

      const cardConversation = await resolveLarkCallbackConversation(
        event,
        isRunControl ? runId : undefined,
        resolvedBinding
      )
      callbackScope.assertActive()
      if (cardConversation) {
        event = { ...event, conversationKey: cardConversation }
        resolvedConversationKey = cardConversation
      }

      // Mandatory provenance, independent of the optional callback actor-policy mode.
      // A model/native card can copy run fields but cannot choose its platform message id.
      if (isRunControl && !hostRunControlBinding) {
        hostRunControlBinding = await resolveHostRunControlBinding(event, rawRunId)
        if (!hostRunControlBinding) {
          decide({ status: "denied", reason: "run_conversation_mismatch" })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "callback.forbidden",
            at: now,
            conversationKey: event.conversationKey,
            reason: "run_card_provenance_missing",
          }).catch(() => undefined)
          // A visible Host card can be clicked before its send receipt is stored.
          // Deny now without consuming its stable action id; every retry must prove
          // provenance again, so a forged message remains denied.
          return false
        }
        runId = hostRunControlBinding.runId
      }
    } catch (err) {
      if (!callbackScope.isActive()) throw err
      // TRANSIENT: a Dexie hiccup here says nothing about the click itself.
      // Falling through on the event's self-reported fields would take a
      // kind-specific binding (tool_approve, wf_approve, …) down the generic
      // handler path AND permanently consume the triggerId — so instead we
      // bail WITHOUT committing the dedup record or emitting a terminal toast,
      // letting the adapter return a transport-level retry signal.
      await appendAudit({
        adapterId: event.adapterId,
        kind: "adapter.error",
        at: now,
        conversationKey: resolvedConversationKey ?? undefined,
        reason: "callback_binding_lookup_failed",
        message: err instanceof Error ? err.message : String(err),
        fields: { triggerId: event.triggerId },
      }).catch(() => undefined)
      return false
    }

    // L08: Fail closed on unbound callbacks whose actionId or surfaceId belongs
    // to a reserved HITL namespace (e.g. a cleaned-up expired workflow/tool/plan
    // approval card). Never leak them to the generic model-turn callbackHandler.
    const RESERVED_HITL_ACTION_PREFIXES = [
      "wf_approve:",
      "wf_cancel:",
      "wf_fanout_approve:",
      "wf_fanout_cancel:",
      "tool_approve:",
      "tool_deny:",
      "tool_allow_session:",
      "tool_allow_request:",
      "plan_approve:",
      "plan_reject:",
      "media_grant:",
      "room_handoff:",
      "issue-create:",
      "issue:",
      "issue-run-choice:",
      "personal_disclosure:",
      "au_",
    ]
    const RESERVED_HITL_SURFACE_PREFIXES = [
      "wfsurf:",
      "wffanout:",
      "tool_approve:",
      "plan_approve:",
      "media_grant:",
      "room_handoff:",
      "issue-create:",
      "issue:",
      "issue-run-choice:",
      "personal_disclosure:",
      "au_",
    ]
    const isReservedHitl =
      RESERVED_HITL_ACTION_PREFIXES.some((prefix) => lookupActionId.startsWith(prefix)) ||
      (typeof resolvedSurfaceId === "string" &&
        RESERVED_HITL_SURFACE_PREFIXES.some((prefix) => resolvedSurfaceId!.startsWith(prefix)))
    if (
      !isRunControl &&
      !resolvedBinding &&
      isReservedHitl &&
      !(
        typeof resolvedSurfaceId === "string" &&
        resolvedSurfaceId.startsWith("au_") &&
        (event.actionType === "input" ||
          event.actionType === "submit" ||
          event.actionType === "dismiss")
      )
    ) {
      decide({ status: "expired" })
      await appendAudit({
        adapterId: event.adapterId,
        kind: "callback.unbound",
        at: now,
        conversationKey: resolvedConversationKey ?? undefined,
        reason: "reserved_hitl_binding_expired",
        message: `triggerId=${event.triggerId}`,
        fields: { actionType: event.actionType, surfaceId: resolvedSurfaceId },
      }).catch(() => undefined)
      if (resolvedConversationKey) {
        await notifyCallbackDenied(event, resolvedConversationKey, "binding_expired", { enqueue })
      }
      return true
    }

    // ── Step 2.6: unified callback authorization
    // One guard in front of EVERY consumer below — run controls, the
    // kind-specific short-circuits, and the generic bridge hand-off. Denied
    // callbacks never reach passive observers either (Step 3 comes after).
    // A strict deny is TERMINAL: the triggerId commits to the dedup ledger so
    // platform redelivery cannot retry a forbidden click into execution.
    // Adapter lookup failure degrades to `undefined` (guard falls back to
    // env/global flag defaults) instead of killing the callback pipeline.
    const adapterRow = await getAdapterInstance(event.adapterId).catch(() => undefined)
    callbackScope.assertActive()
    if (adapterRow && !adapterRow.enabled) {
      decide({ status: "denied", reason: CONNECTION_OFF_ERROR })
      await appendAudit({
        adapterId: event.adapterId,
        kind: "callback.forbidden",
        at: Date.now(),
        conversationKey: resolvedConversationKey ?? undefined,
        idempotencyKey: event.triggerId,
        reason: CONNECTION_OFF_ERROR,
      }).catch(() => undefined)
      return true
    }
    const authDecision = await authorizeConnectorCallback({
      event,
      binding: resolvedBinding,
      adapterRow,
      resolvedConversationKey,
      kindClass: isRunControl ? "run_control" : (resolvedBinding?.kind ?? "generic"),
      ...(isRunControl ? { runId } : {}),
    })
    callbackScope.assertActive()
    if (!authDecision.allowed) {
      if (authDecision.mode === "enforce") {
        decide(
          authDecision.reason === "binding_expired" || authDecision.reason === "binding_consumed"
            ? { status: "expired" }
            : { status: "denied", reason: authDecision.reason },
          denialKey
        )
      }
      await appendAudit({
        adapterId: event.adapterId,
        kind:
          authDecision.mode === "audit"
            ? "callback.authorization_would_deny"
            : "callback.forbidden",
        at: Date.now(),
        conversationKey: resolvedConversationKey ?? undefined,
        idempotencyKey: event.triggerId,
        reason: authDecision.reason,
        fields: authDecision.auditFields,
      }).catch(() => undefined)
      callbackScope.assertActive()
      if (authDecision.mode === "enforce") {
        recordConnectorMetric("lark_callback_auth_denied_total")
        if (resolvedConversationKey) {
          await notifyCallbackDenied(event, resolvedConversationKey, authDecision.reason, {
            enqueue,
          })
        }
        return true
      }
      // Audit (shadow) mode: fall through and execute exactly as before, but
      // COUNT it. Without this series the shadow mode has only individual
      // audit rows, and the runbook's "flip to enforce once would-deny is
      // quiet" step has no aggregate to watch.
      recordConnectorMetric("lark_callback_auth_would_deny_total")
    }
    // QQ interactions carry event_id authority, rather than a chat message ID.
    // Keep manual/restart anchors fresh without replacing a newer incoming event.
    if (event.platform === "qq-official" && event.deliveryTarget) {
      const target = event.deliveryTarget
      if (
        target.address.adapterId !== event.adapterId ||
        target.address.conversationKey !== resolvedConversationKey ||
        target.conversationRef.eventId !== event.triggerId
      )
        throw new Error("Invalid QQ callback delivery target")
      try {
        const db = getDb()
        await db.transaction("rw", db.connectorConversationStates, db.sessions, async () => {
          const current = await db.connectorConversationStates.get(target.address.conversationKey)
          if (!current?.deliveryTarget || current.deliveryTarget.refreshedAt <= target.refreshedAt)
            await refreshConnectorConversationDeliveryTarget(target)
          const sessions = await db.sessions
            .where("platformConversationKey")
            .equals(target.address.conversationKey)
            .toArray()
          for (const session of sessions) {
            if (
              session.platformBinding?.adapterId !== event.adapterId ||
              (session.platformBinding.deliveryTarget?.refreshedAt ?? 0) > target.refreshedAt
            )
              continue
            await db.sessions.update(session.id, {
              "platformBinding.conversationRef": target.conversationRef,
              "platformBinding.deliveryTarget": target,
            })
          }
        })
      } catch {
        await appendAudit({
          adapterId: event.adapterId,
          kind: "adapter.error",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: "callback_delivery_target_unavailable",
        }).catch(() => undefined)
        return false
      }
    }

    if (resolvedBinding?.kind === "personal_disclosure") {
      try {
        const { handlePersonalDisclosureCallback } = await import("./personal-disclosure")
        await handlePersonalDisclosureCallback(event, resolvedBinding)
        decide({ status: "accepted", kind: "personal_disclosure" })
        return true
      } catch {
        decide({ status: "denied", reason: "personal_disclosure_refused" })
        return false
      }
    }
    // Pre-screen user-submitted form text on consume-once approval cards BEFORE
    // `authDecision.consume()` so a content-safety refusal never permanently
    // burns the card's bindings (letting the user revise and resubmit cleanly).
    if (resolvedBinding?.kind === "tool_approve" || resolvedBinding?.kind === "plan_approve") {
      const rawApprovalText =
        resolvedBinding.kind === "tool_approve"
          ? typeof event.payload?.denyReason === "string"
            ? event.payload.denyReason.trim().slice(0, 500)
            : ""
          : typeof event.payload?.feedback === "string"
            ? event.payload.feedback.trim().slice(0, 500)
            : ""
      if (rawApprovalText) {
        const safety = inspectConnectorText(
          rawApprovalText,
          adapterRow?.promptInjectionProtection !== false
        )
        if (safety.action !== "allow") {
          decide({ status: "denied", reason: "content_safety_blocked" })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.policy_blocked",
            at: Date.now(),
            conversationKey: resolvedConversationKey ?? undefined,
            reason: "content_safety_blocked",
            fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
          })
          return false
        }
      }
    }

    callbackScope.assertActive()
    if (authDecision.allowed && authDecision.consume) {
      try {
        await authDecision.consume({
          deliveryTarget: event.deliveryTarget,
          ...(event.originatingMessageId
            ? { originatingMessageId: event.originatingMessageId }
            : {}),
        })
      } catch (err) {
        if (resolvedBinding?.kind.startsWith("wf_")) return false
        throw err
      }
    }

    callbackScope.assertActive()
    if (
      resolvedBinding?.payload?.action === "schedule_task" ||
      event.payload?.action === "schedule_task" ||
      lookupActionId.startsWith("schedule_task:")
    ) {
      const schedulePayload = resolvedBinding?.payload
      const convKey = resolvedBinding?.conversationKey
      if (
        resolvedBinding?.kind !== "callback_query" ||
        !resolvedBinding.actionId.startsWith("schedule_task:") ||
        schedulePayload?.action !== "schedule_task" ||
        (schedulePayload.taskAction === "filter" && !event.originatingMessageId) ||
        (schedulePayload.taskAction !== "filter" &&
          resolvedBinding.actorScope?.mode !== "operators") ||
        !convKey ||
        convKey !== event.conversationKey ||
        (resolvedBinding.expiresAt !== undefined && resolvedBinding.expiresAt <= Date.now())
      ) {
        decide({ status: "expired" })
        return true
      }
      const taskAction = schedulePayload.taskAction
      const refusal = adapterRow
        ? await this.issueActionSenderRefusal(event, adapterRow, convKey)
        : "policy-unavailable"
      callbackScope.assertActive()
      if (refusal) {
        decide({ status: "denied", reason: refusal })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "inbound.policy_blocked",
          at: Date.now(),
          conversationKey: convKey,
          reason: refusal,
          fields: { triggerId: event.triggerId, action: `schedule_${taskAction}` },
        })
        return true
      }
      const renderTasks = connectorVendor(event.platform)?.commands?.renderTasks
      if (!renderTasks) {
        decide({ status: "failed" })
        return true
      }
      try {
        const [
          { getTaskScheduler },
          { applyScheduleCardAction, listVisibleScheduleTasks, MAX_SCHEDULES_PER_CONVERSATION },
        ] = await Promise.all([
          import("@/lib/scheduler/task-scheduler"),
          import("@/lib/connectors/commands/schedule"),
        ])
        callbackScope.assertActive()
        const scheduler = getTaskScheduler()
        if (taskAction !== "filter") {
          const status = await applyScheduleCardAction(scheduler, resolvedBinding)
          if (status !== "accepted") {
            decide({ status })
            return true
          }
          decide({ status: "accepted", kind: "run_control", action: `schedule_${taskAction}` })
          callbackScope.assertActive()
        }
        const nextFilter =
          schedulePayload.filter === "active" ||
          schedulePayload.filter === "error" ||
          schedulePayload.filter === "paused"
            ? schedulePayload.filter
            : "all"
        const nextStep =
          typeof schedulePayload.step === "number" && Number.isSafeInteger(schedulePayload.step)
            ? schedulePayload.step + 1
            : 1
        if (event.originatingMessageId) {
          const isUndoCreated =
            taskAction === "delete" && schedulePayload.source === "schedule_created"
          const segment =
            isUndoCreated && connectorVendor(event.platform)?.closedApprovalSegment
              ? await connectorVendor(event.platform)!.closedApprovalSegment!(
                  "denied",
                  "定时任务已撤销并删除",
                  {
                    actorName: event.user.displayName ?? event.user.remoteUserId,
                    closedAtMs: Date.now(),
                  }
                )
              : await renderTasks(
                  listVisibleScheduleTasks(await scheduler.getAllTasks(), convKey, event.adapterId),
                  MAX_SCHEDULES_PER_CONVERSATION,
                  convKey,
                  { filter: nextFilter, step: nextStep, assertCurrent: callbackScope.assertActive }
                )
          await enqueue({
            personalContext: personalSinkHost.explicitHostPersonalSinkContext("background-service"),
            adapterId: event.adapterId,
            conversationKey: convKey,
            request: {
              conversationRef: event.deliveryTarget?.conversationRef ?? {
                platform: event.platform,
                adapterId: event.adapterId,
              },
              ...(event.deliveryTarget ? { deliveryTarget: event.deliveryTarget } : {}),
              editTargetMessageId: event.originatingMessageId,
              segments: [segment],
              metadata: { idempotencyKey: `schedule-task-ui:${event.triggerId}` },
            },
            // Automated source enforces delivery-gateway hasNoLeakingPiiDeep (matching /tasks).
            source: "ai-run",
            authorization: { kind: "system-notice", inboundConversationKey: convKey },
          })
        }
        if (taskAction === "filter")
          decide({ status: "accepted", kind: "run_control", action: "schedule_filter" })
        return true
      } catch {
        decide({ status: "failed" })
        return true
      }
    }

    if (isRunControl) {
      if (runAction === "workflow_view") {
        const requestedView =
          event.payload?.workflowView === "dag" ||
          event.payload?.workflowView === "pipeline" ||
          event.payload?.workflowView === "duration"
            ? event.payload.workflowView
            : undefined
        if (!requestedView) {
          decide({ status: "failed" })
          return true
        }
        const activeBinding = hostRunControlBinding
        const existingRun = await getDb()
          .executionRuns.get(runId)
          .catch(() => undefined)
        if (!activeBinding || !existingRun?.latestSnapshot) {
          decide({ status: "expired" })
          return true
        }
        const prevStep =
          typeof activeBinding.presentationState?.workflowViewStep === "number"
            ? activeBinding.presentationState.workflowViewStep
            : 0
        const nextPresentationState = {
          ...(activeBinding.presentationState ?? {}),
          workflowView: requestedView,
          workflowViewStep: prevStep + 1,
        }
        const { updateExecutionRunBinding } = await import("@/lib/db/execution-runs")
        await updateExecutionRunBinding(activeBinding.id, {
          presentationState: nextPresentationState,
        })
        const { getRunningAdapter } = await import("@/lib/connectors/lifecycle")
        const { mayShowRunCard, projectImSafeSnapshot } =
          await import("@/lib/connectors/run-presentation/runner")
        const runningAdapter = getRunningAdapter(event.adapterId)
        const presentationDriver = runningAdapter?.adapter.runPresentation
        // Another view of the card is the run's content sent once more.
        if (presentationDriver && (await mayShowRunCard(activeBinding))) {
          const ref = {
            ...(activeBinding.platformMessageId
              ? { platformMessageId: activeBinding.platformMessageId }
              : {}),
            opaqueState: {
              ...nextPresentationState,
              ...(activeBinding.deliveryTarget
                ? {
                    target: {
                      adapterId: activeBinding.adapterId,
                      conversationKey: activeBinding.conversationKey,
                      sourceMessageId: activeBinding.sourceMessageId,
                      deliveryTarget: activeBinding.deliveryTarget,
                      recipientUserId: activeBinding.recipientUserId,
                      recipientTeamId: activeBinding.recipientTeamId,
                    },
                  }
                : {}),
            },
          }
          const projected = projectImSafeSnapshot(existingRun.latestSnapshot)
          await presentationDriver
            .update(ref, projected.snapshot, {
              checkpoint: async (cp) => {
                await updateExecutionRunBinding(activeBinding.id, {
                  ...(cp.platformMessageId ? { platformMessageId: cp.platformMessageId } : {}),
                  ...(cp.opaqueState ? { presentationState: cp.opaqueState } : {}),
                })
              },
            })
            .catch(() => undefined)
        }
        decide({ status: "accepted", kind: "run_control", action: "workflow_view" })
        return true
      }
      const steerMessage =
        typeof event.payload?.steerMessage === "string" ? event.payload.steerMessage.trim() : ""
      if (runAction === "steer" && !steerMessage) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: "invalid_command",
          message: "steer requires non-empty steerMessage",
          fields: { triggerId: event.triggerId, runId, action: runAction },
        }).catch(() => undefined)
        // Non-terminal so an accidental empty submit never bricks subsequent
        // non-empty steer submissions on the same revision.
        return false
      }
      if (steerMessage) {
        const currentAdapter = await getAdapterInstance(event.adapterId)
        const safety = inspectConnectorText(
          steerMessage,
          currentAdapter?.promptInjectionProtection !== false
        )
        if (safety.action !== "allow") {
          decide({ status: "denied", reason: "content_safety_blocked" })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.policy_blocked",
            at: Date.now(),
            conversationKey: resolvedConversationKey ?? undefined,
            reason: "content_safety_blocked",
            fields: {
              triggerId: event.triggerId,
              reasonCodes: safety.reasonCodes,
              stage: "callback-steer",
            },
          })
          return false
        }
      }
      // Fast local precondition check before emitting the synchronous toast so
      // stale cards, finished runs, and already-resolved interrupts return
      // `{ status: "expired" }` instead of a misleading `"Sent"` toast.
      const existingRun = await getDb()
        .executionRuns.get(runId)
        .catch(() => undefined)
      let resolvedInterruptId =
        typeof event.payload?.interruptId === "string" ? event.payload.interruptId : undefined
      if (existingRun) {
        const isTerminalRun =
          existingRun.status === "completed" ||
          existingRun.status === "failed" ||
          existingRun.status === "cancelled"
        let precheckReject: string | null = null
        if (isTerminalRun && runAction !== "retry" && runAction !== "open_details") {
          precheckReject = "source_rejected"
        } else if (
          runAction !== "retry" &&
          runAction !== "open_details" &&
          typeof existingRun.currentRevision === "number" &&
          existingRun.currentRevision !== runRevision
        ) {
          precheckReject = "revision_conflict"
        } else if (runAction === "approve" || runAction === "deny") {
          const requestedInterruptId = resolvedInterruptId ?? ""
          const pendingInterruptId = existingRun.latestSnapshot?.pendingInterrupt?.id
          const matchesInterrupt =
            Boolean(requestedInterruptId) &&
            Boolean(pendingInterruptId) &&
            (pendingInterruptId === requestedInterruptId ||
              safeStableActivityId(pendingInterruptId!) === requestedInterruptId)
          if (!matchesInterrupt) {
            precheckReject = "interrupt_resolved"
          } else if (pendingInterruptId) {
            resolvedInterruptId = pendingInterruptId
          }
        }
        if (precheckReject) {
          decide({ status: "expired" })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "callback.handler_failed",
            at: Date.now(),
            conversationKey: resolvedConversationKey ?? undefined,
            reason: precheckReject,
            fields: {
              triggerId: event.triggerId,
              runId,
              action: runAction,
              expectedRevision: runRevision,
              currentRevision: existingRun.currentRevision,
            },
          }).catch(() => undefined)
          return true
        }
      }
      // Await durable run-control command persistence BEFORE emitting the
      // `"accepted"` toast or committing callback dedup. If execution throws
      // transiently (e.g. Dexie failure), return `false` (`"retry"`) without
      // a false `"Sent"` receipt so Feishu can safely redeliver the click.
      // Forward typed `reviewDecision` payloads from Squad review cards.
      const rawReviewDecision = event.payload?.reviewDecision
      const reviewDecision =
        rawReviewDecision &&
        typeof rawReviewDecision === "object" &&
        !Array.isArray(rawReviewDecision)
          ? (rawReviewDecision as import("@cognia/plugin-contract/types/execution/run").SquadReviewDecision)
          : undefined
      try {
        const { executeRunControlCommand } = await import("@/lib/execution/run-control")
        const configuredOperators = adapterRow?.settings.runOperatorUserIds
        const operatorIds = Array.isArray(configuredOperators)
          ? configuredOperators.filter((value): value is string => typeof value === "string")
          : []
        const result = await executeRunControlCommand(
          {
            runId,
            action:
              runAction as import("@cognia/plugin-contract/types/execution/run").RunControlAction,
            idempotencyKey: event.triggerId,
            expectedRevision: runRevision,
            actor: {
              platformIdentityId: event.user.id,
              remoteUserId: event.user.remoteUserId,
              displayName: event.user.displayName,
            },
            ...(resolvedInterruptId ? { interruptId: resolvedInterruptId } : {}),
            ...(steerMessage ? { steerMessage } : {}),
            ...(reviewDecision ? { reviewDecision } : {}),
          },
          { operatorIds }
        )
        if (result && !result.accepted) {
          const rejectReason = result.reason ?? "run_control_rejected"
          if (rejectReason === "forbidden") {
            decide({ status: "denied", reason: "actor_forbidden" })
          } else if (
            rejectReason === "revision_conflict" ||
            rejectReason === "interrupt_resolved" ||
            rejectReason === "interrupt_not_found" ||
            rejectReason === "interrupt_stale" ||
            rejectReason === "source_rejected" ||
            rejectReason === "already_retried"
          ) {
            decide({ status: "expired" })
          } else {
            decide({ status: "failed" })
          }
          await appendAudit({
            adapterId: event.adapterId,
            kind: "callback.handler_failed",
            at: Date.now(),
            conversationKey: resolvedConversationKey ?? undefined,
            reason: rejectReason,
            fields: {
              triggerId: event.triggerId,
              runId,
              action: runAction,
              currentRevision: result.currentRevision,
              ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
            },
          }).catch(() => undefined)
          if (resolvedConversationKey) {
            await notifyRunControlRejected(event, resolvedConversationKey, result.reason)
          }
          return true
        }
        decide({ status: "accepted", kind: "run_control", action: runAction })
        return true
      } catch (err) {
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, runId, action: runAction },
        }).catch(() => undefined)
        return false
      }
    }

    if (!resolvedSurfaceId) {
      decide({ status: "expired" })
      // No anchoring surface at all — log and bail. We DON'T fire the
      // handler because A2UI ActionEvents require a target surface.
      await appendAudit({
        adapterId: event.adapterId,
        kind: "callback.unbound",
        at: now,
        conversationKey: resolvedConversationKey ?? undefined,
        reason: "no surfaceId binding",
        message: `triggerId=${event.triggerId}`,
        fields: {
          actionType: event.actionType,
          bindingFound,
        },
      })
      return true
    }

    // ── Step 3: Audit reception ─────────────────────────────────────
    // Admission feedback must not wait for the audit database's write queue.
    void appendAudit({
      adapterId: event.adapterId,
      kind: "callback.received",
      at: now,
      conversationKey: resolvedConversationKey ?? undefined,
      idempotencyKey: event.triggerId,
      message: `${event.actionType} on ${resolvedSurfaceId}${
        resolvedComponentId ? `/${resolvedComponentId}` : ""
      }`,
      fields: {
        actionType: event.actionType,
        value: event.value,
        bindingFound,
      },
    }).catch((err) => console.error("[connector-bus] callback reception audit failed", err))

    // Passive plugin observers (ctx.connectors.onCallback) see every bound
    // callback here, with the resolved conversation key, before any
    // kind-specific short-circuit or the authoritative callbackHandler.
    this.notifyCallbackObservers(event, resolvedConversationKey)

    const settleCallbackCard = async (
      state: ApprovalCardState,
      detail?: string,
      detailContext?: personalSinkHost.PersonalSinkContext
    ) => {
      if (!resolvedConversationKey || !event.originatingMessageId) return
      await settleApprovalCard({
        // Closed states contain only Host copy. Optional echoed detail has no retained producer.
        personalContext:
          detailContext ??
          (detail
            ? personalSinkHost.unverifiedPersonalSinkContext("approval detail source unavailable")
            : personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")),
        adapterId: event.adapterId,
        conversationKey: resolvedConversationKey,
        conversationRef: event.deliveryTarget?.conversationRef ?? {
          platform: event.platform,
          adapterId: event.adapterId,
        },
        surfaceId: resolvedSurfaceId!,
        ...(resolvedBinding?.kind.startsWith("wf_")
          ? { workflowBindingId: resolvedBinding.id }
          : {}),
        messageId: event.originatingMessageId,
        state,
        ...(detail ? { detail } : {}),
        meta: {
          ...(event.user.displayName ? { actorName: event.user.displayName } : {}),
          closedAtMs: Date.now(),
        },
      })
    }

    if (
      resolvedBinding?.kind === "wf_fanout_approve" ||
      resolvedBinding?.kind === "wf_fanout_cancel" ||
      resolvedBinding?.kind === "wf_approve" ||
      resolvedBinding?.kind === "wf_cancel"
    ) {
      const { kind } = resolvedBinding
      const fanout = kind === "wf_fanout_approve" || kind === "wf_fanout_cancel"
      const cancelled =
        kind === "wf_cancel" ||
        kind === "wf_fanout_cancel" ||
        event.value?.toLowerCase() === "cancel" ||
        event.actionType === "dismiss"
      let accepted = false
      try {
        const handle = fanout
          ? (await import("./hitl/workflow-fanout-handler")).handleWorkflowFanoutCallback
          : (await import("./hitl/workflow-approval-handler")).handleWorkflowApprovalCallback
        const outcome = await handle({
          authorizationMode: authDecision.mode,
          binding: resolvedBinding,
          cancelled,
          adapterId: event.adapterId,
          platform: event.platform,
          conversationKey: resolvedConversationKey ?? undefined,
          deliveryTarget: event.deliveryTarget,
          originatingMessageId: event.originatingMessageId,
          onAccepted: () => {
            accepted = true
            decide({ status: "accepted", kind, action: cancelled ? "cancel" : "approve" })
          },
        })
        if (outcome) await settleCallbackCard(outcome.state)
      } catch (err) {
        await appendAudit({
          adapterId: event.adapterId,
          kind: fanout ? "workflow_fanout_failed" : "workflow_approval_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind },
        }).catch(() => undefined)
        return accepted
      }
      return true
    }

    // ── Step 4-pre-b2: issue_action short-circuit (issue tracker cards) ──
    //
    // A button on an issue card (move / run) or on the create-issue
    // confirmation card (file into project / cancel). Applied directly through
    // the same guards the desktop board uses and answered with a tight reply
    // or a refreshed card — no model digest turn. See `lib/issues/im/`.
    if (resolvedBinding?.kind === "issue_action") {
      // A button can start a run, so it answers to the same sender rules a
      // message does: someone the bot ignores, or does not list when it only
      // answers a list, cannot move or run an issue by clicking either. The
      // policy is the layered one an inbound turn gets (bot → character →
      // conversation override). No bot row to read means no policy to check
      // against, and a run is not started on an unknown policy.
      const refusal = adapterRow
        ? await this.issueActionSenderRefusal(event, adapterRow, resolvedConversationKey)
        : "policy-unavailable"
      if (refusal) {
        decide({ status: "denied", reason: refusal })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "issue.card_action_denied",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: refusal,
          fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
        })
        return true
      }
      // This acknowledges routing admission. The handler still owns business
      // validation and reports its eventual result through the existing card.
      decide({ status: "accepted", kind: resolvedBinding.kind, action: event.value })
      try {
        const { handleIssueActionCallback } = await import("@/lib/issues/im/callback-handler")
        const outcome = await handleIssueActionCallback({
          binding: resolvedBinding,
          adapterId: event.adapterId,
          conversationKey: resolvedConversationKey ?? undefined,
          user: event.user,
          ...(event.originatingMessageId
            ? { originatingMessageId: event.originatingMessageId }
            : {}),
        })
        if (event.originatingMessageId && outcome) {
          if (outcome.kind === "created") {
            await settleCallbackCard("approved")
          } else if (outcome.kind === "create_cancelled") {
            await settleCallbackCard("denied")
          } else if (
            outcome.kind === "run_started" &&
            resolvedBinding.surfaceId.startsWith("issue-run-choice:")
          ) {
            await settleCallbackCard("answered")
          }
        }
      } catch (err) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "issue.card_action_denied",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
        })
      }
      return true
    }

    // ── Step 4-pre-b3: notification_action short-circuit (ADR-0042) ──
    //
    // A button on a Notification Center card that was pushed into this chat.
    // The record already says what each button does, so the press runs its
    // registered command directly, with no model digest turn. See
    // `lib/connectors/notifications/action-callback.ts`.
    if (resolvedBinding?.kind === "notification_action") {
      if (resolvedBinding.consumedAt !== undefined) {
        decide({ status: "expired" })
        return true
      }
      const rawNotifFeedback =
        typeof event.payload?.feedback === "string"
          ? event.payload.feedback.trim().slice(0, 500)
          : ""
      if (rawNotifFeedback) {
        const safety = inspectConnectorText(
          rawNotifFeedback,
          adapterRow?.promptInjectionProtection !== false
        )
        if (safety.action !== "allow") {
          decide({ status: "denied", reason: "content_safety_blocked" })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.policy_blocked",
            at: Date.now(),
            conversationKey: resolvedConversationKey ?? undefined,
            reason: "content_safety_blocked",
            fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
          })
          return false
        }
      }
      decide({ status: "accepted", kind: resolvedBinding.kind, action: event.value })
      try {
        const { handleNotificationActionCallback } = await import("./notifications/action-callback")
        await handleNotificationActionCallback({
          binding: { bindingPayload: resolvedBinding.payload },
          adapterId: event.adapterId,
          conversationKey: resolvedConversationKey ?? undefined,
          ...(event.payload
            ? {
                formPayload: {
                  ...event.payload,
                  ...(rawNotifFeedback ? { feedback: rawNotifFeedback } : {}),
                },
              }
            : {}),
          onSettled: async (outcome) => {
            if (
              (outcome.cardKind === "agent_plan_approval" ||
                outcome.cardKind === "stack_delivery_approval") &&
              (outcome.actionId === "approve" || outcome.actionId === "reject")
            ) {
              // Consume sibling approval buttons unconditionally (even when originatingMessageId
              // is absent) so a second press from another client is refused.
              await getDb()
                .connectorCallbackBindings.where("adapterId")
                .equals(event.adapterId)
                .filter((row) => row.surfaceId === resolvedBinding.surfaceId)
                .modify({ consumedAt: Date.now() })
                .catch(() => undefined)
              if (event.originatingMessageId) {
                await settleCallbackCard(outcome.actionId === "approve" ? "approved" : "denied")
              }
            }
          },
          onFailed: async (outcome) => {
            if (outcome.cardKind === "stack_delivery_approval") {
              await getDb()
                .connectorCallbackBindings.where("adapterId")
                .equals(event.adapterId)
                .filter((row) => row.surfaceId === resolvedBinding.surfaceId)
                .modify({ consumedAt: Date.now() })
                .catch(() => undefined)
              if (event.originatingMessageId) {
                await settleCallbackCard("failed")
              }
            }
          },
        })
      } catch (err) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "adapter.error",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
        })
      }
      return true
    }

    // ── Step 4-pre-b4: room_handoff short-circuit (ADR-0177) ──
    //
    // A button on the card that confirms an IM room member's hand-off to a
    // Squad. The press decides the proposal through the `room-squad-handoff`
    // port, as the person who pressed, and the card closes on what was
    // decided (or what an earlier decision was). No model turn: the Squad's
    // result comes back to the room as its own turn when the run ends.
    if (resolvedBinding?.kind === "room_handoff") {
      const cancelled =
        resolvedBinding.payload?.["decision"] === "decline" ||
        (event.value ?? "").toLowerCase() === "cancel" ||
        event.actionType === "dismiss"
      decide({
        status: "accepted",
        kind: resolvedBinding.kind,
        action: cancelled ? "cancel" : "approve",
      })
      try {
        const { handleRoomHandoffCallback } = await import("./hitl/room-handoff-card")
        const outcome = await handleRoomHandoffCallback({
          binding: resolvedBinding,
          cancelled,
          adapterId: event.adapterId,
          ...(resolvedConversationKey ? { conversationKey: resolvedConversationKey } : {}),
          ...(event.user.remoteUserId ? { remoteUserId: event.user.remoteUserId } : {}),
        })
        await settleCallbackCard(
          outcome.state,
          outcome.detail,
          !outcome.result.ok || outcome.result.decision.status === "declined"
            ? personalSinkHost.explicitHostPersonalSinkContext("fixed-notice")
            : // The outcome names the Squad (a Host configuration label) and fixed text.
              personalSinkHost.explicitHostPersonalSinkContext("background-service")
        )
      } catch (err) {
        decide({ status: "failed" })
        await settleCallbackCard("failed")
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
        })
      }
      return true
    }

    // ── Step 4-pre-c: tool_approve short-circuit (control-plane HITL) ──
    //
    // A button on an A2UI tool-permission card. Resolve the pending approval
    // in the in-process registry so the suspended turn continues with the
    // user's decision. "Allow for session" additionally remembers a per-session
    // bypass so the same tool won't re-prompt. No digest turn — the model is
    // already mid-turn waiting on this decision.
    if (resolvedBinding?.kind === "tool_approve") {
      const sessionId = String(resolvedBinding.payload?.["sessionId"] ?? "")
      const requestId = String(resolvedBinding.payload?.["requestId"] ?? "")
      const toolName = String(resolvedBinding.payload?.["toolName"] ?? "")
      const decision = String(resolvedBinding.payload?.["decision"] ?? "deny") as
        "allow" | "deny" | "allow_session" | "allow_request"
      try {
        const [{ applyToolApprovalCallback, answerParkedApproval }, { resolveApproval }] =
          await Promise.all([
            import("@/lib/connectors/hitl/tool-approval"),
            import("@/lib/ai/agent/execution/hitl/approval-registry"),
          ])
        const rawDenyReason =
          decision === "deny" && typeof event.payload?.denyReason === "string"
            ? event.payload.denyReason.trim().slice(0, 500)
            : ""
        if (rawDenyReason) {
          const currentAdapter = await getAdapterInstance(event.adapterId)
          const safety = inspectConnectorText(
            rawDenyReason,
            currentAdapter?.promptInjectionProtection !== false
          )
          if (safety.action !== "allow") {
            decide({ status: "denied", reason: "content_safety_blocked" })
            await appendAudit({
              adapterId: event.adapterId,
              kind: "inbound.policy_blocked",
              at: Date.now(),
              conversationKey: resolvedConversationKey ?? undefined,
              reason: "content_safety_blocked",
              fields: {
                triggerId: event.triggerId,
                reasonCodes: safety.reasonCodes,
                stage: "callback-tool-deny-reason",
              },
            })
            return false
          }
        }
        const interruptId = resolvedBinding.payload?.["interruptId"]
        const approvalRunId = resolvedBinding.payload?.["runId"]
        const { parkedRequest } = await import("@/lib/execution/parked-requests")
        // A turn nobody watches takes its answer from the control gate alone:
        // it is what records the decision for every other place that shows it.
        const parked =
          typeof interruptId === "string" &&
          typeof approvalRunId === "string" &&
          parkedRequest(interruptId) !== undefined
        const { granted, resolved } = parked
          ? await answerParkedApproval({
              runId: approvalRunId,
              interruptId,
              decision,
              ...(rawDenyReason ? { denyReason: rawDenyReason } : {}),
              triggerId: event.triggerId,
              actor: {
                platformIdentityId: event.user.id,
                remoteUserId: event.user.remoteUserId,
                ...(event.user.displayName ? { displayName: event.user.displayName } : {}),
              },
            })
          : applyToolApprovalCallback({
              sessionId,
              requestId,
              toolName,
              decision,
              ...(rawDenyReason ? { reason: rawDenyReason } : {}),
              resolve: resolveApproval,
            })
        decide(
          resolved
            ? { status: "accepted", kind: resolvedBinding.kind, decision }
            : { status: "expired" }
        )
        // Only the turn's own card is closed by the turn.
        if (event.originatingMessageId && (!resolved || parked)) {
          await settleCallbackCard(!resolved ? "expired" : granted ? "approved" : "denied")
        }
        await appendAudit({
          adapterId: event.adapterId,
          kind: granted ? "tool_approve.granted" : "tool_approve.denied",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          fields: { toolName, requestId, decision, resolved, hasReason: Boolean(rawDenyReason) },
        })
      } catch (err) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
        })
      }
      return true
    }

    // ── Step 4-pre-c1: ask_user short-circuit (control-plane HITL) ──
    //
    // A button / text-input on an A2UI `ask_user` question card. Applies the
    // op to the pending prompt in the in-process registry so the suspended
    // `plugin_tool_exec` round-trip resumes with the answer. `toggle`
    // repaints the card in place (multi-select marks); `select` / `submit` /
    // `submit_text` / `skip` settle it and `runImAskUser`'s continuation
    // freezes the card. Never a digest turn.
    //
    // The probe also claims the binding-less input paths that correlate onto
    // a live question card by surfaceId alone: Telegram ForceReply text
    // replies (actionType "input", no binding row), Discord modal submits
    // (the resolved row is `modal_open`, not `ask_user`), and card
    // dismissals. `applyAskUserCallback` re-checks the prompt's own actor
    // scope on those paths because the unified guard never saw an ask_user
    // row; `handled: false` means the surface isn't a live prompt, so the
    // event falls through to the generic A2UI hand-off untouched.
    const askUserRelevant =
      resolvedBinding?.kind === "ask_user" ||
      ((event.actionType === "input" ||
        event.actionType === "submit" ||
        event.actionType === "dismiss") &&
        typeof resolvedSurfaceId === "string" &&
        resolvedSurfaceId.length > 0)
    if (askUserRelevant) {
      try {
        const [{ applyAskUserCallback }, { getPendingAskUserBySurface }] = await Promise.all([
          import("@/lib/connectors/hitl/ask-user-question"),
          import("@/lib/connectors/hitl/ask-user-registry"),
        ])
        const correlated =
          resolvedBinding?.kind === "ask_user" ||
          (resolvedSurfaceId ? getPendingAskUserBySurface(resolvedSurfaceId) !== undefined : false)
        if (correlated) {
          const outcome = await applyAskUserCallback({
            event,
            // Report a toggle once it is stored, before the slow card repaint;
            // a stale prompt or an unknown option reports through the audit
            // hook or the final outcome instead.
            onToggleApplied: () =>
              decide({ status: "accepted", kind: "ask_user", action: "toggle" }),
            ...(resolvedBinding ? { binding: resolvedBinding } : {}),
            ...(resolvedSurfaceId ? { surfaceId: resolvedSurfaceId } : {}),
            operatorIds: Array.isArray(adapterRow?.settings.runOperatorUserIds)
              ? adapterRow!.settings.runOperatorUserIds!.filter(
                  (v): v is string => typeof v === "string"
                )
              : [],
            deps: {
              // Surface-correlated inputs recheck their actor inside the
              // handler. Observe that result instead of duplicating its guard.
              audit: (entry) => {
                if (entry.kind === "callback.forbidden") {
                  decide({ status: "denied", reason: entry.reason ?? "actor_forbidden" })
                } else if (entry.kind === "ask_user.answered" && entry.fields?.stale === true) {
                  decide({ status: "expired" })
                } else if (
                  (entry.kind === "ask_user.answered" || entry.kind === "ask_user.cancelled") &&
                  entry.fields?.resolved === true
                ) {
                  decide({
                    status: "accepted",
                    kind: "ask_user",
                    ...(typeof entry.fields.op === "string" ? { action: entry.fields.op } : {}),
                  })
                }
                return appendAudit(entry)
              },
            },
          })
          if (outcome.handled) {
            decide(
              outcome.resolved
                ? { status: "accepted", kind: "ask_user", action: outcome.op }
                : { status: "failed" }
            )
            return true
          }
        }
        // W06: An `au_*` or `originKind === "ask_user"` surface (including
        // Telegram ForceReply / Discord modal submit after the question ended)
        // is terminally owned by `ask_user` — never leak late replies into a
        // generic model turn.
        const isOwnedAskUserSurface =
          resolvedBinding?.kind === "ask_user" ||
          resolvedBinding?.payload?.["originKind"] === "ask_user" ||
          (typeof resolvedSurfaceId === "string" && resolvedSurfaceId.startsWith("au_"))
        if (isOwnedAskUserSurface) {
          decide({ status: "expired" })
          if (event.originatingMessageId) {
            await settleCallbackCard("expired").catch(() => undefined)
          }
          await appendAudit({
            adapterId: event.adapterId,
            kind: "ask_user.answered",
            at: Date.now(),
            conversationKey: resolvedConversationKey ?? undefined,
            fields: { surfaceId: resolvedSurfaceId, stale: true, resolved: false },
          }).catch(() => undefined)
          if (resolvedConversationKey) {
            await notifyCallbackDenied(event, resolvedConversationKey, "binding_expired", {
              enqueue,
            })
          }
          return true
        }
      } catch (err) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: "ask_user" },
        })
        return true
      }
    }

    // ── Step 4-pre-c2: media_grant short-circuit ──
    //
    // A button on the media-consent card. Writes (or withdraws) the
    // conversation's `MediaModelGrant`, which is the only writer of that field
    // and therefore the only thing that makes `allow_cloud_binary` reachable.
    // No turn is resumed — the card never suspended one; the grant applies from
    // the next message, which is what the card says.
    if (resolvedBinding?.kind === "media_grant") {
      const decision = String(resolvedBinding.payload?.["decision"] ?? "deny") as
        "allow_24h" | "allow_always" | "deny"
      const provider = String(resolvedBinding.payload?.["provider"] ?? "")
      try {
        const { applyMediaGrantCallback } = await import("@/lib/connectors/hitl/media-grant")
        const grantConversationKey =
          resolvedConversationKey ?? resolvedBinding.conversationKey ?? ""
        // A conversation that has never been customised has no override row,
        // and the write cannot create one without the session it belongs to.
        // Resolving it here is what keeps the FIRST press of "Allow" from
        // throwing into `callback.handler_failed` while the card claims the
        // grant applies from the next message.
        const grantSessionId = grantConversationKey
          ? (await findSessionByConversationKey(grantConversationKey))?.id
          : undefined
        const { granted } = await applyMediaGrantCallback({
          adapterId: event.adapterId,
          conversationKey: grantConversationKey,
          decision,
          provider,
          ...(grantSessionId ? { sessionId: grantSessionId } : {}),
        })
        decide({
          status: "accepted",
          kind: resolvedBinding.kind,
          action: granted ? "approve" : "cancel",
        })
        await settleCallbackCard(granted ? "approved" : "denied")
        await appendAudit({
          adapterId: event.adapterId,
          kind: granted ? "media_grant.granted" : "media_grant.denied",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          fields: { provider, decision },
        })
      } catch (err) {
        decide({ status: "failed" })
        await settleCallbackCard("failed")
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
        })
      }
      return true
    }

    // ── Step 4-pre-d: plan_approve short-circuit (ADR-0070 gate) ──
    //
    // A button on an A2UI plan-approval card. Resolves the run's pending plan
    // gate through the same registry the tool card uses, so an IM-triggered
    // team run whose plan tripped the risk gate asks the person in the thread
    // instead of failing because "there is no human" — a premise that is true
    // for a 3am scheduler run and false here.
    //
    // A rejection carries the free text typed alongside it, which lands in the
    // lead's existing re-planning loop: the reply IS the revision instruction.
    if (resolvedBinding?.kind === "plan_approve") {
      const planRunId = String(resolvedBinding.payload?.["runId"] ?? "")
      const requestId = String(resolvedBinding.payload?.["requestId"] ?? "")
      const decision = String(resolvedBinding.payload?.["decision"] ?? "reject") as
        "approve" | "reject"
      const feedback =
        typeof event.payload?.feedback === "string"
          ? event.payload.feedback.trim().slice(0, 500)
          : ""
      if (feedback) {
        const safety = inspectConnectorText(
          feedback,
          adapterRow?.promptInjectionProtection !== false
        )
        if (safety.action !== "allow") {
          decide({ status: "denied", reason: "content_safety_blocked" })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "inbound.policy_blocked",
            at: Date.now(),
            conversationKey: resolvedConversationKey ?? undefined,
            reason: "content_safety_blocked",
            fields: { triggerId: event.triggerId, kind: resolvedBinding.kind, runId: planRunId },
          })
          return true
        }
      }
      try {
        const [{ applyPlanApprovalCallback }, { resolveApproval }] = await Promise.all([
          import("@/lib/connectors/hitl/plan-approval"),
          import("@/lib/ai/agent/execution/hitl/approval-registry"),
        ])
        const { approved, resolved } = applyPlanApprovalCallback({
          runId: planRunId,
          requestId,
          decision,
          ...(feedback ? { feedback } : {}),
          resolve: resolveApproval,
        })
        decide(
          resolved
            ? {
                status: "accepted",
                kind: resolvedBinding.kind,
                action: approved ? "approve" : "cancel",
              }
            : { status: "expired" }
        )
        if (!resolved && event.originatingMessageId) {
          await settleCallbackCard("expired")
        }
        await appendAudit({
          adapterId: event.adapterId,
          kind: approved ? "plan_approve.granted" : "plan_approve.denied",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          // `resolved: false` means the press answered a revision that has
          // already been superseded — worth distinguishing from a real answer.
          fields: { runId: planRunId, requestId, decision, resolved },
        })
      } catch (err) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: resolvedBinding.kind },
        })
      }
      return true
    }

    // ── Step 4a: skill_invoke short-circuit (ADR-0026) ───────────────
    //
    // When the binding is a deferred built-in-skill invocation, route
    // straight to the dispatcher with `hitlBypass: true` (user confirmed)
    // or audit a rejection (user cancelled). Bypasses the standard digest
    // turn so the assistant doesn't see a synthetic "user clicked button"
    // turn — the dispatcher will surface the skill result through the
    // normal chat-loop on its own.
    if (resolvedBinding?.kind === "skill_invoke") {
      const skillId = String(resolvedBinding.payload?.["skillId"] ?? "")
      const nonce = resolvedBinding.skillConfirmationNonce
      if (
        typeof nonce !== "string" ||
        !/^[a-f0-9]{32}$/.test(nonce) ||
        !SKILL_CONFIRMATION_PREFIXES.some(
          (prefix) => resolvedBinding.actionId === `${prefix}${skillId}:${nonce}`
        )
      ) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "builtin_skill_hitl_rejected",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: "skill_confirmation_not_dispatcher_issued",
          fields: { triggerId: event.triggerId },
        })
        return true
      }
      const skillArgs = resolvedBinding.payload?.["args"]
      const value = (event.value ?? "").toLowerCase()
      const cancelled = value === "cancel" || event.actionType === "dismiss"
      if (cancelled || !skillId) {
        decide(
          cancelled
            ? { status: "accepted", kind: resolvedBinding.kind, action: "cancel" }
            : { status: "failed" }
        )
        await appendAudit({
          adapterId: event.adapterId,
          kind: "builtin_skill_hitl_rejected",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: cancelled ? "user_cancelled" : "binding_missing_skill_id",
          message: `Skill HITL rejected for binding ${event.triggerId}`,
          fields: { triggerId: event.triggerId, skillId },
        })
        return true
      }
      decide({ status: "accepted", kind: resolvedBinding.kind, action: "approve" })
      try {
        // Lazy import to avoid pulling the skill registry into adapter
        // bundles that don't need it (mobile lite shells, for instance).
        const { runBuiltInSkill } = await import("@/lib/skills/built-in/dispatcher")
        const { resolveBuiltInSkillContext, resolveBuiltInSkillSessionBinding } =
          await import("@/lib/skills/built-in/context")
        const sessionId = resolvedBinding.payload?.["sessionId"]
        if (typeof sessionId !== "string")
          throw new Error("Skill confirmation is missing its session")
        callbackScope.assertActive()
        const hydrated = await resolveBuiltInSkillContext(sessionId)
        if (
          hydrated.imBinding?.adapterId !== event.adapterId ||
          hydrated.imBinding.conversationKey !== resolvedConversationKey
        )
          throw new Error("Skill confirmation no longer belongs to this session")
        const execution = resolvedBinding.payload?.["executionContext"]
        if (
          execution !== undefined &&
          (!execution ||
            typeof execution !== "object" ||
            Array.isArray(execution) ||
            typeof (execution as Record<string, unknown>).sessionId !== "string" ||
            !(execution as Record<string, string>).sessionId.trim() ||
            ["workspaceRoot", "projectId", "characterId", "originRunId", "confirmationTarget"].some(
              (key) =>
                (execution as Record<string, unknown>)[key] !== undefined &&
                typeof (execution as Record<string, unknown>)[key] !== "string"
            ))
        )
          throw new Error("Skill confirmation execution context is invalid")
        const invoking = execution as
          | {
              sessionId: string
              originRunId?: string
              confirmationTarget?: string
              workspaceRoot?: string
              projectId?: string
              characterId?: string
            }
          | undefined
        const { startToolExecutionRun, finishToolExecutionRun } =
          await import("@/lib/execution/acting-authority")
        const { getRuntimeTranslator } = await import("@/lib/i18n/runtime-translator")
        const t = await getRuntimeTranslator("skills.actingIdentity")
        if (!event.user.remoteUserId?.trim() || (event.user.kind && event.user.kind !== "human"))
          throw new Error("Skill confirmation requires a human requester")
        callbackScope.assertActive()
        const replay = await startToolExecutionRun(invoking?.sessionId ?? sessionId, {
          title: t("confirmedSkillTitle", { skillId }),
          confirmedSkill: {
            ...(typeof invoking?.originRunId === "string"
              ? { originRunId: invoking.originRunId }
              : {}),
            rootSessionId: sessionId,
            requester: {
              kind: "platform",
              platform: event.platform,
              adapterId: event.adapterId,
              remoteUserId: event.user.remoteUserId,
            },
          },
        })
        callbackScope.assertActive()
        let result: Awaited<ReturnType<typeof runBuiltInSkill>> | undefined
        try {
          result = await runBuiltInSkill(skillId, skillArgs, {
            ...hydrated,
            signal,
            ...(invoking
              ? {
                  sessionId: invoking.sessionId,
                  workspaceRoot: invoking.workspaceRoot,
                  projectId: invoking.projectId,
                  characterId: invoking.characterId,
                  confirmationTarget: invoking.confirmationTarget,
                }
              : {}),
            imAuthoritySessionId: sessionId,
            executionRunId: replay.id,
            actingSenders: (() => {
              const scope = event.identityScope as { unionId?: unknown } | undefined
              return event.user.remoteUserId?.trim() &&
                (!event.user.kind || event.user.kind === "human")
                ? [
                    {
                      remoteUserId: event.user.remoteUserId,
                      ...(typeof scope?.unionId === "string" && scope.unionId.trim()
                        ? { unionId: scope.unionId }
                        : {}),
                    },
                  ]
                : ("unknown" as const)
            })(),
            hitlBypass: true,
            // The person in the chat confirmed this very invocation (ADR-0239).
            outboundAuthorization: { kind: "human", actor: "connector-user" },
          })
        } finally {
          if (callbackScope.isActive())
            await finishToolExecutionRun(replay.id, result?.status !== "ok")
        }
        if (skillId !== "schedule.run_now" || result.status !== "error") return true
        const key = resolvedBinding.conversationKey
        if (
          !authDecision.allowed ||
          !callbackScope.isActive() ||
          !key ||
          key !== event.conversationKey ||
          key !== resolvedConversationKey
        )
          return true
        const [current, adapter] = await Promise.all([
          resolveBuiltInSkillSessionBinding(sessionId),
          getAdapterInstance(event.adapterId),
        ])
        if (
          !callbackScope.isActive() ||
          !adapter?.enabled ||
          current.rootSessionId !== sessionId ||
          current.binding?.adapterId !== event.adapterId ||
          current.binding.platform !== event.platform ||
          current.binding.conversationKey !== key ||
          (await this.issueActionSenderRefusal(event, adapter, key))
        )
          return true
        callbackScope.assertActive()
        const authority = await authorizeConnectorCallback({
          event,
          binding: resolvedBinding,
          adapterRow: adapter,
          resolvedConversationKey: key,
          kindClass: resolvedBinding.kind,
        })
        if (!authority.allowed) return true
        callbackScope.assertActive()
        await notifyRunControlRejected(event, key, "schedule_run_unconfirmed", { enqueue })
      } catch (err) {
        if (!callbackScope.isActive()) throw err
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "builtin_skill_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, skillId },
        })
      }
      return true
    }

    // ── Step 4a-recovery: result-card Retry short-circuit ──
    //
    // A failed or interrupted result card's Retry button carries a Host-owned
    // callback binding (`payload.resultRecovery === "retry"`). Enforce
    // single-use consumption + run-conversation ownership, dispatch through
    // the same idempotent `executeRunControlCommand` retry path as the run
    // card, and settle the clicked result card in-place.
    if (
      resolvedBinding?.kind === "callback_query" &&
      (resolvedBinding.payload as { resultRecovery?: unknown } | undefined)?.resultRecovery ===
        "retry"
    ) {
      const recoveryPayload = resolvedBinding.payload as {
        runId?: unknown
        locale?: unknown
      }
      const targetRunId =
        typeof recoveryPayload.runId === "string" ? recoveryPayload.runId.trim() : ""
      if (!targetRunId) {
        decide({ status: "expired" })
        return true
      }
      try {
        const [{ executeRunControlCommand }, { getDb }] = await Promise.all([
          import("@/lib/execution/run-control"),
          import("@/lib/db/schema"),
        ])
        const db = getDb()
        const existingRun = await db.executionRuns.get(targetRunId).catch(() => undefined)
        const convKey = resolvedConversationKey ?? event.conversationKey
        // Verify run-conversation ownership BEFORE consuming the retry binding.
        if (existingRun && convKey) {
          const runBindings = await db.executionRunBindings
            .where("runId")
            .equals(targetRunId)
            .toArray()
            .catch(() => [])
          const ownsRun =
            runBindings.length > 0 &&
            runBindings.some(
              (row) =>
                row.adapterId === event.adapterId &&
                (row.conversationKey === convKey || row.conversationKey.startsWith(`${convKey}:`))
            )
          if (runBindings.length > 0 && !ownsRun) {
            decide({ status: "denied", reason: "run_conversation_mismatch" })
            await appendAudit({
              adapterId: event.adapterId,
              kind: "callback.forbidden",
              at: Date.now(),
              conversationKey: convKey,
              reason: "run_conversation_mismatch",
              fields: { triggerId: event.triggerId, runId: targetRunId, action: "retry" },
            }).catch(() => undefined)
            return true
          }
        }

        // Enforce atomic consume-once when the persisted binding row exists in Dexie.
        let claimedStoredBinding = false
        const storedBinding = await db.connectorCallbackBindings
          .get(resolvedBinding.id)
          .catch(() => undefined)
        if (storedBinding) {
          let alreadyConsumed = storedBinding.consumedAt !== undefined
          if (!alreadyConsumed) {
            await db.transaction("rw", db.connectorCallbackBindings, async () => {
              const live = await db.connectorCallbackBindings.get(resolvedBinding.id)
              if (!live || live.consumedAt !== undefined) {
                alreadyConsumed = true
                return
              }
              await db.connectorCallbackBindings.update(resolvedBinding.id, { consumedAt: now })
              claimedStoredBinding = true
            })
          }
          if (alreadyConsumed) {
            decide({ status: "expired" })
            return true
          }
        } else if (resolvedBinding.consumedAt !== undefined) {
          decide({ status: "expired" })
          return true
        }

        const releaseClaim = async () => {
          if (!claimedStoredBinding) return
          await db.connectorCallbackBindings
            .update(resolvedBinding.id, { consumedAt: undefined })
            .catch(() => undefined)
          claimedStoredBinding = false
        }

        const expectedRevision =
          typeof existingRun?.currentRevision === "number" ? existingRun.currentRevision : 0
        const configuredOperators = adapterRow?.settings.runOperatorUserIds
        const operatorIds = Array.isArray(configuredOperators)
          ? configuredOperators.filter((value): value is string => typeof value === "string")
          : []
        let result: Awaited<ReturnType<typeof executeRunControlCommand>>
        try {
          result = await executeRunControlCommand(
            {
              runId: targetRunId,
              action: "retry",
              idempotencyKey: event.triggerId,
              expectedRevision,
              actor: {
                platformIdentityId: event.user.id,
                remoteUserId: event.user.remoteUserId,
                displayName: event.user.displayName,
              },
            },
            { operatorIds }
          )
        } catch (err) {
          await releaseClaim()
          decide({ status: "failed" })
          await appendAudit({
            adapterId: event.adapterId,
            kind: "callback.handler_failed",
            at: Date.now(),
            conversationKey: convKey,
            reason: err instanceof Error ? err.name : "unknown",
            message: err instanceof Error ? err.message : String(err),
            fields: { triggerId: event.triggerId, runId: targetRunId, action: "retry" },
          }).catch(() => undefined)
          return false
        }
        if (result && !result.accepted) {
          const rejectReason = result.reason ?? "run_control_rejected"
          if (rejectReason === "forbidden") {
            await releaseClaim()
            decide({ status: "denied", reason: "actor_forbidden" })
          } else if (
            rejectReason === "revision_conflict" ||
            rejectReason === "source_rejected" ||
            rejectReason === "already_retried" ||
            rejectReason === "run_not_found"
          ) {
            decide({ status: "expired" })
          } else {
            decide({ status: "failed" })
          }
          await appendAudit({
            adapterId: event.adapterId,
            kind: "callback.handler_failed",
            at: Date.now(),
            conversationKey: convKey ?? undefined,
            reason: rejectReason,
            fields: {
              triggerId: event.triggerId,
              runId: targetRunId,
              action: "retry",
              currentRevision: result.currentRevision,
              ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
            },
          }).catch(() => undefined)
          if (convKey) {
            await notifyRunControlRejected(event, convKey, result.reason)
          }
          return true
        }
        const buildRetriedCard = connectorVendor(event.platform)?.reply?.retriedCard
        if (buildRetriedCard && event.originatingMessageId && convKey) {
          try {
            const [{ enqueueGoverned }, retriedSegment] = await Promise.all([
              import("./delivery-gateway"),
              buildRetriedCard(
                typeof recoveryPayload.locale === "string" ? recoveryPayload.locale : undefined
              ),
            ])
            const parsed = parseConversationKey(convKey)
            await enqueueGoverned({
              personalContext: personalSinkHost.explicitHostPersonalSinkContext("fixed-notice"),
              adapterId: event.adapterId,
              conversationKey: convKey,
              request: {
                conversationRef: event.deliveryTarget?.conversationRef ?? {
                  platform: event.platform,
                  adapterId: event.adapterId,
                  channelId: parsed.remoteChatId,
                  ...(parsed.threadId ? { threadTs: parsed.threadId } : {}),
                },
                ...(event.deliveryTarget ? { deliveryTarget: event.deliveryTarget } : {}),
                editTargetMessageId: event.originatingMessageId,
                segments: [retriedSegment],
                metadata: { idempotencyKey: `result-retried:${event.triggerId}` },
              },
              source: "ai-run",
              authorization: { kind: "system-notice", inboundConversationKey: convKey },
            })
          } catch {
            // Card settlement is best-effort; retry execution has already been accepted.
          }
        }
        decide({ status: "accepted", kind: "run_control", action: "retry" })
        return true
      } catch (err) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: resolvedConversationKey ?? undefined,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, runId: targetRunId, action: "retry" },
        }).catch(() => undefined)
        return true
      }
    }

    // ── Step 4a-help: help_quick_command short-circuit (cross-provider) ──
    //
    // A help/welcome card's quick-command button. Re-enter the inbound
    // pipeline with a synthesised `create` event carrying the resolved
    // command text, exactly as if the user had typed it or clicked the
    // native bot menu. `selfMentioned: true` so an explicit click is never
    // dropped by a mention-only trigger rule.
    if (resolvedBinding?.kind === "help_quick_command") {
      const action = (resolvedBinding.payload as { action?: { value?: unknown } } | undefined)
        ?.action
      const text = typeof action?.value === "string" ? action.value : ""
      const convKey = resolvedConversationKey
      if (!text || !convKey) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.unbound",
          at: Date.now(),
          conversationKey: convKey ?? undefined,
          reason: "help_quick_command:missing_action_or_conversation",
          message: `triggerId=${event.triggerId}`,
        })
        return true
      }
      let parsed
      try {
        parsed = parseConversationKey(convKey)
      } catch {
        decide({ status: "failed" })
        // The bound conversationKey cannot be parsed back into (platform,
        // adapterId, chat) — the synthetic re-entry event cannot be built.
        // Terminal, but audited: a silently dead quick-command button was
        // impossible to diagnose from the trail before this row.
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.unbound",
          at: Date.now(),
          conversationKey: convKey,
          reason: "help_quick_command:unparsable_conversation_key",
          message: `triggerId=${event.triggerId}`,
        }).catch(() => undefined)
        return true
      }
      const synthetic: NormalizedInboundEvent = {
        platform: event.platform,
        adapterId: event.adapterId,
        selfId: event.selfId,
        messageId: `help-cmd:${event.triggerId}`,
        ...(event.deliveryTarget
          ? { conversationAddress: event.deliveryTarget.address, canReplyToMessage: false }
          : {}),
        conversationRef: event.deliveryTarget?.conversationRef ?? {
          platform: event.platform,
          adapterId: event.adapterId,
          channelId: parsed.remoteChatId,
          ...(parsed.threadId ? { threadTs: parsed.threadId } : {}),
        },
        conversationKey: convKey,
        sender: event.user,
        channel: {
          id: convKey,
          kind: event.deliveryTarget?.address.scopeKind ?? (parsed.threadId ? "thread" : "group"),
          platformChannelId: parsed.remoteChatId,
        },
        segments: [{ type: "text", text }],
        plainText: text,
        mentions: { selfMentioned: true, users: [] },
        timestamp: event.timestamp || Date.now(),
        raw: event.raw,
        kind: "create",
      }
      decide({ status: "accepted", kind: resolvedBinding.kind, action: text })
      try {
        await this.dispatchInboundFull(synthetic)
      } catch (err) {
        decide({ status: "failed" })
        await appendAudit({
          adapterId: event.adapterId,
          kind: "callback.handler_failed",
          at: Date.now(),
          conversationKey: convKey,
          reason: err instanceof Error ? err.name : "unknown",
          message: err instanceof Error ? err.message : String(err),
          fields: { triggerId: event.triggerId, kind: "help_quick_command" },
        })
      }
      return true
    }

    // ── Step 4b: Hand off to the bridge ──────────────────────────────
    if (!this.callbackHandler) {
      decide({ status: "failed" })
      return true
    }
    const projected: ConnectorCallbackEvent = {
      ...event,
      surfaceId: resolvedSurfaceId,
      componentId: resolvedComponentId,
      conversationKey: resolvedConversationKey ?? undefined,
    }
    decide({ status: "accepted", kind: resolvedBinding?.kind ?? "generic", action: event.value })
    let started = false
    let unfinished: UnfinishedClick | void
    let failure: unknown
    try {
      unfinished = await this.callbackHandler(projected, resolvedConversationKey, async () => {
        await recordCallbackStarted(event.adapterId, dedupId)
        started = true
      })
    } catch (err) {
      failure = err
      unfinished = started ? "interrupted" : "not_started"
    }
    if (started) await recordCallbackSettled(event.adapterId, dedupId).catch(() => undefined)
    if (!unfinished) return true
    await appendAudit({
      adapterId: event.adapterId,
      kind: "callback.handler_failed",
      at: Date.now(),
      conversationKey: resolvedConversationKey ?? undefined,
      reason: failure instanceof Error ? failure.name : unfinished,
      ...(failure === undefined
        ? {}
        : { message: failure instanceof Error ? failure.message : String(failure) }),
      fields: { triggerId: event.triggerId, surfaceId: resolvedSurfaceId, outcome: unfinished },
    }).catch(() => undefined)
    // The person was told their click was accepted, so they must hear it was not done.
    if (resolvedConversationKey)
      await notifyClickUnfinished(projected, resolvedConversationKey, unfinished)
    // Nothing was done before the start, so the same click may be made again.
    return started
  }

  listAdapters(): PlatformAdapter[] {
    return Array.from(this.adapters.values())
  }

  /**
   * Look up a registered adapter instance by id. Returns `undefined` when
   * no adapter with that id is registered. Used by the runtime to detect
   * optional adapter capabilities (e.g. `streamReply`) before driving an
   * AI turn so it can wire incremental platform-side streaming.
   */
  getAdapter(adapterId: string): PlatformAdapter | undefined {
    return this.adapters.get(adapterId)
  }

  /**
   * Read an adapter's A2UI component-support matrix
   * (`PlatformAdapter.a2uiCapability`) — the per-component-kind
   * `native`/`simulated`/`fallback`/`unsupported` table the assistant and
   * platform mappers use to decide how a surface degrades. Returns `null`
   * when no adapter with that id is registered, so callers can pick a
   * rendering strategy (rich card vs. plain-text mirror) per platform
   * without holding the live adapter.
   */
  getAdapterA2UICapability(adapterId: string): A2UICapabilityMatrix | null {
    const a = this.adapters.get(adapterId)
    return a ? a.a2uiCapability() : null
  }

  /**
   * Read which built-in skill families an adapter can serve on its channel
   * (`PlatformAdapter.platformSkillCapabilities`, e.g. `lark.calendar`
   * read+write). Returns `null` when no adapter with that id is registered
   * and `[]` when the adapter does not declare any — so callers can tell
   * "unknown adapter" apart from "adapter with no skill families".
   */
  getAdapterSkillCapabilities(adapterId: string): readonly PlatformSkillCapability[] | null {
    const a = this.adapters.get(adapterId)
    if (!a) return null
    return a.platformSkillCapabilities ? a.platformSkillCapabilities() : []
  }

  private getGroupAutoSpeakState(conversationKey: string): GroupAutoSpeakState {
    let state = this.groupAutoSpeakStates.get(conversationKey)
    if (!state) {
      state = { recentSpeakAt: [] }
      this.groupAutoSpeakStates.set(conversationKey, state)
      if (this.groupAutoSpeakStates.size > 500) {
        const oldest = this.groupAutoSpeakStates.keys().next().value
        if (oldest !== undefined) this.groupAutoSpeakStates.delete(oldest)
      }
    }
    return state
  }

  /** Test-only: inspect or reset policy state. */
  __getPolicyStateForTesting(): PolicyEvalState {
    return this.policyState
  }

  __resetPolicyStateForTesting(): void {
    this.policyState = {
      recentBotReplyAtByConversation: {},
      recentByUserAndChannel: {},
    }
    this.groupAutoSpeakStates.clear()
  }

  __disposeTimersForTesting(): void {
    this.stranded.clear()
    this.scheduleStrandedJobSweep()
  }
}

let _bus: ConnectorBus | null = null

export function getBus(): ConnectorBus {
  if (!_bus) _bus = new ConnectorBus()
  return _bus
}

/** Test-only reset. */
export function __resetBusForTesting(): void {
  _bus?.__disposeTimersForTesting()
  _bus = null
}
