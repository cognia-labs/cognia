/**
 * Governed outbound delivery gateway for messaging connectors.
 * Enforces outbound delivery policies, personal-visibility checks, fail-closed
 * PII redaction, and audit logging before enqueuing jobs, holding drafts, or
 * sending immediate forwards and urgent notifications.
 */
import { LOCAL_PERSON_RUN, type LocalPersonRun } from "@/lib/execution/acting-authority"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { appendAudit, type AuditEntryInput } from "./audit"
import { captureDatabaseScope } from "@/lib/db/schema"
import {
  enqueueOutbound,
  enqueueOutboundMany,
  type EnqueueInput,
  type OutboundEnqueueOptions,
} from "@/lib/db/outbound-jobs"
import { createDraft, type CreateDraftInput } from "@/lib/db/connector-drafts"
import type { ConnectorDraftRow, OutboundJobRow, OutboundJobSource } from "@/lib/db/connector-types"
import { stableJson } from "@/lib/utils/stable-json"
import {
  planDelivery,
  planUnplannedStream,
  OUTBOUND_DELIVERY_POLICY_VERSION,
  type DeliveryDecision,
  type DeliveryDenyReason,
  type DeliveryPlanInput,
  type DeliveryReceipt,
  type InThreadAuthorization,
  type OutboundAuthorization,
  type UnplannedStreamDecision,
} from "@/lib/policy/action-review/plan-delivery"
import { toDeliveryReceiptRow } from "@/lib/policy/action-review/projection"
import { personTarget, type OutboundTarget } from "@/lib/policy/action-review/outbound-targets"
import type {
  ForwardMessageInput,
  OutboundRequest,
  OutboundResult,
  PlatformAdapter,
  UrgentChannel,
} from "@cognia/plugin-contract/types/connectors/index"
import {
  buildConversationKey,
  parseConversationKey,
} from "@cognia/plugin-contract/types/connectors/event"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import {
  checkPersonalSink,
  withPersonalSinkAttempt,
  recordPersonalSinkReceipt,
  explicitHostPersonalSinkContext,
  type PersonalSinkContext,
} from "@/lib/execution/personal-sink"
import {
  checkConnectorPersonalSink,
  narrowPersonalDelivery,
  personalDeliveryNotice,
  sendPersonalDeliveryNotice,
} from "./personal-delivery"
import { attachPersonalDisclosure } from "./personal-disclosure"
import { hasPersonalDisclosureCapability } from "@/lib/execution/personal-disclosure"

export type OutboundJobInfo = OutboundJobRow
export type { OutboundAuthorization } from "@/lib/policy/action-review/plan-delivery"

const AUTOMATED_SOURCES = new Set<EnqueueInput["source"]>(["ai-run", "workflow", "skill", "plugin"])
const AUDIT_WRITE_CONCURRENCY = 16

export class ConnectorDeliveryPiiError extends Error {
  readonly code = "connector_delivery_pii_rejected"

  constructor(readonly source: EnqueueInput["source"]) {
    super(`Connector delivery from '${source}' was rejected by the fail-closed PII gate`)
    this.name = "ConnectorDeliveryPiiError"
  }
}

/** The outbound policy refused a delivery (ADR-0239). Nothing was persisted. */
export class ConnectorDeliveryDeniedError extends Error {
  readonly code = "connector_delivery_denied"

  constructor(
    readonly source: EnqueueInput["source"],
    readonly reason: DeliveryDenyReason
  ) {
    super(`Connector delivery from '${source}' was refused: ${DENY_REASON_TEXT[reason]}`)
    this.name = "ConnectorDeliveryDeniedError"
  }
}

const DENY_REASON_TEXT: Record<DeliveryDenyReason, string> = {
  personal:
    "the audience cannot receive this person's private content; only that person may disclose it",
  fenced: "a person refused this recipient for the current request",
  "conversation-mismatch": "it named a conversation other than the one it answers",
  unapproved:
    "nothing authorized this recipient, and a delivery sent at once cannot wait for a person; queue it (ctx.connectors.enqueueSend) so it can be approved",
}

/**
 * The outbound policy held a delivery as a draft for a person to approve
 * (ADR-0239). Thrown only where the caller's contract has no way to say
 * "drafted", such as a plugin's `ctx.connectors.enqueueSend`.
 */
export class ConnectorDeliveryHeldError extends Error {
  readonly code = "connector_delivery_held"

  constructor(readonly draftId: string) {
    super("Connector delivery held as a draft: a person approves it before it is sent")
    this.name = "ConnectorDeliveryHeldError"
  }
}

type HumanSource = "manual" | "draft-approved"
type AutomatedSource = Exclude<OutboundJobSource, HumanSource>

/** What a caller hands the gateway. `authorizedBy` is the gateway's to write. */
type GovernedBase = Omit<
  EnqueueInput,
  "source" | "authorizedBy" | "authorizationProvenance" | "receipt"
> & {
  personalContext: PersonalSinkContext
  /** Optional deferred action stored on the draft if outbound policy holds this delivery. */
  draftPostApprovalAction?: ConnectorDraftRow["postApprovalAction"]
}

/**
 * One governed delivery. A person's own send (`manual`, `draft-approved`)
 * needs no authorization; every automated source names what authorizes it
 * (ADR-0239, `lib/policy/action-review/plan-delivery.ts`).
 * These labels govern the audience, never personal credential admission.
 */
export type GovernedEnqueueInput =
  | (GovernedBase & { source: HumanSource; authorization?: OutboundAuthorization })
  | (GovernedBase & { source: AutomatedSource; authorization: OutboundAuthorization })

/**
 * What lets a delivery reach its conversation. The fixed text that stands in
 * for one withheld for its personal content goes there on this alone.
 */
export type NoticeStanding = (
  | { source: HumanSource; authorization?: OutboundAuthorization }
  | { source: AutomatedSource; authorization: OutboundAuthorization }
) &
  Pick<EnqueueInput, "proactivePushKey">

