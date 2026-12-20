/**
 * QQ Official Bot adapter factory.
 *
 * Two inbound transports (QQ is deprecating the WebSocket gateway):
 *   - `gateway` (default): connects over the shared `connectors_ws_open`
 *     Tauri WS passthrough (no dedicated Rust transport — same approach as
 *     Discord).
 *   - `webhook`: DISPATCH envelopes arrive over the Rust-hosted HTTPS
 *     callback (`axum_app.rs::qq_official_webhook_handler` verifies the
 *     seeded-Ed25519 signature and answers the op-13 validation in-band).
 *
 * Both transports feed the shared dispatch pipeline: messages are parsed,
 * gated and emitted; verified button interactions use the callback bus.
 * Outbound always uses QQ REST with captured message/event reply authority.
 */

import { getConnectorConversationState } from "@/lib/db/connector-conversation-state"
import { readForResolution } from "@/lib/db/conversation-overrides"
import {
  deliverWithReceipt,
  ConnectorDeliveryNotStartedError,
  type ConnectorDeliveryQuota,
} from "@/lib/connectors/delivery-receipts"
import { createQQManagement } from "./management"
import {
  collectConnectorAssetReferences,
  verifyConnectorAssetReferences,
  renewConnectorAssetReferences,
} from "@/lib/connectors/assets"
import { createQQStreamManager, QQStreamReconciliationError, type QQStreamResponse } from "./stream"
import { QQKeyboardValidationError } from "./keyboard"
import { getBus } from "@/lib/connectors/bus"
import {
  parseQQInteraction,
  resolveQQInteraction,
  qqInteractionAckId,
  qqInteractionResultCode,
} from "./interactions"
import type { ConnectorCallbackDecision } from "@cognia/plugin-contract/types/connectors/interaction"
import type {
  AdapterContext,
  AdapterSendOptions,
  AdapterHealth,
  AdapterHealthState,
  PlatformAdapter,
  TransportMode,
} from "@cognia/plugin-contract/types/connectors/adapter"
import type {
  OutboundRequest,
  OutboundResult,
} from "@cognia/plugin-contract/types/connectors/outbound"
import type { ReactionRef } from "@cognia/plugin-contract/types/connectors/adapter"
import { builtInConnectorRuntimeCapabilities } from "@cognia/plugin-contract/types/connectors/runtime-capability"
import { conversationBoundRoute } from "@/lib/connectors/adapters/_shared/message-route"
import {
  connectorsHttpRequest,
  connectorsMediaUpload,
  connectorsWebhookInboundAck,
  connectorsWebhookInboundClaim,
  connectorsWebhookInboundList,
  type TauriHttpResponse,
} from "@/lib/connectors/tauri/commands"
import { gateInboundEvent } from "@/lib/connectors/at-gate"
import { recordDeliveredMessage } from "@/lib/connectors/delivered-messages"
import { buildConversationKey } from "@cognia/plugin-contract/types/connectors/event"
import { QQ_OFFICIAL_A2UI_CAPABILITY, QQ_OFFICIAL_CAPS } from "./capability"
import { readQQRoomMembers } from "./room-members"
import { QQ_API_BASE, clearQQTokenCacheByToken, getQQGatewayUrl, qqAuthHeaders } from "./auth"
import { parseQQDispatch, qqReferenceIndex, type QQDispatch, type QQScene } from "./parse"
import {
  createQQGatewaySessionStore,
  findQQReference,
  loadQQPassiveReplies,
  persistQQPassiveReply,
  recordQQReference,
  unpersistQQPassiveReply,
} from "./references"
import {
  QQ_MAX_PASSIVE_REPLIES,
  QQ_PASSIVE_WINDOW_MS,
  QQValidationError,
  type QQBinarySource,
  buildQQGroupToC2CReplyRef,
  decodeQQMessageId,
  encodeQQMessageId,
  hasQQPassiveReply,
  qqPassiveMsgSeq,
  qqPassiveReservationOf,
  qqQuoteTarget,
  qqPassiveReplyCount,
  registerQQPassiveReply,
  releaseQQPassiveReply,
  serializeDelete,
  serializeOutboundParts,
  serializeReaction,
  serializeTyping,
} from "./serialize"
import {
  prepareQQKeyboards,
  recordQQKeyboardReceipts,
  type PreparedQQKeyboards,
} from "./a2ui-mapper"
import { DEFAULT_QQ_INTENTS, startQQGateway } from "./gateway-client"
import { startWebhookTransport } from "./transport-webhook"
import { enrichQQInboundMedia } from "./inbound-media"

export interface QQOfficialAdapterOptions {
  id: string
  displayName: string
  /** Resolves a fresh app access token (without the `QQBot ` prefix). */
  accessToken: () => Promise<string>
  /**
   * Evict the cached app access token for this row's credentials (injected
   * by `adapter-registry.buildQQOfficialAdapter`). Called from
   * `refreshCredentials()` and when the gateway reports OP 9
   * INVALID_SESSION, so the next resolve re-mints instead of re-using a
   * token the platform already rejected.
   */
  clearTokenCache?: () => void | Promise<void>
  /** REST + gateway base; defaults to the production host. */
  apiBase?: string
  /**
   * Active inbound transport for this row. `"gateway"` (default) dials the
   * WebSocket gateway; `"webhook"` receives DISPATCH envelopes via the
   * Rust-hosted callback endpoint (requires the connectors server + a public
   * tunnel URL pasted into the QQ console).
   */
  transportMode?: TransportMode
  /** Opt in only after the app has the private-guild GUILD_MESSAGES permission. */
  receiveGuildMessages?: boolean
  /** Subscribe only after the app has QQ's MESSAGE_AUDIT grant. */
  receiveMessageAudit?: boolean
  /** Enable guild channel/DM Markdown only after QQ grants the app invitation. */
  guildMarkdownEnabled?: boolean
  /** Resolve the current confirmed identity; startup probes can finish after start(). */
  selfId?: () => Promise<string>
}

const QQ_CONFIG_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  required: ["appId", "clientSecret"],
  properties: {
    appId: { type: "string", title: "App ID" },
    clientSecret: { type: "string", title: "Client Secret" },
    transport: {
      type: "string",
      title: "Transport",
      description:
        "gateway = WebSocket (deprecated by QQ); webhook = HTTPS callback via the local connectors server",
      enum: ["gateway", "webhook"],
      default: "gateway",
    },
    receiveGuildMessages: {
      type: "boolean",
      description: "Receive all private-guild channel messages; requires GUILD_MESSAGES permission",
      default: false,
    },
    receiveMessageAudit: {
      type: "boolean",
      description: "Subscribe to channel MESSAGE_AUDIT results after platform approval",
      default: false,
    },
    guildMarkdownEnabled: {
      type: "boolean",
      description: "Enable channel and guild-DM native Markdown after QQ invitation approval",
      default: false,
    },
  },
  additionalProperties: false,
}

/**
 * Platform code for "msg limit exceed" — QQ's rejection when a passive
 * msg_id has expired (group/C2C 60 min, channel/direct/event_id 5 min) or
 * has hit its per-scene reply cap. Non-retryable: the msg_id will never
 * become valid again.
 */
const QQ_CODE_MSG_LIMIT_EXCEED = 22009
const QQ_PASSIVE_LIMIT_CODES = new Set([
  QQ_CODE_MSG_LIMIT_EXCEED,
  304027,
  304103,
  40034005,
  40034026,
  40034128,
])
const QQ_PENDING_AUDIT_CODES = new Set([304023, 304024])

/**
 * Friend-relationship denial codes:
 *   - 40184001 on GET /v2/users/{openid}/info
 *   - 40054004 on POST /v2/users/{openid}/messages
 */
const QQ_NO_FRIEND_RELATIONSHIP_CODES = new Set([40184001, 40054004])

const QQ_REUSABLE_IMAGE_PATTERN = /qqbot-media:\/\/image\/v1\/[A-Za-z0-9_=+-]+/g

function isQQPlatform5xxCode(code: number | undefined): boolean {
  return code !== undefined && (code === 50001 || (code >= 50000000 && code < 60000000))
}

async function verifyQQReusableAssets(adapterId: string, value: unknown): Promise<string[]> {
  const references = collectConnectorAssetReferences(value, QQ_REUSABLE_IMAGE_PATTERN)
  try {
    await verifyConnectorAssetReferences(adapterId, references)
    return references
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const unknownOrExpired = /unknown or expired/i.test(message)
    throw new ConnectorDeliveryNotStartedError(
      unknownOrExpired
        ? "QQ reusable image is unknown or expired for this adapter"
        : "QQ asset verification storage unavailable",
      !unknownOrExpired
    )
  }
}