/** The standing of a job already queued: what authorized it covers its chat. */
export function noticeStandingOf(
  job: Pick<
    OutboundJobRow,
    "source" | "conversationKey" | "authorizedBy" | "authorizationProvenance" | "proactivePushKey"
  >,
  conversationKey: string = job.conversationKey
): NoticeStanding {
  return {
    source: job.source,
    authorization: {
      kind: "rerouted",
      from: {
        conversationKey,
        ...(job.authorizedBy ? { authorizedBy: job.authorizedBy } : {}),
        ...(job.authorizationProvenance ? { provenance: job.authorizationProvenance } : {}),
      },
    },
    ...(job.proactivePushKey ? { proactivePushKey: job.proactivePushKey } : {}),
  }
}

/**
 * A delivery that is either queued or refused, never drafted: a person's own
 * send, a reply or notice into the conversation it answers, or a job the
 * outbound runner moves to a sibling bot of the same chat.
 */
export type InThreadEnqueueInput =
  | (GovernedBase & { source: HumanSource; authorization?: undefined })
  | (GovernedBase & { source: OutboundJobSource; authorization: InThreadAuthorization })

/**
 * A delivery that goes out at once instead of through the queue: a plugin's
 * authorized stream frame, an urgent push, or a forward of messages already
 * sent. It is planned like any other (`immediate`), and refused where another
 * would be drafted, since there is no draft to hold it in.
 */
export interface ImmediateDeliveryInput {
  personalContext: PersonalSinkContext
  /** Host-addressed request, when this immediate sink supports private narrowing. */
  request?: OutboundRequest
  deliveryMode?: "reply" | "proactive" | "reengagement"
  adapterId: string
  /** The conversation it reaches; absent when the request names only a platform reference. */
  conversationKey?: string
  /**
   * The people it reaches, when that is not the conversation: an urgent push
   * (see {@link DeliveryPlanInput.recipients}).
   */
  recipients?: readonly OutboundTarget[]
  /** What it sends, for the PII gate. Absent for a forward or an urgent push, which send nothing new. */
  segments?: OutboundRequest["segments"]
  idempotencyKey?: string
  /**
   * Who sends it. Planned by `authorization` whatever the source: an SLA
   * escalation's urgent push keeps the `manual` source of its notice.
   */
  source: OutboundJobSource
  authorization: OutboundAuthorization
  /** Stops it until the moment it is sent; what was sent stays sent. */
  signal?: AbortSignal
  /** The audit row the send leaves. */
  auditKind: "delivery.forward_direct" | "delivery.urgent_direct" | "delivery.stream_authorized"
  auditFields?: Record<string, unknown>
}

/**
 * An urgent push notification: the platform re-notifies `userIds` about a
 * message already sent. Planned as an immediate delivery to those recipients,
 * every one of whom must be authorized.
 */
export interface GovernedUrgentInput {
  personalContext: PersonalSinkContext
  adapterId: string
  messageId: string
  userIds: readonly string[]
  via?: UrgentChannel
  /** The conversation the message is in, when the caller knows it: its configured lists count. */
  conversationKey?: string
  source: OutboundJobSource
  authorization: OutboundAuthorization
  auditFields?: Record<string, unknown>
}

/** The result a refused immediate delivery returns. */
export const CONNECTOR_DELIVERY_DENIED_CODE = "connector_delivery_denied"

/** Queued for the outbound runner, or held as a draft for a person to approve. */
export type EnqueueGovernedResult =
  { kind: "queued"; job: OutboundJobRow } | { kind: "drafted"; draft: ConnectorDraftRow }

/** What a withheld delivery's audit row names. */
interface WithheldSubject {
  adapterId: string
  conversationKey: string
  idempotencyKey?: string
  source: OutboundJobSource
}

export interface ConnectorDeliveryGatewayDependencies {
  persistOne(input: EnqueueInput, options?: OutboundEnqueueOptions): Promise<OutboundJobRow>
  persistMany(
    inputs: readonly EnqueueInput[],
    options?: OutboundEnqueueOptions
  ): Promise<OutboundJobRow[]>
  getAdapter(adapterId: string): PlatformAdapter | undefined | Promise<PlatformAdapter | undefined>
  piiGate(value: unknown): boolean
  checkPersonal: typeof checkConnectorPersonalSink
  appendAudit(entry: AuditEntryInput): Promise<unknown>
  planDelivery(input: DeliveryPlanInput): Promise<DeliveryDecision>
  createDraft(input: CreateDraftInput): Promise<ConnectorDraftRow>
  recordReceipt(receipt: DeliveryReceipt): Promise<void>
  /** Whether a stream no plan covers may run, and its shadow record (`planUnplannedStream`). */
  planStream(input: {
    adapterId: string
    ownerRef: string
    source: OutboundJobSource
    personalContext: PersonalSinkContext
    payload?: unknown
  }): Promise<UnplannedStreamDecision>
  /** The clock that groups a stream's frames. */
  now(): number
  /** The adapter's own forward (`bus.forwardOutbound`). */
  forward(adapterId: string, input: ForwardMessageInput): Promise<OutboundResult>
  /** The adapter's own urgent push (`bus.sendUrgentOutbound`). */
  sendUrgent(
    adapterId: string,
    messageId: string,
    userIds: string[],
    via?: UrgentChannel
  ): Promise<OutboundResult>
}

async function recordDeliveryReceipt(receipt: DeliveryReceipt): Promise<void> {
  const { projectActionReviewSettled } = await import("@/lib/policy/action-review/projection")
  await projectActionReviewSettled(receipt.request, receipt.decision)
}