/** Typed withdrawal outcomes for QQ group/C2C message DELETE (2026-11-27, QQ-11). */
export type QQRecallOutcome =
  | "already_withdrawn_by_other"
  | "already_withdrawn_by_self"
  | "recall_window_expired"
  | "permission_denied"
  | "invalid_request"
  | "transient_failure"

export class QQRecallError extends Error {
  constructor(
    message: string,
    readonly outcome: QQRecallOutcome,
    readonly retryable: boolean,
    readonly platformCode?: number
  ) {
    super(message)
    this.name = "QQRecallError"
  }
}

class QQApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly platformCode?: number,
    readonly reconciliationRequired = false,
    readonly pendingReceiptId?: string
  ) {
    super(message)
    this.name = "QQApiError"
  }
}

/**
 * Last inbound message per conversation — what `setTyping` needs to address
 * a C2C typing indicator (a passive `msg_type: 6` reply). `buildConversationKey`
 * drops the scene, so the key alone cannot tell c2c from group; the entry
 * carries the scene, the addressing id, the inbound msg_id and its receipt
 * time (for the passive-window check). Bounded per adapter instance.
 */
interface QQLastInbound {
  scene: QQScene
  sceneId: string
  msgId: string
  receivedAt: number
}

const LAST_INBOUND_CAP = 500

/**
 * A typing indicator consumes one passive-reply slot of the inbound msg_id.
 * Only fire while strictly fewer than this many slots are used, so the real
 * reply (slot 4) always still fits after the indicator (slot ≤3).
 * UNVERIFIED: QQ does not document whether `input_notify` counts against the
 * C2C reply cap; treating it as consuming is the conservative reading.
 */
const TYPING_MAX_USED_SLOTS = QQ_MAX_PASSIVE_REPLIES.c2c - 1

/** Prefer the current err_code while retaining legacy code compatibility. */
function parseQQBody(raw: string): {
  id?: string
  message?: string
  code?: number
  file_info?: string
  traceId?: string
  referenceIndex?: string
  remaining?: number
  auditId?: string
  data?: Record<string, unknown>
} {
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    const body = value as Record<string, unknown>
    return {
      data: body,
      auditId: (() => {
        const data =
          body.data && typeof body.data === "object"
            ? (body.data as Record<string, unknown>)
            : undefined
        const audit =
          data?.message_audit && typeof data.message_audit === "object"
            ? (data.message_audit as Record<string, unknown>)
            : undefined
        const id = qqReferenceIndex(audit?.audit_id)
        return id && id.length <= 512 ? id : undefined
      })(),
      id: typeof body.id === "string" ? body.id : undefined,
      file_info: typeof body.file_info === "string" ? body.file_info : undefined,
      message: typeof body.message === "string" ? body.message : undefined,
      code:
        typeof body.err_code === "number"
          ? body.err_code
          : typeof body.code === "number"
            ? body.code
            : undefined,
      remaining:
        Number.isSafeInteger(body.remain_msg_len) && Number(body.remain_msg_len) >= 0
          ? Number(body.remain_msg_len)
          : undefined,
      traceId: typeof body.trace_id === "string" ? body.trace_id : undefined,
      referenceIndex:
        body.ext_info && typeof body.ext_info === "object" && !Array.isArray(body.ext_info)
          ? qqReferenceIndex((body.ext_info as Record<string, unknown>).ref_idx)
          : undefined,
    }
  } catch {
    return {}
  }
}