const defaultDependencies: ConnectorDeliveryGatewayDependencies = {
  persistOne: enqueueOutbound,
  persistMany: enqueueOutboundMany,
  // Keep the bus behind the diagnostic-only path. A static import here makes
  // every ordinary enqueue caller load the complete connector runtime graph
  // and creates a delivery-gateway ↔ outbound-runner cycle.
  getAdapter: async (adapterId) => {
    const { getBus } = await import("./bus")
    return getBus().getAdapter(adapterId)
  },
  piiGate: hasNoLeakingPiiDeep,
  checkPersonal: checkConnectorPersonalSink,
  appendAudit,
  planDelivery: (input) => planDelivery(input),
  createDraft,
  recordReceipt: recordDeliveryReceipt,
  planStream: (input) => planUnplannedStream(input),
  now: () => Date.now(),
  forward: async (adapterId, input) => {
    const { getBus } = await import("./bus")
    return getBus().forwardOutbound(adapterId, input)
  },
  sendUrgent: async (adapterId, messageId, userIds, via) => {
    const { getBus } = await import("./bus")
    return getBus().sendUrgentOutbound(adapterId, messageId, userIds, via)
  },
}

/**
 * The conversation a forward reaches. `target` is a conversation key or a
 * bare platform chat id, the shapes the adapters accept. A key of another
 * bot, or a bare id when the adapter's platform is unknown, names none.
 */
export function forwardConversationKey(
  adapterId: string,
  platform: PlatformKind | undefined,
  target: string
): string | undefined {
  const trimmed = target.trim()
  if (!trimmed) return undefined
  if (trimmed.includes(":")) {
    try {
      const parsed = parseConversationKey(trimmed)
      return parsed.adapterId === adapterId && parsed.remoteChatId ? trimmed : undefined
    } catch {
      return undefined
    }
  }
  return platform ? buildConversationKey(platform, adapterId, trimmed) : undefined
}

/** Frames to one reference this close together are one stream, recorded once. */
export const UNPLANNED_STREAM_IDLE_MS = 60_000
/** How many streams the gateway remembers at once to group their frames. */
const TRACKED_STREAM_LIMIT = 256

/** One frame of a stream no plan covers (a plugin's `streamReply`). */
export interface UnplannedStreamInput {
  streamKey?: string
  personalContext: PersonalSinkContext
  conversationKey?: string
  payload?: unknown
  adapterId: string
  /** The sender's own platform reference the frame goes to: frames to the same one are one stream. */
  conversationRef: unknown
  source: AutomatedSource
  /** Who sends it, as an unattended delivery's owner: `plugin:<id>`. */
  ownerRef: string
  auditFields?: Record<string, unknown>
}

/** A forward of messages already sent, by an automated sender. */
export interface GovernedForwardInput {
  personalContext: PersonalSinkContext
  adapterId: string
  forward: ForwardMessageInput
  source: AutomatedSource
  authorization: OutboundAuthorization
  signal?: AbortSignal
  auditFields?: Record<string, unknown>
}

function noticeStanding(input: GovernedEnqueueInput | ImmediateDeliveryInput): NoticeStanding {
  return {
    source: input.source,
    authorization: input.authorization,
    ...("proactivePushKey" in input && input.proactivePushKey
      ? { proactivePushKey: input.proactivePushKey }
      : {}),
  } as NoticeStanding
}

function toPlanInput(input: GovernedEnqueueInput): DeliveryPlanInput {
  return {
    adapterId: input.adapterId,
    conversationKey: input.conversationKey,
    source: input.source,
    personalContext: input.personalContext,
    payload: input.request,
    canNarrowPersonal: !input.request.editTargetMessageId,
    ...(input.request.sendOptions?.mode ? { deliveryMode: input.request.sendOptions.mode } : {}),
    ...(input.authorization ? { authorization: input.authorization } : {}),
  }
}

async function toPersisted(
  input: GovernedEnqueueInput,
  decision: Extract<DeliveryDecision, { action: "send" }>,
  plannedAt: number
): Promise<EnqueueInput> {
  const {
    authorization: _authorization,
    personalContext: _personalContext,
    draftPostApprovalAction: _draftPostApprovalAction,
    ...rest
  } = input
  return {
    ...rest,
    personalSourceContext: structuredClone(input.personalContext),
    ...(decision.authorizedBy ? { authorizedBy: decision.authorizedBy } : {}),
    authorizationProvenance: {
      schemaVersion: 1,
      ...decision.provenance,
      policyVersion: OUTBOUND_DELIVERY_POLICY_VERSION,
      plannedAt,
      ...(input.authorization ? { authorization: structuredClone(input.authorization) } : {}),
    },
    ...(decision.receipt ? { receipt: await toDeliveryReceiptRow(decision.receipt) } : {}),
  }
}

/**
 * The single governed entry point for ordinary connector delivery.
 * Persistence stays in `lib/db/outbound-jobs`; policy, provenance and the
 * explicit diagnostic waiver live here so business callers cannot silently
 * bypass one while retaining the others.
 *
 * Every delivery is planned by the outbound policy first (ADR-0239,
 * `planDelivery`): under enforcement it is queued with what authorized it
 * (`authorizedBy`), held as a draft for a person to approve, or refused with
 * {@link ConnectorDeliveryDeniedError}. A queued automated delivery then
 * passes the PII gate; a draft does not need to, because a person reads it
 * before it is sent.
 */
export class ConnectorDeliveryGateway {
  private readonly dependencies: ConnectorDeliveryGatewayDependencies
  /** When each recent stream sent its last frame, by sender, bot and reference. */
  private readonly streams = new Map<string, number>()
  private readonly withheldStreams = new Set<string>()

  constructor(dependencies: Partial<ConnectorDeliveryGatewayDependencies> = {}) {
    this.dependencies = { ...defaultDependencies, ...dependencies }
  }

  /**
   * Queue a delivery that is never drafted (see {@link InThreadEnqueueInput}).
   * Throws {@link ConnectorDeliveryDeniedError} when the policy refuses it.
   */
  async enqueue(
    input: InThreadEnqueueInput,
    options?: OutboundEnqueueOptions
  ): Promise<OutboundJobInfo> {
    const [result] = await this.deliver([input as GovernedEnqueueInput], options)
    // `planDelivery` only queues or refuses these; a draft here is a bug.
    if (result.kind !== "queued") {
      throw new Error("connector delivery gateway: an in-thread delivery was held as a draft")
    }
    return result.job
  }

  /**
   * Queue an automated delivery the policy may hold as a draft for a person
   * to approve. Throws {@link ConnectorDeliveryDeniedError} when it refuses it.
   */
  async enqueueAuthorized(
    input: GovernedEnqueueInput,
    options?: OutboundEnqueueOptions
  ): Promise<EnqueueGovernedResult> {
    const [result] = await this.deliver([input], options)
    return result
  }

  /**
   * Queue the fixed text that stands in for a delivery withheld for its
   * personal content. The text is exempt from that check alone: where the
   * delivery itself could not have gone, nothing is sent and nothing drafted.
   */
  async enqueueNotice(
    input: GovernedEnqueueInput,
    options?: OutboundEnqueueOptions
  ): Promise<void> {
    try {
      await this.deliver([input], options, { immediate: true })
    } catch (error) {
      if (!(error instanceof ConnectorDeliveryDeniedError)) throw error
    }
  }

  /**
   * Batch variant: one persistence transaction and one wake for what is
   * queued. One refused delivery refuses the batch, so nothing a person
   * refused goes out alongside the rest.
   */
  async enqueueMany(
    inputs: readonly GovernedEnqueueInput[],
    options?: OutboundEnqueueOptions
  ): Promise<EnqueueGovernedResult[]> {
    return this.deliver(inputs, options)
  }

  /**
   * One answer sent in parts (its text, then a job for each file). They are
   * queued together, or held together as one draft: a person who approves the
   * text must see the files that belong to it.
   */
  async enqueueAnswer(
    parts: readonly GovernedEnqueueInput[],
    options?: OutboundEnqueueOptions
  ): Promise<EnqueueGovernedResult[]> {
    return this.deliver(parts, options, { oneDraft: true })
  }

  /**
   * Send one frame of a stream (`streamReply`), which no plan covers: a
   * stream names no conversation the host can check, and sends one frame per
   * update, so it can be neither planned nor drafted. Under enforcement it
   * may not: `stream` is not called, the result is `false` ("no streaming"),
   * and the caller falls back to a governed send. In shadow mode it streams,
   * and the first frame of each stream records a receipt saying enforcement
   * would not have let it, plus a `delivery.stream_unplanned` audit row.
   * Frames to the same reference less than {@link UNPLANNED_STREAM_IDLE_MS}
   * apart are one stream. A planning failure does not stream.
   */
  async streamUnplanned(
    input: UnplannedStreamInput,
    stream: () => Promise<boolean>,
    finishWithNotice?: () => Promise<void>
  ): Promise<boolean> {
    let decision: UnplannedStreamDecision
    try {
      decision = await this.dependencies.planStream({
        adapterId: input.adapterId,
        ownerRef: input.ownerRef,
        source: input.source,
        personalContext: input.personalContext,
        payload: input.payload,
      })
    } catch {
      return false
    }
    if (!decision.stream) {
      if (decision.personalWithheld && finishWithNotice) {
        const key = stableJson([
          input.ownerRef,
          input.adapterId,
          input.streamKey,
          input.conversationRef,
        ])
        if (!this.withheldStreams.has(key)) {
          this.withheldStreams.add(key)
          if (this.withheldStreams.size > TRACKED_STREAM_LIMIT)
            this.withheldStreams.delete(this.withheldStreams.values().next().value!)
          await finishWithNotice().catch(() => undefined)
        }
      }
      return false
    }
    if (decision.receipt && this.startsStream(input)) {
      await this.recordReceipt(decision.receipt)
      await Promise.resolve(
        this.dependencies.appendAudit({
          adapterId: input.adapterId,
          kind: "delivery.stream_unplanned",
          at: this.dependencies.now(),
          fields: {
            ...input.auditFields,
            source: input.source,
            governed: false,
            receiptId: decision.receipt.request.requestId,
          },
        })
      ).catch(() => undefined)
    }
    return stream()
  }

  /** Whether this frame starts a stream, rather than continuing a recent one. */
  private startsStream(input: UnplannedStreamInput): boolean {
    const now = this.dependencies.now()
    let key: string
    try {
      key = `${input.ownerRef}\u0000${input.adapterId}\u0000${stableJson(input.conversationRef)}`
    } catch {
      // A reference that cannot be serialized is never grouped.
      return true
    }
    const last = this.streams.get(key)
    // Re-inserted so the map stays ordered by last frame.
    this.streams.delete(key)
    this.streams.set(key, now)
    if (this.streams.size > TRACKED_STREAM_LIMIT) {
      const oldest = this.streams.keys().next().value
      if (oldest !== undefined) this.streams.delete(oldest)
    }
    return last === undefined || now - last >= UNPLANNED_STREAM_IDLE_MS
  }

  /**
   * Forward messages to another conversation, planned as a delivery to it
   * that cannot wait ({@link sendNow}): under enforcement a forward nothing
   * authorized is a failed result, {@link CONNECTOR_DELIVERY_DENIED_CODE}.
   */
  async forward(input: GovernedForwardInput): Promise<OutboundResult> {
    const adapter = await this.dependencies.getAdapter(input.adapterId)
    const conversationKey = forwardConversationKey(
      input.adapterId,
      adapter?.meta.type,
      input.forward.target
    )
    return this.sendNow(
      {
        adapterId: input.adapterId,
        ...(conversationKey ? { conversationKey } : {}),
        source: input.source,
        authorization: input.authorization,
        personalContext: input.personalContext,
        ...(input.signal ? { signal: input.signal } : {}),
        auditKind: "delivery.forward_direct",
        ...(input.auditFields ? { auditFields: input.auditFields } : {}),
      },
      () => this.dependencies.forward(input.adapterId, input.forward)
    )
  }