export function createQQOfficialAdapter(opts: QQOfficialAdapterOptions): PlatformAdapter {
  const apiBase = opts.apiBase ?? QQ_API_BASE
  let abortController: AbortController | null = null
  let sendGeneration = 0
  let sendStopped = false
  let healthState: AdapterHealthState = "starting"
  let healthReason: string | undefined
  let lastActivityAt: number | undefined
  let gatewaySelfId = ""
  const lastInbound = new Map<string, QQLastInbound>()
  const interactionTasks = new Map<string, Promise<void>>()
  const acknowledgedInteractions = new Set<string>()
  const ackInFlight = new Set<string>()
  const settledInteractions = new Map<string, ConnectorCallbackDecision>()
  const interactionTimers = new Set<ReturnType<typeof setTimeout>>()

  function rememberSettledInteraction(
    interactionId: string,
    decision: ConnectorCallbackDecision
  ): void {
    settledInteractions.delete(interactionId)
    settledInteractions.set(interactionId, decision)
    if (settledInteractions.size > 500) {
      const oldest = settledInteractions.keys().next().value
      if (oldest !== undefined) settledInteractions.delete(oldest)
    }
  }

  function sendInteractionAck(
    interactionId: string,
    decision: ConnectorCallbackDecision,
    active: () => boolean
  ): void {
    if (!active() || acknowledgedInteractions.has(interactionId) || ackInFlight.has(interactionId))
      return
    ackInFlight.add(interactionId)
    void qqRequest("PUT", `/interactions/${encodeURIComponent(interactionId)}`, {
      code: qqInteractionResultCode(decision),
    })
      .then(() => {
        if (!active()) return
        ackInFlight.delete(interactionId)
        acknowledgedInteractions.add(interactionId)
        if (acknowledgedInteractions.size > 500)
          acknowledgedInteractions.delete(acknowledgedInteractions.values().next().value!)
      })
      .catch(() => {
        if (!active()) return
        ackInFlight.delete(interactionId)
        healthReason = "QQ interaction acknowledgement failed"
      })
  }

  function handleInteraction(
    ctx: AdapterContext,
    selfId: string,
    dispatch: QQDispatch,
    active: () => boolean
  ): Promise<void> {
    const interactionId = qqInteractionAckId(dispatch)
    if (!interactionId || interactionTasks.has(interactionId) || ackInFlight.has(interactionId))
      return Promise.resolve()
    // Redelivery after a settled decision: if ACK already succeeded, drop it;
    // if PUT /interactions/{id} previously failed, retry only the ACK without
    // re-executing business logic (QQ-A11).
    const priorDecision = settledInteractions.get(interactionId)
    if (priorDecision) {
      if (!acknowledgedInteractions.has(interactionId)) {
        sendInteractionAck(interactionId, priorDecision, active)
      }
      return Promise.resolve()
    }
    const task = (async () => {
      let responded = false
      let timedOut = false
      let callbackDecision: ConnectorCallbackDecision | undefined
      const respond = (decision: ConnectorCallbackDecision, fromTimeout = false) => {
        if (responded) return
        responded = true
        if (fromTimeout) timedOut = true
        else callbackDecision = decision
        if (timer) {
          clearTimeout(timer)
          interactionTimers.delete(timer)
        }
        sendInteractionAck(interactionId, decision, active)
      }
      const timer = setTimeout(() => respond({ status: "failed" }, true), 3_000)
      interactionTimers.add(timer)
      try {
        const system = parseQQDispatch(opts.id, selfId, dispatch)
        if (system?.interaction?.kind === "menu") {
          if (
            Date.now() - system.timestamp > 300000 ||
            !(await gateInboundEvent(opts.id, system)) ||
            !active()
          ) {
            if (!timedOut)
              rememberSettledInteraction(interactionId, { status: "denied", reason: "chat_policy" })
            respond({ status: "denied", reason: "chat_policy" })
            return
          }
          if (timedOut || responded || !active()) return
          await ctx.emit(system)
          if (!active()) return
          if (!timedOut)
            rememberSettledInteraction(interactionId, { status: "accepted", kind: "generic" })
          respond({ status: "accepted", kind: "generic" })
          return
        }
        const interaction = parseQQInteraction(dispatch)
        const callback = interaction
          ? await resolveQQInteraction(opts.id, selfId, interaction)
          : null
        if (timedOut || responded || !active()) return
        if (!callback) {
          rememberSettledInteraction(interactionId, { status: "expired" })
          respond({ status: "expired" })
          return
        }
        const allowed = await gateInboundEvent(opts.id, {
          platform: callback.platform,
          adapterId: opts.id,
          selfId,
          conversationRef: callback.deliveryTarget!.conversationRef,
          conversationKey: callback.conversationKey!,
          messageId: interactionId,
          sender: callback.user,
          channel: {
            id: callback.conversationKey!,
            kind: interaction!.scene === "group" ? "group" : "private",
            platformChannelId: interaction!.sceneId,
          },
          plainText: "",
          segments: [],
          mentions: { selfMentioned: true, users: [] },
          timestamp: callback.timestamp,
          raw: callback.raw,
          kind: "create",
          canReplyToMessage: false,
        })
        if (timedOut || responded || !active()) return
        if (!allowed) {
          rememberSettledInteraction(interactionId, { status: "denied", reason: "chat_policy" })
          respond({ status: "denied", reason: "chat_policy" })
          return
        }
        const outcome = await getBus().dispatchConnectorCallback(callback, {
          onDecision: (decision) => respond(decision),
        })
        if (outcome === "terminal" && !timedOut) {
          rememberSettledInteraction(interactionId, callbackDecision ?? { status: "failed" })
        }
        respond({ status: "failed" })
      } catch {
        respond({ status: "failed" })
      }
    })().finally(() => {
      if (interactionTasks.get(interactionId) === task) interactionTasks.delete(interactionId)
    })
    interactionTasks.set(interactionId, task)
    if (interactionTasks.size > 500) interactionTasks.delete(interactionTasks.keys().next().value!)
    return task
  }

  const streams = createQQStreamManager({
    adapterId: opts.id,
    request: async (path, payload, delivery, beforeStreamPost) => {
      const references = await verifyQQReusableAssets(opts.id, payload)
      const preflight = async () => {
        try {
          return delivery ? await prepareExplicitDelivery(delivery) : undefined
        } catch (error) {
          if (error instanceof QQValidationError) throw error
          throw new ConnectorDeliveryNotStartedError(
            "QQ stream admission storage unavailable",
            true
          )
        }
      }
      if (delivery && payload.index === 0) await paceProactive()
      const wire = (beforePost?: () => Promise<void> | void) =>
        qqRequest("POST", path, payload, undefined, async () => {
          await beforeStreamPost?.()
          await beforePost?.()
        })
      let result: QQStreamResponse
      if (delivery) {
        const { quotas } = (await preflight())!
        let response: QQStreamResponse | undefined
        let wireError: unknown
        const outcome = await deliverWithReceipt(
          opts.id,
          delivery,
          quotas,
          async (assertQuotaActive) => {
            try {
              response = await wire(async () => {
                await preflight()
                assertQuotaActive()
              })
              return response.body.id && response.status !== 202
                ? {
                    ok: true,
                    platformMessageId: encodeQQMessageId(
                      "c2c",
                      String(delivery.conversationRef.sceneId),
                      response.body.id
                    ),
                  }
                : {
                    ok: false,
                    error: {
                      code: "reconciliation_required",
                      message: "QQ stream acknowledgement is uncertain",
                      retryable: false,
                    },
                  }
            } catch (error) {
              if (error instanceof ConnectorDeliveryNotStartedError) throw error
              wireError = error
              const status = (error as { status?: number })?.status
              const code = error instanceof QQApiError ? error.platformCode : undefined
              const isHttp200BusinessReject =
                error instanceof QQApiError &&
                !error.reconciliationRequired &&
                status !== undefined &&
                status >= 200 &&
                status < 300 &&
                code !== undefined &&
                code !== 0 &&
                !(code >= 50000 && code < 60000) &&
                !(code >= 50000000 && code < 60000000)
              return {
                ok: false,
                error: {
                  code:
                    error instanceof QQValidationError
                      ? "validation"
                      : error instanceof QQApiError && error.reconciliationRequired
                        ? "reconciliation_required"
                        : isHttp200BusinessReject ||
                            (typeof status === "number" &&
                              status >= 400 &&
                              status < 500 &&
                              status !== 408)
                          ? "platform_4xx"
                          : "network",
                  message: "QQ stream frame failed",
                  retryable: false,
                },
              }
            }
          },
          {
            stream: {
              key: delivery.metadata.streamKey!,
              index: Number(payload.index),
              ...(typeof payload.stream_msg_id === "string"
                ? {
                    previousMessageId: encodeQQMessageId(
                      "c2c",
                      String(delivery.conversationRef.sceneId),
                      payload.stream_msg_id
                    ),
                  }
                : {}),
              retainUntil: Number(delivery.conversationRef.receivedAt) + 30 * 86400_000,
            },
          }
        )
        if (wireError) throw wireError
        if (!outcome.ok) {
          if (outcome.error?.code === "validation")
            throw new QQValidationError(outcome.error.message)
          if (outcome.error?.code === "temporary_unavailable")
            throw new ConnectorDeliveryNotStartedError(outcome.error.message, true)
          throw new QQStreamReconciliationError(
            response?.body.id ??
              (typeof payload.stream_msg_id === "string" ? payload.stream_msg_id : undefined)
          )
        }
        result = response!
      } else result = await wire()
      if (result.body.id)
        await renewConnectorAssetReferences(opts.id, references, Date.now() + 90 * 86400_000).catch(
          () => undefined
        )
      return result
    },
    confirmed: async (scope, response) => {
      if (!response.id) return
      await recordDeliveredMessage(
        opts.id,
        buildConversationKey("qq-official", opts.id, scope.sceneId),
        encodeQQMessageId("c2c", scope.sceneId, response.id)
      )
      if (response.referenceIndex)
        await recordQQReference(
          { adapterId: opts.id, scene: "c2c", sceneId: scope.sceneId },
          response.id,
          response.referenceIndex
        ).catch(() => undefined)
    },
  })

  const management = createQQManagement({
    adapterId: opts.id,
    active: () => healthState === "running",
    signal: () => abortController?.signal,
    request: async (method, path, body) => (await qqRequest(method, path, body)).body.data ?? {},
    uploadAsset: async (input) =>
      (
        await qqRequest("POST", "/v2/media-images/prepare", undefined, {
          fileType: 1,
          fileName: input.name,
          contentType: input.mimeType,
          reusableAsset: true,
          sourceUrl: input.source.url ?? `data:${input.mimeType};base64,${input.source.dataBase64}`,
        })
      ).body.data ?? {},
  })

  interface DurableWebhookContext {
    ingressId: string
    admitted: boolean
    onAdmitted: () => void
  }

  /** Shared per-dispatch pipeline: parse → at-gate → bus emit. */
  async function handleDispatch(
    ctx: AdapterContext,
    selfId: string,
    dispatch: QQDispatch,
    active: () => boolean,
    durable?: DurableWebhookContext
  ): Promise<"accepted" | "dropped"> {
    if (!active()) return "dropped"
    if (!selfId && opts.selfId) {
      try {
        selfId = await opts.selfId()
      } catch {
        // Missing identity must not lose history or invent a self mention.
      }
      if (!active()) return "dropped"
    }
    if (dispatch.t === "INTERACTION_CREATE" && qqInteractionAckId(dispatch)) {
      if (durable) {
        if (!durable.admitted) {
          if (!(await connectorsWebhookInboundClaim(opts.id, durable.ingressId))) return "dropped"
          durable.onAdmitted()
        }
        if (!active()) return "dropped"
        await handleInteraction(ctx, selfId, dispatch, active)
        return "accepted"
      }
      void handleInteraction(ctx, selfId, dispatch, active)
      return "accepted"
    }
    const event = parseQQDispatch(opts.id, selfId, dispatch)
    if (!event) {
      if (durable?.admitted) throw new Error("inbound_admitted_event_unparseable")
      return "accepted"
    }
    if (event.kind === "delete" || event.kind === "edit" || event.deliveryStatus) {
      if (durable) {
        if (!durable.admitted) {
          if (!(await connectorsWebhookInboundClaim(opts.id, durable.ingressId))) return "dropped"
          durable.onAdmitted()
        }
        if (!active()) return "dropped"
        await ctx.emit(event)
        return "accepted"
      }
      await ctx.emit(event)
      return "accepted"
    }
    const ref = event.conversationRef as {
      scene?: QQScene
      sceneId?: string
      msgId?: string
      receivedAt?: number
      qqMsgIndex?: string
      qqReplyIndex?: string
    }
    if (ref.scene && ref.sceneId && ref.msgId) {
      rememberInbound(event.conversationKey, {
        scene: ref.scene,
        sceneId: ref.sceneId,
        msgId: ref.msgId,
        receivedAt: ref.receivedAt ?? Date.now(),
      })
      if (ref.scene === "group" || ref.scene === "c2c") {
        const scope = { adapterId: opts.id, scene: ref.scene, sceneId: ref.sceneId }
        if (ref.qqMsgIndex) {
          try {
            await recordQQReference(scope, event.messageId, ref.qqMsgIndex)
          } catch {
            // Preserve the event; unavailable quote aliases fail closed at send time.
          }
        }
        if (ref.qqReplyIndex && event.replyTo) {
          const parent = await findQQReference(scope, { referenceIndex: ref.qqReplyIndex })
          if (parent) {
            event.replyTo.messageId = parent.messageId
            for (const segment of event.segments)
              if (segment.type === "reply") segment.messageId = parent.messageId
          }
        }
      }
    }
    if (!durable?.admitted && !(await gateInboundEvent(opts.id, event))) return "accepted"
    if (!active()) return "dropped"
    // Download what the parser could only reference, so a picture sent to the
    // bot reaches the model as an image rather than as the text
    // `[image: https://gchat.qpic.cn/…]`. After the gate: a message that is
    // going to be dropped costs no downloads.
    await enrichQQInboundMedia(event)
    if (!active()) return "dropped"
    if (durable) {
      if (!durable.admitted) {
        if (!(await connectorsWebhookInboundClaim(opts.id, durable.ingressId))) return "dropped"
        durable.onAdmitted()
      }
      if (!active()) return "dropped"
      lastActivityAt = Date.now()
      await ctx.emit(event)
      return "accepted"
    }
    lastActivityAt = Date.now()
    await ctx.emit(event)
    return "accepted"
  }

  const gatewayIntents =
    DEFAULT_QQ_INTENTS |
    (opts.receiveGuildMessages ? 1 << 9 : 0) |
    (opts.receiveMessageAudit ? 1 << 27 : 0)
  const gatewaySessionStore = createQQGatewaySessionStore(opts.id, gatewayIntents)

  async function start(ctx: AdapterContext): Promise<void> {
    if (abortController) return
    sendStopped = false
    sendGeneration += 1
    streams.start()
    abortController = new AbortController()
    const signal = abortController.signal
    const active = () =>
      !signal.aborted && abortController?.signal === signal && !ctx.signal?.aborted
    healthState = "starting"
    healthReason = undefined

    // Webhook mode: verified DISPATCH envelopes arrive from the Rust callback
    // endpoint (op 13 is answered in-band Rust-side and never seen here). Wait
    // until the event subscription is actually attached before transitioning
    // to `running` so callers cannot observe a premature running state (QQ-07).
    if (opts.transportMode === "webhook") {
      let resolveReady!: () => void
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve
      })
      const onSignalAbort = () => resolveReady()
      signal.addEventListener("abort", onSignalAbort, { once: true })
      ;(async () => {
        try {
          for await (const dispatch of startWebhookTransport({
            adapterId: opts.id,
            signal,
            onReady: () => {
              if (active()) healthState = "running"
              resolveReady()
            },
          })) {
            if (signal.aborted) break
            const ingressId = dispatch.__cogniaIngressId
            const initialAdmitted = Boolean(ingressId) && dispatch.__cogniaIngressAdmitted === true
            const cleanDispatch: QQDispatch = {
              op: dispatch.op,
              t: dispatch.t,
              d: dispatch.d,
              ...(dispatch.s !== undefined ? { s: dispatch.s } : {}),
              ...(dispatch.id !== undefined ? { id: dispatch.id } : {}),
            }
            if (!ingressId) {
              // Webhook mode has no READY event; use the confirmed identity
              // supplied by the registry when available.
              await handleDispatch(ctx, gatewaySelfId, cleanDispatch, active)
              continue
            }
            // Durable pre-ACK journal path (QQ-04): claim atomically with
            // credential rotation, require durable bus acceptance, and ACK the
            // exact native journal row only after persistence succeeds.
            let retryDelay = 250
            let accepted = false
            let admitted = initialAdmitted
            while (active()) {
              try {
                if (!accepted) {
                  const rows = await connectorsWebhookInboundList(opts.id)
                  const retained = Array.isArray(rows)
                    ? rows.find((row) => row.id === ingressId)
                    : undefined
                  if (!retained || !active()) break
                  admitted ||= retained.admitted === true
                  const disposition = await handleDispatch(
                    ctx,
                    gatewaySelfId,
                    cleanDispatch,
                    active,
                    {
                      ingressId,
                      admitted,
                      onAdmitted: () => {
                        admitted = true
                      },
                    }
                  )
                  if (disposition === "dropped" || !active()) break
                  accepted = true
                }
                if (!active()) break
                await connectorsWebhookInboundAck(opts.id, ingressId)
                if (!active()) break
                lastActivityAt = Date.now()
                healthState = "running"
                healthReason = undefined
                break
              } catch {
                if (!active()) break
                healthState = "degraded"
                healthReason = "inbound_acceptance_failed"
                await new Promise<void>((resolve) => {
                  const finish = () => {
                    clearTimeout(timer)
                    signal.removeEventListener("abort", finish)
                    resolve()
                  }
                  const timer = setTimeout(finish, retryDelay)
                  signal.addEventListener("abort", finish, { once: true })
                  if (signal.aborted) finish()
                })
                retryDelay = Math.min(retryDelay * 2, 30_000)
              }
            }
          }
        } catch (err) {
          if (active()) {
            healthState = "degraded"
            healthReason = `QQ webhook loop error: ${err instanceof Error ? err.message : String(err)}`
          }
        } finally {
          signal.removeEventListener("abort", onSignalAbort)
          resolveReady()
        }
      })()
      await ready
      return
    }

    let fatalGatewayClose = false
    const gateway = startQQGateway({
      accessToken: opts.accessToken,
      gatewayUrl: async () => getQQGatewayUrl(await opts.accessToken(), apiBase),
      signal,
      sessionStore: gatewaySessionStore,
      deferSequenceAck: true,
      onHealth: (health) => {
        if (!active()) return
        if (health.state === "down") fatalGatewayClose = true
        healthState = health.state
        healthReason = health.reason
      },
      intents: gatewayIntents,
      // OP 9 INVALID_SESSION / auth close: the platform rejected our IDENTIFY/RESUME —
      // evict the cached token so the reconnect re-mints instead of looping
      // on the same rejected credential.
      onAuthInvalid: () => opts.clearTokenCache?.(),
    })
    ;(async () => {
      try {
        for await (const dispatch of gateway.dispatches) {
          if (signal.aborted) break
          gatewaySelfId = gateway.selfId
          await handleDispatch(ctx, gatewaySelfId, dispatch, active)
          if (active() && typeof dispatch.s === "number") gateway.ackSequence?.(dispatch.s)
        }
        if (active() && !fatalGatewayClose) {
          healthState = "down"
          healthReason = "QQ gateway dispatch stream ended unexpectedly"
        }
      } catch (err) {
        if (active()) {
          healthState = "degraded"
          healthReason = `QQ gateway loop error: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    })()
  }

  async function stop(): Promise<void> {
    sendStopped = true
    sendGeneration += 1
    streams.stop()
    interactionTimers.forEach(clearTimeout)
    interactionTimers.clear()
    interactionTasks.clear()
    acknowledgedInteractions.clear()
    ackInFlight.clear()
    settledInteractions.clear()
    abortController?.abort()
    abortController = null
    healthState = "down"
    healthReason = undefined
  }

  function health(): AdapterHealth {
    return { state: healthState, reason: healthReason, lastActivityAt }
  }

  function rememberInbound(conversationKey: string, ref: QQLastInbound): void {
    lastInbound.delete(conversationKey)
    lastInbound.set(conversationKey, ref)
    while (lastInbound.size > LAST_INBOUND_CAP) {
      const oldest = lastInbound.keys().next().value
      if (oldest === undefined) break
      lastInbound.delete(oldest)
    }
  }

  /**
   * One authenticated REST round-trip. Retries exactly once on 401/403 with
   * a re-minted token (the cached app token, ~2h TTL, may be stale after a
   * console-side secret rotation — without the retry every call stays
   * bricked for hours). Also recognizes current business errors carried
   * by HTTP-success responses and legacy `code` envelopes.
   */
  async function qqRequest(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    binary?: QQBinarySource & { fileType: number; reusableAsset?: boolean; contentType?: string },
    beforePost?: () => Promise<void> | void
  ): Promise<{
    status: number
    body: ReturnType<typeof parseQQBody>
  }> {
    const resolveToken = async (): Promise<string> => {
      try {
        return await opts.accessToken()
      } catch (error) {
        if (error instanceof QQValidationError || error instanceof ConnectorDeliveryNotStartedError)
          throw error
        // Token lookup runs before any message POST reaches QQ, so a transient
        // failure must stay safely retryable instead of turning uncertain (QQ-A02).
        throw new ConnectorDeliveryNotStartedError(
          `QQ access token unavailable: ${error instanceof Error ? error.message : String(error)}`,
          true
        )
      }
    }
    const doCall = async (token: string): Promise<TauriHttpResponse> => {
      await beforePost?.()
      if (binary) {
        let raw: string
        try {
          raw = await connectorsMediaUpload({
            uploadUrl: `${apiBase}${path}`,
            headers: qqAuthHeaders(token),
            sourceUrl: binary.sourceUrl,
            qq: {
              fileType: binary.fileType,
              fileName: binary.fileName,
              ...(binary.reusableAsset ? { reusableAsset: true } : {}),
            },
            ...(binary.contentType ? { contentType: binary.contentType } : {}),
            responseMode: "http",
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (message.startsWith("QQ upload validation:")) throw new QQValidationError(message)
          throw error
        }
        let response: unknown
        try {
          response = JSON.parse(raw)
        } catch {
          throw new QQApiError("QQ native upload returned an invalid response", 502)
        }
        if (
          !response ||
          typeof response !== "object" ||
          !("status" in response) ||
          !Number.isInteger(response.status) ||
          !("body" in response) ||
          typeof response.body !== "string" ||
          !("headers" in response) ||
          !response.headers ||
          typeof response.headers !== "object" ||
          Array.isArray(response.headers) ||
          Object.values(response.headers).some((value) => typeof value !== "string")
        )
          throw new QQApiError("QQ native upload returned an invalid response", 502)
        return response as TauriHttpResponse
      }
      return connectorsHttpRequest({
        url: `${apiBase}${path}`,
        method,
        ...(path.endsWith("/stream_messages") ? { timeoutMs: 10_000 } : {}),
        headers: qqAuthHeaders(token),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    }
    let token = await resolveToken()
    let resp = await doCall(token)
    let parsed = parseQQBody(resp.body)
    const ambiguousBusiness =
      (parsed.code !== undefined && QQ_PENDING_AUDIT_CODES.has(parsed.code)) ||
      parsed.code === 40054005 ||
      resp.status === 202
    if (
      !ambiguousBusiness &&
      (resp.status === 401 || resp.status === 403 || parsed.code === 11243)
    ) {
      clearQQTokenCacheByToken(token)
      await opts.clearTokenCache?.()
      token = await resolveToken()
      resp = await doCall(token)
      parsed = parseQQBody(resp.body)
    }
    const pending =
      resp.status === 202 || (parsed.code !== undefined && QQ_PENDING_AUDIT_CODES.has(parsed.code))
    const traceId =
      Object.entries(resp.headers).find(([key]) => key.toLowerCase() === "x-tps-trace-id")?.[1] ??
      parsed.traceId
    parsed.traceId = traceId
    if (
      resp.status < 200 ||
      resp.status >= 300 ||
      pending ||
      (parsed.code !== undefined && parsed.code !== 0)
    ) {
      const detail = `${parsed.message ?? (binary ? "Native upload rejected" : resp.body.slice(0, 200))}${
        parsed.code !== undefined ? ` (code ${parsed.code})` : ""
      }${traceId ? ` [trace ${traceId}]` : ""}`
      throw new QQApiError(
        `QQ ${method} ${path} failed: ${detail}`,
        resp.status,
        parsed.code,
        pending || parsed.code === 40054005,
        pending ? parsed.auditId : undefined
      )
    }
    return { status: resp.status, body: parsed }
  }

  let nextProactiveAt = 0
  let proactiveTail: Promise<void> = Promise.resolve()
  async function paceProactive() {
    const signal = abortController?.signal
    if (!signal || signal.aborted) {
      throw new ConnectorDeliveryNotStartedError("QQ adapter stopped", true)
    }
    const work = proactiveTail
      .catch(() => undefined)
      .then(async () => {
        const delay = nextProactiveAt - Date.now()
        if (delay > 0) {
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer)
              signal.removeEventListener("abort", finish)
              resolve()
            }
            const timer = setTimeout(finish, delay)
            signal.addEventListener("abort", finish, { once: true })
            if (signal.aborted) finish()
          })
        }
        if (signal.aborted || signal !== abortController?.signal) {
          throw new ConnectorDeliveryNotStartedError("QQ adapter stopped", true)
        }
        nextProactiveAt = Date.now() + 2100
      })
    proactiveTail = work
    return work
  }

  async function send(req: OutboundRequest, options?: AdapterSendOptions): Promise<OutboundResult> {
    const gen = sendGeneration
    const assertSendActive = () => {
      if (sendStopped || sendGeneration !== gen)
        throw new ConnectorDeliveryNotStartedError("QQ adapter stopped", true)
    }
    try {
      await verifyQQReusableAssets(opts.id, req.segments)
    } catch (error) {
      if (error instanceof ConnectorDeliveryNotStartedError) {
        return {
          ok: false,
          error: {
            code: error.retryable ? "temporary_unavailable" : "validation",
            message: error.message,
            retryable: error.retryable,
          },
        }
      }
      throw error
    }
    const explicitPush = req.sendOptions?.mode && req.sendOptions.mode !== "reply"
    const mentionsAll = req.segments.some(
      (segment) => segment.type === "mention" && segment.audience === "all"
    )
    if (
      req.sendOptions?.mode === "reengagement" &&
      req.conversationRef.scene === "c2c" &&
      (req.metadata.streamKey ||
        (!req.replyTo &&
          req.sendOptions.imagePolicy !== "require-complete" &&
          req.segments.length > 0 &&
          req.segments.every((segment) => segment.type === "text" || segment.type === "markdown")))
    )
      return streams.finish(
        {
          ...req,
          metadata: {
            ...req.metadata,
            streamKey: req.metadata.streamKey ?? `send:${req.metadata.idempotencyKey}`,
          },
        },
        (request) => sendExplicit(request, options, assertSendActive)
      )
    if (explicitPush || mentionsAll) return sendExplicit(req, options, assertSendActive)
    if (req.metadata.streamKey && req.conversationRef.scene === "c2c")
      return streams.finish(req, (request) =>
        sendNormal(request, undefined, options, assertSendActive)
      )
    return sendNormal(req, undefined, options, assertSendActive)
  }

  /**
   * `allow_proactive_msg` from GET /v2/users/{user_openid}/info (2026-11-16).
   * `undefined` when the platform gives no boolean answer, so the recorded
   * C2C_MSG_RECEIVE / C2C_MSG_REJECT opt-in stays the deciding evidence.
   */
  async function qqUserProactiveConsent(
    userOpenid: string,
    beforePost?: () => Promise<void> | void
  ): Promise<boolean | undefined> {
    try {
      const value = (
        await qqRequest(
          "GET",
          `/v2/users/${encodeURIComponent(userOpenid)}/info`,
          undefined,
          undefined,
          beforePost
        )
      ).body.data?.allow_proactive_msg
      return typeof value === "boolean" ? value : undefined
    } catch (error) {
      if (error instanceof ConnectorDeliveryNotStartedError) throw error
      if (
        error instanceof QQApiError &&
        error.platformCode !== undefined &&
        QQ_NO_FRIEND_RELATIONSHIP_CODES.has(error.platformCode)
      )
        throw new QQValidationError("QQ user has no friend relationship with this bot")
      return undefined
    }
  }

  async function prepareExplicitDelivery(req: OutboundRequest) {
    const explicitPush = req.sendOptions?.mode && req.sendOptions.mode !== "reply"
    const mentionsAll = req.segments.some(
      (segment) => segment.type === "mention" && segment.audience === "all"
    )
    const ref = req.conversationRef
    if ((ref.scene !== "c2c" && ref.scene !== "group") || typeof ref.sceneId !== "string")
      throw new QQValidationError("QQ explicit delivery requires a captured group/C2C destination")
    const prepared = await prepareQQKeyboards(req).catch((error: unknown) => {
      if (error instanceof QQKeyboardValidationError) throw new QQValidationError(error.message)
      throw error
    })
    let elevatedGroupQuota = false
    if (!explicitPush && ref.scene === "group") {
      const refForQuota = ref as { msgId?: string; eventId?: string }
      if (refForQuota.eventId || refForQuota.msgId) {
        await loadQQPassiveReplies(
          opts.id,
          refForQuota.eventId ? `event:${refForQuota.eventId}` : refForQuota.msgId!
        )
      }
      const groupOverride = await readForResolution(
        buildConversationKey("qq-official", opts.id, ref.sceneId)
      ).catch(() => undefined)
      elevatedGroupQuota = groupOverride?.qqDeveloperAdminGroup === true
    }
    const preview = serializeOutboundParts(prepared.request, false, {
      ...opts,
      adapterId: opts.id,
      ...(elevatedGroupQuota ? { elevatedGroupQuota: true } : {}),
    })
    const cost = preview.length
    const now = Date.now(),
      minute = Math.floor(now / 60_000) * 60_000
    const day = Math.floor((now + 8 * 3600_000) / 86400_000) * 86400_000 - 8 * 3600_000
    const target = `${ref.scene}:${ref.sceneId}`
    const quotas: ConnectorDeliveryQuota[] = []
    if (ref.scene === "group") {
      const state =
        (await qqRequest("GET", `/v2/groups/${encodeURIComponent(ref.sceneId)}/bot_state`)).body
          .data ?? {}
      if (explicitPush && state.allow_proactive_msg !== true)
        throw new QQValidationError("QQ group has not enabled proactive messages")
      if (mentionsAll && !["admin", "owner"].includes(String(state.member_role)))
        throw new QQValidationError("QQ broadcast mention requires group administrator role")
    } else if (mentionsAll) throw new QQValidationError("QQ broadcast mention requires a group")
    if (explicitPush && ref.scene === "c2c") {
      const permission = (
        await getConnectorConversationState(
          buildConversationKey("qq-official", opts.id, ref.sceneId)
        )
      )?.deliveryPermissions
      if (permission?.proactive === false)
        throw new QQValidationError("QQ C2C proactive delivery requires a recorded user opt-in")
      if (req.sendOptions?.mode === "proactive") {
        // The user's live switch outranks a recorded event (which may have been
        // missed or predate this adapter), exactly as group bot_state does.
        const live = await qqUserProactiveConsent(ref.sceneId)
        if (live === false)
          throw new QQValidationError("QQ C2C user has not enabled proactive messages")
        if (live !== true && permission?.proactive !== true)
          throw new QQValidationError("QQ C2C proactive delivery requires a recorded user opt-in")
      }
    }
    if (explicitPush) {
      quotas.push(
        { key: "proactive:bot", start: minute, end: minute + 60_000, maximum: 30, cost },
        {
          key: `proactive:${target}:minute`,
          start: minute,
          end: minute + 60_000,
          maximum: 20,
          cost,
        },
        {
          key: `proactive:${target}:day`,
          start: day,
          end: day + 86400_000,
          maximum: 1000,
          cost,
        }
      )
      if (req.sendOptions?.mode === "reengagement") {
        if (
          ref.scene !== "c2c" ||
          !ref.msgId ||
          typeof ref.receivedAt !== "number" ||
          ref.receivedAt > now
        )
          throw new QQValidationError("QQ reengagement requires a captured user message")
        const age = (now - ref.receivedAt) / 86400_000
        const range =
          age < 1 ? [0, 1] : age < 3 ? [1, 3] : age < 7 ? [3, 7] : age < 30 ? [7, 30] : undefined
        if (!range) throw new QQValidationError("QQ reengagement window expired")
        quotas.push({
          key: `reengagement:${target}`,
          start: ref.receivedAt + range[0] * 86400_000,
          end: ref.receivedAt + range[1] * 86400_000,
          maximum: 1,
          cost,
        })
      }
    }
    if (mentionsAll)
      quotas.push({
        key: `mention-all:${target}`,
        start: day,
        end: day + 86400_000,
        maximum: 1,
        cost: preview.filter((call) => JSON.stringify(call.payload).includes("<qqbot-at-everyone"))
          .length,
      })
    return { prepared, quotas }
  }

  async function sendExplicit(
    req: OutboundRequest,
    options?: AdapterSendOptions,
    beforeExplicitPost?: () => Promise<void> | void
  ): Promise<OutboundResult> {
    try {
      const { prepared, quotas } = await prepareExplicitDelivery(req)
      return deliverWithReceipt(opts.id, req, quotas, (assertQuotaActive) =>
        sendNormal(prepared.request, prepared, options, async () => {
          await beforeExplicitPost?.()
          await prepareExplicitDelivery(req)
          assertQuotaActive()
        })
      )
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error instanceof QQValidationError ? "validation" : "temporary_unavailable",
          message:
            error instanceof QQValidationError
              ? error.message
              : "QQ explicit delivery preflight failed",
          retryable: !(error instanceof QQValidationError),
        },
      }
    }
  }

  async function sendNormal(
    req: OutboundRequest,
    prepared?: PreparedQQKeyboards,
    options?: AdapterSendOptions,
    beforePost?: () => Promise<void> | void
  ): Promise<OutboundResult> {
    try {
      await verifyQQReusableAssets(opts.id, req.segments)
    } catch (error) {
      if (error instanceof ConnectorDeliveryNotStartedError) {
        return {
          ok: false,
          error: {
            code: error.retryable ? "temporary_unavailable" : "validation",
            message: error.retryable
              ? error.message
              : "QQ reusable image is unknown or expired for this adapter; query its inventory first",
            retryable: error.retryable,
          },
        }
      }
      throw error
    }
    const refForHydration = req.conversationRef as {
      scene?: QQScene
      sceneId?: string
      msgId?: string
      eventId?: string
      originScene?: QQScene
      originGroupOpenId?: string
    }
    const quotaGroupId =
      refForHydration.scene === "group"
        ? refForHydration.sceneId
        : refForHydration.scene === "c2c" && refForHydration.originScene === "group"
          ? refForHydration.originGroupOpenId
          : undefined
    const groupOverride = quotaGroupId
      ? await readForResolution(buildConversationKey("qq-official", opts.id, quotaGroupId)).catch(
          () => undefined
        )
      : undefined
    const sendOpts = {
      adapterId: opts.id,
      guildMarkdownEnabled: opts.guildMarkdownEnabled,
      ...(groupOverride?.qqDeveloperAdminGroup === true ? { elevatedGroupQuota: true } : {}),
    }
    if (
      (refForHydration.scene === "group" || refForHydration.scene === "c2c") &&
      (refForHydration.eventId || refForHydration.msgId)
    ) {
      await loadQQPassiveReplies(
        opts.id,
        refForHydration.eventId ? `event:${refForHydration.eventId}` : refForHydration.msgId!
      )
    }
    let calls: ReturnType<typeof serializeOutboundParts>
    let keyboards: PreparedQQKeyboards
    try {
      try {
        keyboards = prepared ?? (await prepareQQKeyboards(req))
        req = keyboards.request
      } catch (error) {
        if (error instanceof QQKeyboardValidationError) throw new QQValidationError(error.message)
        return {
          ok: false,
          error: {
            code: "temporary_unavailable",
            message: "QQ keyboard binding storage is temporarily unavailable",
            retryable: true,
          },
        }
      }
      const ref = req.conversationRef as {
        scene?: QQScene
        sceneId?: string
        msgId?: string
        qqMsgIndex?: string
      }
      if ((ref.scene === "group" || ref.scene === "c2c") && ref.sceneId) {
        const target = qqQuoteTarget(req)
        let index: string | undefined
        if (target) {
          const scope = { adapterId: opts.id, scene: ref.scene, sceneId: ref.sceneId }
          if (target.startsWith("qq-ref:")) {
            let alias: string | undefined
            try {
              alias = qqReferenceIndex(decodeURIComponent(target.slice(7)))
            } catch {
              /* Invalid alias fails validation below. */
            }
            // Unknown quoted parents are display context only; do not invent placement.
            if (alias)
              index = (await findQQReference(scope, { referenceIndex: alias }))?.referenceIndex
          } else {
            const decoded = decodeQQMessageId(target)
            if (decoded && (decoded.scene !== ref.scene || decoded.sceneId !== ref.sceneId))
              throw new QQValidationError("QQ quote target belongs to a different conversation")
            const messageId = decoded?.id ?? target
            index = messageId === ref.msgId ? qqReferenceIndex(ref.qqMsgIndex) : undefined
            index ??= (await findQQReference(scope, { messageId }))?.referenceIndex
          }
          if (!index && req.replyTo)
            throw new QQValidationError(
              "QQ native reply requires a known quote index in this conversation"
            )
        }
        // Only the scoped lookup/current captured event may authorize this quote.
        req = { ...req, conversationRef: { ...req.conversationRef, qqQuoteIndex: index } }
      }
      calls = serializeOutboundParts(req, false, sendOpts)
    } catch (err) {
      if (!(err instanceof QQValidationError)) throw err
      return { ok: false, error: { code: "validation", message: err.message, retryable: false } }
    }
    const ref = req.conversationRef as {
      scene?: QQScene
      sceneId?: string
      originScene?: QQScene
    }
    if (ref.scene === "c2c" && ref.originScene === "group" && ref.sceneId) {
      // Group-to-C2C passive reply (QQ-03) requires an existing bot-friend relationship.
      try {
        await qqUserProactiveConsent(ref.sceneId, beforePost)
      } catch (err) {
        if (err instanceof QQValidationError) {
          return {
            ok: false,
            error: { code: "validation", message: err.message, retryable: false },
          }
        }
        if (err instanceof ConnectorDeliveryNotStartedError) {
          return {
            ok: false,
            error: {
              code: err.retryable ? "temporary_unavailable" : "validation",
              message: err.message,
              retryable: err.retryable,
            },
          }
        }
        throw err
      }
    }
    let delivered = 0
    let platformMessageId: string | undefined
    let stage: "upload" | "message" = "upload"
    try {
      // Upload all resources before sending any part; uploads never consume
      // a passive reply slot or proactively deliver a message.
      const uploaded = new Map<number, string>()
      for (const [index, call] of calls.entries()) {
        if (!call.upload) continue
        const { body } = await qqRequest(
          "POST",
          call.upload.path,
          call.upload.payload,
          call.upload.binary
            ? { ...call.upload.binary, fileType: call.upload.payload.file_type }
            : undefined,
          beforePost
        )
        if (typeof body.file_info !== "string" || !body.file_info)
          throw new QQApiError("QQ media upload returned no file_info", 502)
        uploaded.set(index, body.file_info)
      }
      // Recheck atomic capacity/expiry after uploads, then reserve each part
      // only as it is actually posted so a rejected first part never consumes
      // slots for unattempted subsequent parts (QQ-A03).
      calls = serializeOutboundParts(req, false, sendOpts)
      stage = "message"
      for (const [index, call] of calls.entries()) {
        const fileInfo = uploaded.get(index)
        const payload = fileInfo
          ? { ...call.payload, media: { file_info: fileInfo } }
          : call.payload
        if (req.sendOptions?.mode && req.sendOptions.mode !== "reply") await paceProactive()
        const reservation = qqPassiveReservationOf(call)
        let reservedThisPart = false
        if (reservation) {
          const already = hasQQPassiveReply(
            reservation.msgId,
            reservation.key,
            reservation.adapterId
          )
          if (!already) {
            if (
              qqPassiveReplyCount(reservation.msgId, reservation.adapterId) >=
              reservation.maxReplies
            ) {
              throw new QQValidationError(
                `QQ passive reply exceeds the ${reservation.maxReplies}-reply limit; proactive push is unavailable`
              )
            }
            registerQQPassiveReply(reservation.msgId, reservation.key, {
              adapterId: reservation.adapterId,
              expiresAt: reservation.expiresAt,
            })
            reservedThisPart = true
            await persistQQPassiveReply(
              reservation.adapterId,
              reservation.msgId,
              reservation.key,
              reservation.expiresAt
            )
          }
        }
        let body: ReturnType<typeof parseQQBody>
        let status: number
        try {
          ;({ body, status } = await qqRequest("POST", call.path, payload, undefined, beforePost))
        } catch (error) {
          if (
            reservedThisPart &&
            reservation &&
            error instanceof ConnectorDeliveryNotStartedError
          ) {
            releaseQQPassiveReply(reservation.msgId, reservation.key, reservation.adapterId)
            await unpersistQQPassiveReply(reservation.adapterId, reservation.msgId, reservation.key)
          }
          throw error
        }
        if (!body.id || status === 202) {
          throw new QQApiError(
            `QQ send delivery is unconfirmed (status ${status}); reconcile before resending${body.traceId ? ` [trace ${body.traceId}]` : ""}`,
            status,
            body.code,
            true
          )
        }
        delivered += 1
        await renewConnectorAssetReferences(
          opts.id,
          collectConnectorAssetReferences(payload, /qqbot-media:\/\/image\/v1\/[A-Za-z0-9_=+-]+/g),
          Date.now() + 90 * 86400_000
        ).catch(() => undefined)
        platformMessageId =
          body.id && ref.scene && ref.sceneId
            ? encodeQQMessageId(ref.scene, ref.sceneId, body.id)
            : body.id
        await recordQQKeyboardReceipts(keyboards.bindings, call.payload.keyboard, body.id)
        if (ref.scene && ref.sceneId) {
          // Record each confirmed part, including parts before a later failure.
          await recordDeliveredMessage(
            opts.id,
            buildConversationKey("qq-official", opts.id, ref.sceneId),
            platformMessageId!
          )
          if ((ref.scene === "group" || ref.scene === "c2c") && body.referenceIndex) {
            try {
              await recordQQReference(
                { adapterId: opts.id, scene: ref.scene, sceneId: ref.sceneId },
                body.id,
                body.referenceIndex
              )
            } catch {
              // Delivery already happened. Missing alias must not trigger a resend.
            }
          }
        }
        lastActivityAt = Date.now()
      }
      if (healthState === "running") healthReason = undefined
      const downgrades = calls.flatMap((call) => call.downgrades ?? [])
      return { ok: true, platformMessageId, ...(downgrades.length ? { downgrades } : {}) }
    } catch (err) {
      if (delivered > 0)
        return {
          ok: false,
          platformMessageId,
          error: {
            code: "reconciliation_required",
            retryable: false,
            message: `QQ delivered ${delivered}/${calls.length} parts before failure; retrying the whole message could duplicate delivery. ${err instanceof Error ? err.message : String(err)}`,
          },
        }
      if (err instanceof QQValidationError)
        return { ok: false, error: { code: "validation", message: err.message, retryable: false } }
      if (err instanceof ConnectorDeliveryNotStartedError)
        return {
          ok: false,
          error: {
            code: err.retryable ? "temporary_unavailable" : "validation",
            message: err.message,
            retryable: err.retryable,
          },
        }
      // Pre-send media upload failures never post a chat message (srv_send_msg=false);
      // transient errors stay retryable instead of becoming terminal delivery_unknown (QQ-A02).
      if (stage === "upload") {
        if (err instanceof QQApiError) {
          const code =
            err.status === 429 || err.platformCode === 40034100 || err.platformCode === 50002
              ? "rate_limited"
              : err.status === 401 || err.status === 403 || err.platformCode === 11243
                ? "auth_failed"
                : err.status >= 500 || err.status === 408 || isQQPlatform5xxCode(err.platformCode)
                  ? "temporary_unavailable"
                  : "platform_4xx"
          if (code === "auth_failed") healthReason = "auth_failed"
          return {
            ok: false,
            error: {
              code,
              message: err.message,
              retryable: code === "rate_limited" || code === "temporary_unavailable",
            },
          }
        }
        return {
          ok: false,
          error: {
            code: "temporary_unavailable",
            message: err instanceof Error ? err.message : String(err),
            retryable: true,
          },
        }
      }
      if (err instanceof QQApiError) {
        if (err.pendingReceiptId && calls.length === 1 && ref.scene === "channel") {
          const pendingReceipt = { id: err.pendingReceiptId }
          // Retain the known correlation even if the host's first write fails;
          // the runner retries local registration without another provider POST.
          try {
            await options?.onPendingReceipt?.(pendingReceipt)
          } catch {
            /* caller persists result.pendingReceipt */
          }
          return {
            ok: false,
            pendingReceipt,
            error: {
              code: "delivery_pending",
              message: "QQ accepted the channel message for audit",
              retryable: false,
            },
          }
        }
        if (err.reconciliationRequired || err.platformCode === 40054005)
          return {
            ok: false,
            error: { code: "reconciliation_required", message: err.message, retryable: false },
          }
        if (
          err.platformCode !== undefined &&
          QQ_PASSIVE_LIMIT_CODES.has(err.platformCode) &&
          calls.some((call) => "msg_id" in call.payload || "event_id" in call.payload)
        ) {
          // Distinct, non-retryable: the passive reply window elapsed (group/C2C
          // 60 min, channel/direct/event_id 5 min) or the scene reply cap was hit.
          return {
            ok: false,
            error: {
              code: "platform_4xx",
              message: `QQ passive reply rejected: the reply window for msg_id/event_id has closed (group/C2C 60 min, channel/direct/event_id 5 min, group max 5 or 50 for developer-admin groups / C2C max 4 replies). ${err.message}`,
              retryable: false,
            },
          }
        }
        if (
          err.platformCode !== undefined &&
          QQ_NO_FRIEND_RELATIONSHIP_CODES.has(err.platformCode)
        ) {
          return {
            ok: false,
            error: {
              code: "platform_4xx",
              message: `QQ private reply rejected: user has no friend relationship with this bot. ${err.message}`,
              retryable: false,
            },
          }
        }
        const code =
          err.status === 429 || err.platformCode === 40034100 || err.platformCode === 50002
            ? "rate_limited"
            : err.status === 401 || err.status === 403 || err.platformCode === 11243
              ? "auth_failed"
              : err.status >= 500 || isQQPlatform5xxCode(err.platformCode)
                ? "platform_5xx"
                : "platform_4xx"
        if (code === "auth_failed") healthReason = "auth_failed"
        return {
          ok: false,
          error: {
            code,
            message: err.message,
            retryable: code !== "platform_4xx" && code !== "auth_failed",
          },
        }
      }
      return {
        ok: false,
        error: {
          code: "platform_5xx",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      }
    }
  }

  /**
   * Recall a message this bot sent. `messageId` must be the composite
   * `${scene}:${sceneId}:${id}` that `send()` returned — a bare id cannot be
   * routed to a scene endpoint and is rejected loudly rather than guessed.
   */
  async function deleteMessage(messageId: string): Promise<void> {
    const decoded = decodeQQMessageId(messageId)
    if (!decoded) {
      throw new Error(
        `QQ delete: expected a composite "scene:sceneId:id" message id, got "${messageId}"`
      )
    }
    const call = serializeDelete(decoded)
    try {
      await qqRequest(call.method, call.path)
    } catch (err) {
      if (err instanceof QQApiError) {
        if (err.platformCode === 40064009)
          throw new QQRecallError(
            `QQ message was already withdrawn by another member (code 40064009)`,
            "already_withdrawn_by_other",
            false,
            40064009
          )
        if (err.platformCode === 40064010)
          throw new QQRecallError(
            `QQ message was already withdrawn by this bot (code 40064010)`,
            "already_withdrawn_by_self",
            false,
            40064010
          )
        if (err.platformCode === 40064004)
          throw new QQRecallError(
            `QQ message recall window (2 min) has expired (code 40064004)`,
            "recall_window_expired",
            false,
            40064004
          )
        if (err.platformCode === 40062003)
          throw new QQRecallError(
            `QQ bot lacks permission to withdraw this message (code 40062003)`,
            "permission_denied",
            false,
            40062003
          )
        if (err.platformCode === 40061001)
          throw new QQRecallError(
            `QQ message recall request parameters are invalid (code 40061001)`,
            "invalid_request",
            false,
            40061001
          )
        if (
          err.platformCode === 50065001 ||
          err.status >= 500 ||
          err.status === 429 ||
          err.status === 408
        )
          throw new QQRecallError(err.message, "transient_failure", true, err.platformCode)
      }
      throw err
    }
    lastActivityAt = Date.now()
  }

  /**
   * Typing indicator — C2C only (group / channel / direct have no typing
   * API). It is itself a passive reply, so it needs a cached inbound msg_id
   * that is still inside the 60-minute C2C window and has < 4 passive slots
   * used. Anything else is a silent no-op: the bus treats typing as
   * best-effort and a throw would only surface as noise.
   */
  async function setTyping(conversationKey: string, on: boolean): Promise<void> {
    if (!on) return
    const last = lastInbound.get(conversationKey)
    if (!last || last.scene !== "c2c") return
    if (Date.now() - last.receivedAt > QQ_PASSIVE_WINDOW_MS.c2c) return
    await loadQQPassiveReplies(opts.id, last.msgId)
    if (qqPassiveReplyCount(last.msgId, opts.id) >= TYPING_MAX_USED_SLOTS) return
    // Each indicator gets its own passive slot + a seq that cannot collide
    // with the reply's idempotency-derived seq (distinct key namespace).
    const key = `typing:${last.msgId}:${qqPassiveReplyCount(last.msgId, opts.id) + 1}`
    const expiresAt = last.receivedAt + QQ_PASSIVE_WINDOW_MS.c2c
    registerQQPassiveReply(last.msgId, key, { adapterId: opts.id, expiresAt })
    await persistQQPassiveReply(opts.id, last.msgId, key, expiresAt)
    const call = serializeTyping(last.sceneId, last.msgId, qqPassiveMsgSeq(key))
    try {
      await qqRequest(call.method, call.path, call.payload)
    } catch (error) {
      if (error instanceof ConnectorDeliveryNotStartedError) {
        releaseQQPassiveReply(last.msgId, key, opts.id)
        await unpersistQQPassiveReply(opts.id, last.msgId, key)
      }
      throw error
    }
    lastActivityAt = Date.now()
  }

  /**
   * Reactions exist only in the guild `channel` scene. `emojiType` is
   * `"<type>:<id>"` (QQ addresses emoji by type + id). Group / C2C / direct
   * ids throw `unsupported` so the bus surfaces it instead of a 404.
   */
  function requireChannelScene(messageId: string, op: string): { channelId: string; id: string } {
    const decoded = decodeQQMessageId(messageId)
    if (!decoded) {
      throw new Error(
        `QQ ${op}: expected a composite "scene:sceneId:id" message id, got "${messageId}"`
      )
    }
    if (decoded.scene !== "channel") {
      throw new Error(
        `QQ ${op}: unsupported — reactions only exist in the channel scene (got ${decoded.scene})`
      )
    }
    return { channelId: decoded.sceneId, id: decoded.id }
  }

  async function addReaction(messageId: string, emojiType: string): Promise<ReactionRef> {
    const { channelId, id } = requireChannelScene(messageId, "addReaction")
    const call = serializeReaction(channelId, id, emojiType, "add")
    await qqRequest(call.method, call.path)
    lastActivityAt = Date.now()
    // QQ has no reaction handle; the emoji type doubles as the removal id.
    return { reactionId: emojiType }
  }

  async function removeReaction(messageId: string, reactionId: string): Promise<void> {
    const { channelId, id } = requireChannelScene(messageId, "removeReaction")
    const call = serializeReaction(channelId, id, reactionId, "remove")
    await qqRequest(call.method, call.path)
    lastActivityAt = Date.now()
  }

  async function refreshCredentials(): Promise<void> {
    // The access token is resolved fresh on each gateway connect / REST call;
    // refreshing evicts both the cached mint and any persisted gateway session
    // so a rotated app credential never attempts to resume an old session.
    await opts.clearTokenCache?.()
    await gatewaySessionStore.clear()
  }

  return {
    get meta() {
      return {
        type: "qq-official" as const,
        displayName: opts.displayName,
        version: "0.1.0",
        capabilities: QQ_OFFICIAL_CAPS,
        transportModes: ["gateway", "webhook"] as const,
        configSchema: QQ_CONFIG_SCHEMA,
      }
    },
    id: opts.id,
    start,
    stop,
    health,
    send,
    voiceFormats: (ref) =>
      ref.scene === "group"
        ? ["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/silk"]
        : ref.scene === "c2c"
          ? ["audio/silk"]
          : [],
    buildGroupPrivateReplyTarget: async ({
      groupConversationRef,
      recipientUserId,
      sourceMessageId,
    }) => {
      const ref = groupConversationRef as {
        scene?: QQScene
        sceneId?: string
        msgId?: string
        receivedAt?: number
        authorMemberOpenId?: string
      }
      if (ref.scene !== "group" || typeof ref.sceneId !== "string" || !ref.sceneId.trim()) {
        throw new QQValidationError("QQ group-to-C2C reply requires a group conversation reference")
      }
      const senderOpenId =
        typeof ref.authorMemberOpenId === "string" && ref.authorMemberOpenId.trim()
          ? ref.authorMemberOpenId.trim()
          : undefined
      const msgId =
        typeof sourceMessageId === "string" && sourceMessageId.trim()
          ? sourceMessageId.trim()
          : typeof ref.msgId === "string" && ref.msgId.trim()
            ? ref.msgId.trim()
            : undefined
      if (!senderOpenId || !msgId) {
        throw new QQValidationError(
          "QQ group-to-C2C reply requires a captured group message with sender openid and msg_id"
        )
      }
      if (recipientUserId && recipientUserId !== senderOpenId) {
        throw new QQValidationError(
          "QQ group-to-C2C reply can only target the original group message sender"
        )
      }
      const receivedAt = typeof ref.receivedAt === "number" ? ref.receivedAt : Date.now()
      if (Date.now() - receivedAt > QQ_PASSIVE_WINDOW_MS.group) {
        throw new QQValidationError("QQ group passive reply window (60 min) has expired")
      }
      const conversationRef = buildQQGroupToC2CReplyRef({
        adapterId: opts.id,
        groupOpenId: ref.sceneId,
        senderOpenId,
        msgId,
        receivedAt,
      })
      const conversationKey = buildConversationKey("qq-official", opts.id, senderOpenId)
      return {
        conversationKey,
        conversationRef,
        recipientUserId: senderOpenId,
        deliveryTarget: {
          address: {
            conversationKey,
            platform: "qq-official",
            adapterId: opts.id,
            scopeKind: "private",
            containerId: senderOpenId,
          },
          conversationRef,
          sourceMessageId: msgId,
          refreshedAt: receivedAt,
        },
      }
    },
    management,
    // The room roster (ADR-0177), through `members.list`.
    readRoomMembers: (target, options) =>
      readQQRoomMembers(management, target.address.containerId, options),
    streamReply: async (req) => {
      await verifyConnectorAssetReferences(
        opts.id,
        collectConnectorAssetReferences(req.text, /qqbot-media:\/\/image\/v1\/[A-Za-z0-9_=+-]+/g)
      )
      await streams.preview(req)
    },
    cancelStreamReply: streams.cancel,
    // Every delivery goes to the reference's chat: a reply's message id never
    // moves it, and there is no edit (ADR-0239).
    messageRoute: conversationBoundRoute,
    delete: deleteMessage,
    setTyping,
    addReaction,
    removeReaction,
    refreshCredentials,
    runtimeCapabilities: builtInConnectorRuntimeCapabilities("qq-official"),
    a2uiCapability: () => QQ_OFFICIAL_A2UI_CAPABILITY,
  }
}