  /**
   * Send an urgent push ({@link GovernedUrgentInput}). Under enforcement a
   * push to anyone nothing authorized is a failed result,
   * {@link CONNECTOR_DELIVERY_DENIED_CODE}, and nobody is notified.
   */
  async urgent(input: GovernedUrgentInput): Promise<OutboundResult> {
    const userIds = input.userIds.map((id) => id.trim())
    const recipients = userIds.map(
      (id): OutboundTarget =>
        personTarget(input.adapterId, id) ?? {
          kind: "unknown",
          channel: input.adapterId,
          recipient: "*",
        }
    )
    return this.sendNow(
      {
        adapterId: input.adapterId,
        ...(input.conversationKey ? { conversationKey: input.conversationKey } : {}),
        recipients,
        source: input.source,
        authorization: input.authorization,
        personalContext: input.personalContext,
        auditKind: "delivery.urgent_direct",
        auditFields: {
          ...input.auditFields,
          messageId: input.messageId,
          recipientCount: userIds.length,
          ...(input.via ? { via: input.via } : {}),
        },
      },
      () => this.dependencies.sendUrgent(input.adapterId, input.messageId, userIds, input.via)
    )
  }

  /** Direct wire probe. Never use this for a business send. */
  async sendDiagnostic(
    adapterId: string,
    request: OutboundRequest,
    localAuthorization?: LocalPersonRun
  ): Promise<OutboundResult> {
    const adapter = await this.dependencies.getAdapter(adapterId)
    if (!adapter) {
      return {
        ok: false,
        error: { code: "adapter_not_found", message: adapterId, retryable: false },
      }
    }
    // This named Host-only probe sends the person's own diagnostic input;
    // business/run output must use enqueue/sendNow instead.
    const personal = await this.dependencies.checkPersonal(
      explicitHostPersonalSinkContext("typed-send"),
      adapterId,
      request.deliveryTarget?.address.conversationKey,
      request,
      { request, adapter }
    )
    if (personal.outcome !== "allow")
      return {
        ok: false,
        error: {
          code: CONNECTOR_DELIVERY_DENIED_CODE,
          message: "Diagnostic audience is unverified",
          retryable: false,
        },
      }
    const result =
      localAuthorization === LOCAL_PERSON_RUN
        ? await adapter.send(request, { localAuthorization })
        : await adapter.send(request)
    await Promise.resolve(
      this.dependencies.appendAudit({
        adapterId,
        kind: "delivery.diagnostic_direct",
        at: Date.now(),
        idempotencyKey: request.metadata.idempotencyKey,
        reason: result.ok ? "diagnostic_succeeded" : result.error?.code,
        fields: { governed: false, outcome: result.ok ? "succeeded" : "failed" },
      })
    ).catch(() => undefined)
    return result
  }

  /**
   * Plan an {@link ImmediateDeliveryInput} and, when the policy lets it go,
   * run `send`. A refusal is returned as a failed result
   * ({@link CONNECTOR_DELIVERY_DENIED_CODE}), the shape the direct callers
   * already return; a PII rejection throws {@link ConnectorDeliveryPiiError},
   * as a queued delivery's does.
   */
  async sendNow(
    input: ImmediateDeliveryInput,
    send: (narrowedRequest?: OutboundRequest) => Promise<OutboundResult>
  ): Promise<OutboundResult> {
    const { signal, ...message } = input
    signal?.throwIfAborted()
    input = {
      ...structuredClone(message),
      personalContext: withPersonalSinkAttempt(input.personalContext),
    }
    const personalContext = input.personalContext
    const adapter = input.request ? await this.dependencies.getAdapter(input.adapterId) : undefined
    const personal = await this.dependencies.checkPersonal(
      personalContext,
      input.adapterId,
      input.conversationKey,
      input.request ?? input.segments,
      {
        request: input.request,
        recipients: input.recipients,
        canNarrow: Boolean(input.request) && !input.request?.editTargetMessageId,
        adapter,
      }
    )
    let narrowed =
      personal.outcome === "narrow" && input.request && input.conversationKey
        ? await narrowPersonalDelivery(
            adapter,
            input.conversationKey,
            input.request,
            personal.person
          ).catch(() => undefined)
        : undefined
    if (narrowed && input.request && input.conversationKey && personal.outcome === "narrow")
      narrowed = await attachPersonalDisclosure(
        personalContext,
        { adapterId: input.adapterId, conversationKey: input.conversationKey },
        input.request,
        narrowed,
        personal.persons
      )
    if (personal.outcome !== "allow" && !narrowed) {
      if (personal.outcome === "narrow")
        await this.dependencies.checkPersonal(
          personalContext,
          input.adapterId,
          input.conversationKey,
          input.request ?? input.segments,
          { request: input.request, adapter }
        )
      if (input.request && input.conversationKey)
        await sendPersonalDeliveryNotice(
          adapter,
          input.conversationKey,
          input.request,
          false,
          noticeStanding(input)
        )
      return {
        ok: false,
        error: {
          code: CONNECTOR_DELIVERY_DENIED_CODE,
          message: new ConnectorDeliveryDeniedError(input.source, "personal").message,
          retryable: false,
        },
      }
    }
    const decision = await this.dependencies.planDelivery({
      adapterId: input.adapterId,
      conversationKey: input.conversationKey ?? "",
      source: input.source,
      authorization: input.authorization,
      personalContext: input.personalContext,
      payload: input.request ?? input.segments,
      canNarrowPersonal: Boolean(input.request) && !input.request?.editTargetMessageId,
      immediate: true,
      ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
      ...(input.recipients ? { recipients: input.recipients } : {}),
    })
    const subject = {
      adapterId: input.adapterId,
      conversationKey: input.conversationKey ?? "",
      idempotencyKey: input.idempotencyKey,
      source: input.source,
    }
    if (decision.action !== "send") {
      // `immediate` turns a draft into a refusal; a draft here is a bug.
      const reason = decision.action === "deny" ? decision.reason : "unapproved"
      await this.recordReceipt(decision.receipt)
      await this.auditWithheld(subject, "outbound.denied", decision.receipt, { reason })
      return {
        ok: false,
        error: {
          code: CONNECTOR_DELIVERY_DENIED_CODE,
          message: new ConnectorDeliveryDeniedError(input.source, reason).message,
          retryable: false,
        },
      }
    }
    if (input.segments && !this.dependencies.piiGate(input.segments)) {
      throw new ConnectorDeliveryPiiError(input.source)
    }
    if (decision.receipt) await this.recordReceipt(decision.receipt)
    const finalRequest = narrowed?.request ?? input.request
    const finalPersonal = await this.dependencies.checkPersonal(
      personalContext,
      input.adapterId,
      narrowed?.conversationKey ?? input.conversationKey,
      finalRequest ?? input.segments,
      {
        request: finalRequest,
        recipients: input.recipients,
        canNarrow: Boolean(finalRequest) && !finalRequest?.editTargetMessageId,
        adapter,
      }
    )
    if (finalPersonal.outcome === "narrow" && finalRequest && input.conversationKey)
      narrowed = await narrowPersonalDelivery(
        adapter,
        narrowed?.conversationKey ?? input.conversationKey,
        finalRequest,
        finalPersonal.person
      ).catch(() => undefined)
    if (finalPersonal.outcome === "withhold" || (finalPersonal.outcome === "narrow" && !narrowed)) {
      if (input.request && input.conversationKey)
        await sendPersonalDeliveryNotice(
          adapter,
          input.conversationKey,
          input.request,
          false,
          noticeStanding(input)
        )
      return {
        ok: false,
        error: {
          code: CONNECTOR_DELIVERY_DENIED_CODE,
          message: new ConnectorDeliveryDeniedError(input.source, "personal").message,
          retryable: false,
        },
      }
    }
    if (narrowed && (personal.outcome === "narrow" || finalPersonal.outcome === "narrow"))
      await recordPersonalSinkReceipt(
        personalContext,
        [
          personal.outcome === "narrow"
            ? personal.person
            : (
                finalPersonal as {
                  person: import("@cognia/plugin-contract/types/execution/acting-identity").PrincipalRefV1
                }
              ).person,
        ],
        "narrow",
        narrowed.request,
        { adapterId: input.adapterId, conversationKey: input.conversationKey }
      )
    signal?.throwIfAborted()
    const result = await send(narrowed?.request)
    if (narrowed && input.request && input.conversationKey)
      await sendPersonalDeliveryNotice(
        adapter,
        input.conversationKey,
        input.request,
        result.ok,
        noticeStanding(input)
      ).catch((error) => console.warn("[outbound] personal notice delivery failed", error))
    await Promise.resolve(
      this.dependencies.appendAudit({
        adapterId: input.adapterId,
        kind: input.auditKind,
        at: Date.now(),
        ...(input.conversationKey ? { conversationKey: input.conversationKey } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(result.ok ? {} : { reason: result.error?.code }),
        fields: {
          ...input.auditFields,
          source: input.source,
          governed: true,
          outcome: result.ok ? "succeeded" : "failed",
          ...(decision.authorizedBy
            ? {
                authority: decision.authorizedBy.authority,
                ...(decision.authorizedBy.receiptId
                  ? { receiptId: decision.authorizedBy.receiptId }
                  : {}),
              }
            : {}),
        },
      })
    ).catch(() => undefined)
    return result
  }

  private async deliver(
    inputs: readonly GovernedEnqueueInput[],
    options?: OutboundEnqueueOptions,
    { oneDraft = false, immediate = false }: { oneDraft?: boolean; immediate?: boolean } = {}
  ): Promise<EnqueueGovernedResult[]> {
    options?.signal?.throwIfAborted()
    if (inputs.length === 0) return []
    const scope = captureDatabaseScope()
    inputs = inputs.map((input) => ({
      ...structuredClone(input),
      personalContext: withPersonalSinkAttempt(input.personalContext),
    }))
    const planningInputs: GovernedEnqueueInput[] = []
    const prepared: GovernedEnqueueInput[] = []
    for (const original of inputs) {
      const personalContext = withPersonalSinkAttempt(original.personalContext)
      const adapter = await this.dependencies.getAdapter(original.adapterId)
      planningInputs.push({ ...original, personalContext })
      const decision = await this.dependencies.checkPersonal(
        personalContext,
        original.adapterId,
        original.conversationKey,
        original.request,
        { request: original.request, canNarrow: !original.request.editTargetMessageId, adapter }
      )
      if (decision.outcome === "allow") {
        prepared.push({ ...original, personalContext })
        continue
      }
      let narrowed =
        decision.outcome === "narrow"
          ? await narrowPersonalDelivery(
              adapter,
              original.conversationKey,
              original.request,
              decision.person
            ).catch(() => undefined)
          : undefined
      if (narrowed && decision.outcome === "narrow")
        narrowed = await attachPersonalDisclosure(
          personalContext,
          { adapterId: original.adapterId, conversationKey: original.conversationKey },
          original.request,
          narrowed,
          decision.persons
        )
      const notice = await personalDeliveryNotice(Boolean(narrowed))
      // A Host fixed notice carries no run content and does not inherit its taint.
      const noticeInput: GovernedEnqueueInput = {
        adapterId: original.adapterId,
        conversationKey: original.conversationKey,
        request: {
          conversationRef: original.request.conversationRef,
          deliveryTarget: original.request.deliveryTarget,
          segments: [{ type: "text", text: notice }],
          metadata: {
            idempotencyKey: `${original.request.metadata.idempotencyKey}:personal-notice`,
          },
        },
        ...noticeStanding(original),
        personalContext: explicitHostPersonalSinkContext("fixed-notice"),
      }
      if (!narrowed) {
        if (decision.outcome === "narrow")
          await this.dependencies.checkPersonal(
            personalContext,
            original.adapterId,
            original.conversationKey,
            original.request,
            { request: original.request, adapter }
          )
        // A refusal cannot transfer the original claim, approve a draft,
        // settle a card, or count as a response to the inbound message.
        await this.enqueueNotice(noticeInput, { signal: options?.signal })
        throw new ConnectorDeliveryDeniedError(original.source, "personal")
      }
      prepared.push({
        ...original,
        ...narrowed,
        personalContext,
        personalNarrowing: {
          person: decision.outcome === "narrow" ? decision.person : { kind: "local-person" },
          originalTarget: {
            adapterId: original.adapterId,
            conversationKey: original.conversationKey,
          },
        },
        personalDeliveryNotice: {
          conversationKey: original.conversationKey,
          request: noticeInput.request,
        },
      })
    }
    inputs = prepared
    const decisions = await Promise.all(
      planningInputs.map((input) =>
        this.dependencies.planDelivery({
          ...toPlanInput(input),
          ...(immediate ? { immediate: true } : {}),
        })
      )
    )
    options?.signal?.throwIfAborted()

    const refused = decisions.findIndex((decision) => decision.action === "deny")
    if (refused >= 0) {
      for (const [index, decision] of decisions.entries()) {
        if (decision.action !== "deny") continue
        if (!scope.isActive()) break
        await this.recordReceipt(decision.receipt)
        if (!scope.isActive()) break
        await this.auditWithheld(inputs[index], "outbound.denied", decision.receipt, {
          reason: decision.reason,
        })
      }
      const decision = decisions[refused] as Extract<DeliveryDecision, { action: "deny" }>
      throw new ConnectorDeliveryDeniedError(inputs[refused].source, decision.reason)
    }

    // Parts sent somewhere else (narrowed to a person) are not this answer's.
    const together =
      oneDraft &&
      decisions.some((decision) => decision.action === "draft") &&
      inputs.every((input) => input.conversationKey === inputs[0].conversationKey)
    const sends = inputs.flatMap((input, index) =>
      decisions[index].action === "send" && !together ? [index] : []
    )
    for (const index of sends) this.assertPiiDecision(inputs[index])

    const results: EnqueueGovernedResult[] = new Array(inputs.length)
    if (sends.length > 0) {
      const inherited = options?.executionContext ?? inputs[sends[0]].personalContext
      if (
        sends.some((index) => {
          const context = options?.executionContext ?? inputs[index].personalContext
          return (
            context?.executionRunId !== inherited?.executionRunId ||
            context?.sessionId !== inherited?.sessionId
          )
        })
      )
        throw new Error("A connector delivery batch must retain one Host execution context")
      let persistenceOptions: OutboundEnqueueOptions | undefined = options?.executionContext
        ? options
        : inherited?.executionRunId || inherited?.sessionId
          ? {
              ...options,
              executionContext: {
                sessionId: inherited.sessionId,
                executionRunId: inherited.executionRunId,
              },
            }
          : options
      const disclosureInputs = sends
        .map((index) => inputs[index].personalContext)
        .filter(hasPersonalDisclosureCapability)
      if (disclosureInputs.length) {
        if (sends.length !== 1) throw new Error("A disclosure enqueues exactly one delivery")
        persistenceOptions = {
          ...persistenceOptions,
          personalDisclosureContext: disclosureInputs[0],
        }
      }
      const persisted = await Promise.all(
        sends.map((index) => {
          const decision = decisions[index] as Extract<DeliveryDecision, { action: "send" }>
          return toPersisted(inputs[index], decision, this.dependencies.now())
        })
      )
      const rows =
        inputs.length === 1
          ? [
              await this.dependencies.persistOne(
                persisted[0],
                ...(persistenceOptions ? [persistenceOptions] : [])
              ),
            ]
          : await this.dependencies.persistMany(
              persisted,
              ...(persistenceOptions ? [persistenceOptions] : [])
            )
      sends.forEach((index, position) => {
        results[index] = { kind: "queued", job: rows[position] }
      })
      for (let index = 0; index < rows.length; index += AUDIT_WRITE_CONCURRENCY) {
        if (!scope.isActive()) break
        await Promise.all(
          rows.slice(index, index + AUDIT_WRITE_CONCURRENCY).map((row) => this.auditEnqueue(row))
        )
      }
    }

    for (const [index, decision] of decisions.entries()) {
      if (decision.action !== "draft") continue
      // Every part of a held answer is in its one draft already.
      if (results[index]) continue
      const input = together
        ? withSegments(
            inputs[index],
            inputs.flatMap((part) => part.request.segments)
          )
        : inputs[index]
      options?.signal?.throwIfAborted()
      const draftPersonal = await checkPersonalSink(
        input.personalContext,
        { kind: "host-local" },
        input.request,
        { kind: "connector-draft", conversationKey: input.conversationKey }
      )
      options?.signal?.throwIfAborted()
      // Nothing authorized this conversation, so it is not told about it either.
      if (draftPersonal.outcome !== "allow")
        throw new ConnectorDeliveryDeniedError(planningInputs[index].source, "personal")
      const draft = await this.dependencies.createDraft({
        personalExecutionRunId: input.personalContext?.executionRunId,
        conversationKey: input.conversationKey,
        sessionId: decision.draftSessionId,
        segments: input.request.segments,
        // Approving the draft sends exactly this request through the bot it
        // was meant for (`approveDraftLocally`).
        outboundPreview: {
          ...input.request,
          conversationRef: { ...input.request.conversationRef, adapterId: input.adapterId },
        },
        ...(input.draftPostApprovalAction
          ? { postApprovalAction: input.draftPostApprovalAction }
          : {}),
      })
      if (together) results.fill({ kind: "drafted", draft })
      else results[index] = { kind: "drafted", draft }
      if (scope.isActive())
        await this.auditWithheld(input, "outbound.drafted", decision.receipt, { draftId: draft.id })
    }

    for (const decision of decisions) {
      if (decision.action === "draft" && scope.isActive()) {
        await this.recordReceipt(decision.receipt)
      }
    }
    return results
  }

  private async recordReceipt(receipt: DeliveryReceipt): Promise<void> {
    // Draft/deny and immediate-send projections remain observers. Queued
    // receipts instead participate in persistence and may abort the enqueue.
    await Promise.resolve(this.dependencies.recordReceipt(receipt)).catch((error) => {
      console.warn("[outbound] delivery receipt write failed", error)
    })
  }

  private assertPiiDecision(input: GovernedEnqueueInput): void {
    if (!AUTOMATED_SOURCES.has(input.source)) return
    if (!this.dependencies.piiGate(input.request.segments)) {
      throw new ConnectorDeliveryPiiError(input.source)
    }
  }

  private async auditWithheld(
    input: WithheldSubject | GovernedEnqueueInput,
    kind: "outbound.drafted" | "outbound.denied",
    receipt: DeliveryReceipt,
    fields: Record<string, unknown>
  ): Promise<void> {
    const idempotencyKey =
      "request" in input ? input.request.metadata.idempotencyKey : input.idempotencyKey
    await Promise.resolve(
      this.dependencies.appendAudit({
        adapterId: input.adapterId,
        kind,
        at: Date.now(),
        ...(input.conversationKey ? { conversationKey: input.conversationKey } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        fields: { source: input.source, receiptId: receipt.request.requestId, ...fields },
      })
    ).catch(() => undefined)
  }

  private async auditEnqueue(row: OutboundJobRow): Promise<void> {
    await Promise.resolve(
      this.dependencies.appendAudit({
        adapterId: row.adapterId,
        projectId: row.projectId,
        kind: "outbound.enqueued",
        at: row.createdAt,
        conversationKey: row.conversationKey,
        idempotencyKey: row.idempotencyKey,
        fields: {
          jobId: row.id,
          source: row.source,
          orderSeq: row.orderSeq,
          review:
            row.source === "manual" || row.source === "draft-approved"
              ? "human_reviewed"
              : "automated_pii_passed",
          ...(row.authorizedBy
            ? {
                authority: row.authorizedBy.authority,
                ...(row.authorizedBy.receiptId ? { receiptId: row.authorizedBy.receiptId } : {}),
              }
            : {}),
        },
      })
    ).catch(() => undefined)
  }
}

function withSegments(
  input: GovernedEnqueueInput,
  segments: GovernedEnqueueInput["request"]["segments"]
): GovernedEnqueueInput {
  return { ...input, request: { ...input.request, segments } }
}

let singleton: ConnectorDeliveryGateway | null = null

export function getConnectorDeliveryGateway(): ConnectorDeliveryGateway {
  singleton ??= new ConnectorDeliveryGateway()
  return singleton
}

/**
 * Function seam for a delivery that is queued or refused, never drafted: a
 * person's own send, a reply or notice into its own conversation, a reroute.
 */
export function enqueueGoverned(
  input: InThreadEnqueueInput,
  options?: OutboundEnqueueOptions
): Promise<OutboundJobInfo> {
  return getConnectorDeliveryGateway().enqueue(input, options)
}

/** Function seam for an automated forward ({@link ConnectorDeliveryGateway.forward}). */
export function forwardGoverned(input: GovernedForwardInput): Promise<OutboundResult> {
  return getConnectorDeliveryGateway().forward(input)
}

/** {@link ConnectorDeliveryGateway.urgent} on the shared gateway. */
export function urgentGoverned(input: GovernedUrgentInput): Promise<OutboundResult> {
  return getConnectorDeliveryGateway().urgent(input)
}

/** Function seam for an automated delivery the policy may hold as a draft. */
export function enqueueAuthorized(
  input: GovernedEnqueueInput,
  options?: OutboundEnqueueOptions
): Promise<EnqueueGovernedResult> {
  return getConnectorDeliveryGateway().enqueueAuthorized(input, options)
}

/** Function seam for a withheld delivery's notice ({@link ConnectorDeliveryGateway.enqueueNotice}). */
export function enqueueNotice(
  input: GovernedEnqueueInput,
  options?: OutboundEnqueueOptions
): Promise<void> {
  return getConnectorDeliveryGateway().enqueueNotice(input, options)
}

/** Function seam for one answer in parts ({@link ConnectorDeliveryGateway.enqueueAnswer}). */
export function enqueueAnswer(
  parts: readonly GovernedEnqueueInput[],
  options?: OutboundEnqueueOptions
): Promise<EnqueueGovernedResult[]> {
  return getConnectorDeliveryGateway().enqueueAnswer(parts, options)
}

/** Batch variant used by fan-out paths to share one persistence transaction and wake. */
export function enqueueGovernedMany(
  inputs: readonly GovernedEnqueueInput[],
  options?: OutboundEnqueueOptions
): Promise<EnqueueGovernedResult[]> {
  return getConnectorDeliveryGateway().enqueueMany(inputs, options)
}

/** The job a delivery was queued as, or `undefined` when it was held as a draft. */
export function queuedJob(result: EnqueueGovernedResult): OutboundJobRow | undefined {
  return result.kind === "queued" ? result.job : undefined
}

export function __resetConnectorDeliveryGatewayForTesting(): void {
  singleton = null
}
