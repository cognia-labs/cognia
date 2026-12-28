/**
 * Lark adapter factory.
 *
 * Assembles parse + serialize + capability + transport into a PlatformAdapter.
 * Supports two transports:
 *   - long-connection (default): uses /im/v1/wsServer + WSS
 *   - webhook: subscribes to Tauri event channel from Rust HTTP proxy
 *
 * Webhook `url_verification` challenge echo is answered by the Rust
 * webhook receiver. Generated cards use Card 2.0; CardKit updates and
 * recipient-only group cards retain their dedicated delivery lifecycles.
 */

import { rawRequest } from "./http"
import {
  isLarkPermissionDenied,
  isLarkRateLimitError,
  isLarkUserTokenInvalidation,
  LARK_PERMISSION_CODES,
  LarkApiError,
  LarkOAuthError,
} from "@cognia/feishu-protocol"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  admitPersonalCredential,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import type { AdapterSendOptions } from "@cognia/plugin-contract/types/connectors/adapter"
import type { TenantTokenPurposeV1 } from "@cognia/plugin-contract/types/execution/acting-identity"
import type {
  PlatformAdapter,
  AdapterContext,
  AdapterHealth,
  AdapterHealthState,
  ReactionRef,
  ReadReceipt,
  ForwardMessageInput,
  UrgentChannel,
  HistoryPage,
  MessageRoute,
  MessageRouteEvidence,
  PlatformHistoryCursor,
} from "@cognia/plugin-contract/types/connectors/adapter"
import { createLarkRunPresentationDriver } from "@/lib/connectors/adapters/lark/run-presentation/driver"
import type {
  ConnectorCallbackDecision,
  ConnectorCallbackEvent,
} from "@cognia/plugin-contract/types/connectors/interaction"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import type {
  OutboundError,
  OutboundRequest,
  OutboundResult,
} from "@cognia/plugin-contract/types/connectors/outbound"
import { builtInConnectorRuntimeCapabilities } from "@cognia/plugin-contract/types/connectors/runtime-capability"
import {
  connectorsLarkCallbackRespond,
  connectorsLarkUserAuth,
  connectorsLarkUploadFile,
  connectorsLarkUploadImage,
} from "@/lib/connectors/tauri/commands"
import { larkCallbackToast } from "./callback-toast"
import { LARK_A2UI_CAPABILITY, LARK_CAPS } from "./capability"
import {
  parseLarkEventEnvelope,
  parseLarkBotMenuEvent,
  parseLarkInteractiveCallback,
} from "./parse"
import { applyTenantKeyBackfill } from "./tenant-key-backfill"
import { isLarkFeatureEnabled } from "@/lib/connectors/feature-flags"
import { recordConnectorMetric } from "@/lib/connectors/metrics"
import { handleMenuLink, handleMenuUnknownKey } from "./menu-actions"
import { reconcileChatTabSurface } from "./chat-tabs"
import { reconcileGroupMenuSurface } from "./group-menu"
import { sweepLarkChatSurfaces } from "./surface-sweep"
import { bootstrapFeishuRegistry } from "@/lib/connectors/adapters/lark/principal/bootstrap"
import { getAdapterInstance, patchAdapterInstanceSettings } from "@/lib/db/adapter-instances"
import { getDb } from "@/lib/db/schema"
import { findDeliveredConversationKey } from "@/lib/connectors/delivered-messages"
import { getBus, registerInboundAcceptanceHook } from "@/lib/connectors/bus"
import type { LarkEventEnvelope } from "./parse"
import type { IMQuickCommand } from "@/lib/connectors/quick-commands"
import { normalizeQuickCommandList } from "@/lib/connectors/quick-commands"
import { gateInboundEvent } from "@/lib/connectors/at-gate"
import {
  serializeOutboundAsync,
  serializeEditAsync,
  serializeDelete,
  serializeReaction,
  serializeRemoveReaction,
  serializeForward,
  serializeMergeForward,
  serializeUrgent,
  sniffReceiveId,
} from "./serialize"
import { fetchLarkUserInfo, getTenantToken } from "@/lib/auth-providers/feishu/auth"
import { larkOwner } from "@/lib/auth-providers/feishu/host-auth"
import { withTatRefresh, withUserTokenRefresh } from "@/lib/auth-providers/feishu/auth-retry"
import { createLarkChatManagement } from "./chat-management"
import { resolveLarkMediaKeys } from "./upload"
import { isLarkCardPayload } from "./card"
import { isLarkResultTemplatePayload } from "./result-card"
import { createLarkEphemeral } from "./ephemeral"
import { enrichLarkInboundMedia } from "./inbound-media"
import { createLarkPresence } from "./presence"
import {
  larkSlashCommandManifest,
  removeLarkSlashCommands,
  syncLarkSlashCommands,
} from "./slash-commands"
import { startLarkLongConn } from "./transport-long-conn"
import { startLarkWebhookTransport } from "./transport-webhook"
import {
  buildConversationKey,
  parseConversationKey,
} from "@cognia/plugin-contract/types/connectors/event"
import type {
  ConversationDeliveryTarget,
  ConversationReference,
  NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import { loggers } from "@cognia/logging"

export interface LarkAdapterOptions {
  id: string
  displayName: string
  /** Resolves the App ID (cli_...) on each call. */
  appId: () => Promise<string>
  /** Resolves the App Secret on each call. */
  appSecret: () => Promise<string>
  /** Optional Encrypt Key; required when webhook+encryption is enabled. */
  encryptKey?: () => Promise<string>
  /** Verification Token for webhook header validation. */
  verificationToken: () => Promise<string>
  /** Bot's own open_id; used to detect self-mentions. */
  selfBotOpenId: string
  /**
   * Bot-menu quick command mappings: each trigger key -> an action the
   * assistant turn should run when the user clicks the corresponding Feishu
   * bot menu. Legacy persisted rows (`eventKey` instead of `triggerKey`) are
   * upgraded at the adapter-registry boundary via `normalizeQuickCommandList`;
   * the factory itself re-normalises as defense-in-depth.
   */
  quickCommands?: IMQuickCommand[]
  /**
   * When true and a user access token is connected (via the OAuth flow in
   * `oauth-handler.ts`), outbound `send()` acts on behalf of the authorised
   * user (user_access_token) instead of the bot (tenant_access_token). Opt-in
   * per adapter via `settings.sendAsUser`. If that identity cannot be used,
   * delivery stops so the host can preserve the reply as a draft.
   */
  sendAsUser?: boolean
  /** New group requests open isolated reply threads by default. */
  replyInThread?: boolean
  /** Reachable web client connected to this host; used by run details buttons. */
  webEntryBaseUrl?: string | null
  cardPresentation?: import("./card-presentation").LarkCardPresentation
  transport: "webhook" | "long-connection"
  /**
   * Cap on `/im/v1/messages` pages walked per `fetchHistory` call. Each
   * page is up to 50 messages (Lark's documented default). Defaults to
   * 20 pages = 1 000 messages, matching the inbox-hydration ceiling.
   * Pass `Infinity` to walk until the API stops returning `has_more`.
   */
  historyMaxPages?: number
}

const LARK_API_BASE = "https://open.feishu.cn/open-apis"

/**
 * Events Feishu pushes that carry nothing for the bus: opening the bot's chat
 * and read receipts. They parse into no event by design, so they are not the
 * unexpected shape the warn below exists to surface.
 */
const LARK_INFORMATIONAL_EVENTS: ReadonlySet<string> = new Set([
  "im.chat.access_event.bot_p2p_chat_entered_v1",
  "im.message.message_read_v1",
])

/**
 * Map a send/edit/forward failure onto the OutboundError contract
 * (`types/connectors/outbound.ts`). Previously every failure became
 * `platform_5xx / retryable:true`, so 4xx business errors (invalid
 * receive_id, permission code 99991672, card schema rejects) were retried
 * until deadletter even though the same payload can never succeed.
 *
 *   - 429                    → rate_limited, retryable (server asks to slow down)
 *   - 401 / 403 / permission → auth_failed, NOT retryable (the one automatic
 *     token refresh already ran inside withTatRefresh before we got here)
 *   - other 4xx + Lark business codes in a 2xx envelope → platform_4xx,
 *     NOT retryable (request itself is invalid; message carries the code)
 *   - 5xx                    → platform_5xx, retryable
 *   - non-LarkApiError (Rust bridge / fetch failures) → network, retryable
 */
/** The connected account's authorization an owner's reply goes out with. */
interface LarkUserSendIdentity {
  principal: string
  authorizationEpoch: string
}

class LarkUserIdentityUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "LarkUserIdentityUnavailableError"
  }
}

/**
 * Distinguish genuine user-authorization / identity failures from transient
 * transport, rate-limit, server, or payload errors (IM06).
 *
 * Only real authorization problems should surface `identity_reauthorization_required`.
 * Rate limits (429 / 99991400 / 230020 / 11232), 5xx, network failures, and
 * non-auth 4xx (including card template rejection 230099) must preserve their
 * real error class so automatic retry and template fallback continue to work
 * — while still NEVER silently downgrading a send-as-user turn to the bot.
 */
function isUserAuthorizationFailure(err: unknown): boolean {
  if (err instanceof LarkUserIdentityUnavailableError) return true
  if (err instanceof LarkOAuthError) return true
  if (err instanceof LarkApiError) {
    if (isLarkRateLimitError(err) || err.status >= 500) return false
    return isLarkUserTokenInvalidation(err) || isLarkPermissionDenied(err)
  }
  if (isLarkUserTokenInvalidation(err)) return true
  if (err instanceof Error) {
    if (err.name === "PersonalCredentialRefusedError") return true
    if (err.message === "lark_auth_stale") return true
    if (err.message.includes("no refresh token stored")) return true
  }
  return false
}

/**
 * Partition an outbound segment list into one or more native Feishu deliveries
 * so uploaded media is never collapsed into literal `[image]` / `[file]` /
 * `[voice]` / `[video]` placeholders while reporting success.
 *
 * - Combined interactive cards (`a2ui`, multi-segment `markdown`, or native
 *   Feishu `card`) keep uploaded `image` keys inline (`tag: "img"`) and split
 *   non-embeddable attachments (`file`, `voice`, `video`, or un-uploaded URL
 *   images) into ordered follow-up single-segment native messages.
 * - Non-card multi-segment payloads preserve order, grouping contiguous
 *   non-media segments together and delivering each `image` / `file` /
 *   `voice` / `video` as its own native Feishu message.
 */
export function partitionLarkDeliveryBatches(segments: MessageSegment[]): MessageSegment[][] {
  if (segments.length <= 1) return [segments]
  const isNativeMedia = (seg: MessageSegment) =>
    seg.type === "image" || seg.type === "file" || seg.type === "voice" || seg.type === "video"
  const hasA2UI = segments.some((seg) => seg.type === "a2ui")
  const hasMarkdown = segments.some((seg) => seg.type === "markdown")
  const hasNativeCard = segments.some(
    (seg) => seg.type === "card" && isLarkCardPayload(seg.card.payload)
  )
  const usesCombinedCard = hasA2UI || hasMarkdown || hasNativeCard

  if (usesCombinedCard) {
    const cardSegments: MessageSegment[] = []
    const followUps: MessageSegment[][] = []
    for (const seg of segments) {
      const canEmbedImage = seg.type === "image" && !seg.url.includes("://")
      if (isNativeMedia(seg) && !canEmbedImage) {
        followUps.push([seg])
      } else {
        cardSegments.push(seg)
      }
    }
    if (followUps.length === 0) return [segments]
    return cardSegments.length > 0 ? [cardSegments, ...followUps] : followUps
  }

  if (!segments.some(isNativeMedia)) return [segments]

  const batches: MessageSegment[][] = []
  let current: MessageSegment[] = []
  for (const seg of segments) {
    if (isNativeMedia(seg)) {
      if (current.length > 0) {
        batches.push(current)
        current = []
      }
      batches.push([seg])
    } else {
      current.push(seg)
    }
  }
  if (current.length > 0) batches.push(current)
  return batches.length > 0 ? batches : [segments]
}

function larkOutboundError(err: unknown): OutboundError {
  if (err instanceof LarkUserIdentityUnavailableError) {
    return {
      code: "identity_reauthorization_required",
      message: err.message,
      retryable: false,
    }
  }
  if (err instanceof LarkApiError) {
    const message = err.message
    // A 2xx that names no business code neither confirms nor rejects the write.
    if (err.status < 300 && err.code === null) {
      return { code: "delivery_unknown", message, retryable: false }
    }
    // HTTP 429 or Feishu frequency-limit business codes (99991400, 230020, 11232; IM07).
    if (isLarkRateLimitError(err)) {
      return { code: "rate_limited", message, retryable: true, retryAfterMs: err.retryAfterMs }
    }
    if (
      err.status === 401 ||
      err.status === 403 ||
      (err.code !== null && LARK_PERMISSION_CODES.has(err.code))
    ) {
      return { code: "auth_failed", message, retryable: false }
    }
    if (err.status >= 500) return { code: "platform_5xx", message, retryable: true }
    return { code: "platform_4xx", message, retryable: false }
  }
  return {
    code: "network",
    message: err instanceof Error ? err.message : String(err),
    retryable: true,
  }
}

/** The id Feishu returns for every message it creates; merge-forward nests it in `data.message`. */
function confirmedLarkMessageId(response: unknown): string {
  const data = (
    response as { data?: { message_id?: unknown; message?: { message_id?: unknown } } } | null
  )?.data
  const id = data?.message_id ?? data?.message?.message_id
  if (typeof id === "string" && id) return id
  throw new LarkApiError({
    status: 200,
    code: null,
    message: "Lark accepted the request without returning a message_id",
  })
}

/**
 * `GET /im/v1/messages/:id` codes for a message the bot may share a chat
 * with but cannot read: 230027 lacks a scope (`im:message.group_msg`),
 * 230050 the message is invisible to the caller.
 */
const LARK_HIDDEN_MESSAGE_CODES: ReadonlySet<number> = new Set([230027, 230050])

const LARK_CONFIG_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  // The verification token only checks inbound webhook calls.
  required: ["appId", "appSecret", "transport"],
  if: { properties: { transport: { const: "webhook" } } },
  then: { required: ["verificationToken"] },
  properties: {
    appId: { type: "string", title: "App ID (cli_...)" },
    appSecret: { type: "string", title: "App Secret" },
    encryptKey: { type: "string", title: "Encrypt Key (optional)" },
    verificationToken: { type: "string", title: "Verification Token" },
    transport: {
      type: "string",
      enum: ["long-connection", "webhook"],
      title: "Transport",
      default: "long-connection",
    },
  },
  additionalProperties: false,
}

export function createLarkAdapter(opts: LarkAdapterOptions): PlatformAdapter {
  // Normalise quickCommands once at factory time so the inbound parse
  // path receives canonical `triggerKey` rows even when the persisted
  // Dexie shape still carries the legacy `eventKey` field.
  const normalizedQuickCommands = normalizeQuickCommandList(opts.quickCommands)
  opts = { ...opts, quickCommands: normalizedQuickCommands }

  let abortController: AbortController | null = null
  // Health state machine (IM08 — inbound liveness only):
  //   starting → running   on the first inbound envelope OR WS `connected`
  //                        status (`start()` returning or an outbound `send()`
  //                        succeeding proves nothing about inbound delivery)
  //   running  → down      generator ended without abort ("no_data")
  //   running  → degraded  WS reconnecting or generator threw ("transport_error")
  //   degraded → running   WS reconnected or next inbound envelope
  let healthState: AdapterHealthState = "starting"
  // Stable machine code (not a sentence) explaining a non-running health
  // state, surfaced to the UI via `health().reason` → heartbeat →
  // `useAdapterHealth`. Localized in the renderer by `healthReasonLabel`.
  let healthReason: string | undefined = undefined
  let lastActivityAt: number | undefined = undefined
  let stopCalled = false
  // One-shot guard for the tenant_key backfill below (`/bot/v3/info` can't
  // return it, so the first real inbound event supplies it).
  let tenantKeyBackfilled = false

  /** Inbound traffic proves the transport is delivering — mark running. */
  function markInboundActivity(): void {
    lastActivityAt = Date.now()
    if (healthState !== "running") {
      healthState = "running"
      healthReason = undefined
    }
  }

  /**
   * Backfill `lastWhoamiResult.tenantKey` from the first inbound envelope that
   * carries a `tenant_key` (external-group tenant awareness). Best-effort and
   * fire-and-forget: it must never block or fail an inbound dispatch. Settles
   * at most once per adapter session; `applyTenantKeyBackfill` returns whether
   * it is done (written / already present) so we stop calling.
   */
  async function maybeBackfillTenantKey(envelope: LarkEventEnvelope): Promise<void> {
    if (tenantKeyBackfilled) return
    try {
      const { getAdapterInstance, updateAdapterInstance } =
        await import("@/lib/db/adapter-instances")
      const done = await applyTenantKeyBackfill(opts.id, envelope, {
        getAdapterInstance,
        updateAdapterInstance,
      })
      if (done) tenantKeyBackfilled = true
    } catch {
      // Best-effort — a read/write failure just leaves it for the next event.
    }
  }

  // Per-adapter-session URL → file_key / image_key cache so repeated sends
  // of the same media don't re-upload. Cleared on `stop()`.
  const uploadCache = new Map<string, string>()

  async function getTat(purpose: TenantTokenPurposeV1): Promise<string> {
    const [appId, appSecret] = await Promise.all([opts.appId(), opts.appSecret()])
    return getTenantToken({ appId, appSecret }, purpose)
  }

  async function resolveCredentials(): Promise<{ appId: string; appSecret: string }> {
    const [appId, appSecret] = await Promise.all([opts.appId(), opts.appSecret()])
    return { appId, appSecret }
  }

  /**
   * The connected account's authorization a reply goes out with, when it goes
   * out as them: only on their own turns (ADR-0243). Any other turn
   * replies as the bot, the transport identity. On the owner's turn an
   * unusable authorization stops delivery; it never falls back to the bot.
   */
  async function requireUserSendIdentity(
    creds: {
      appId: string
      appSecret: string
    },
    credentialContext?: PersonalCredentialContext
  ): Promise<LarkUserSendIdentity | undefined> {
    if (opts.sendAsUser !== true) return
    const owner = await larkOwner(opts.id)
    if (!owner) {
      throw new LarkUserIdentityUnavailableError(
        "Lark send-as-user requires reconnecting the user identity"
      )
    }
    const admission = await admitPersonalCredential(credentialContext, {
      source: "lark-user",
      person: owner.person,
    })
    if (!admission.ok) return
    try {
      return await withUserTokenRefresh(
        { adapterId: opts.id, principal: owner.key, ...creds, credentialContext },
        async (current, authorizationEpoch) => {
          await fetchLarkUserInfo(current)
          return { principal: owner.key, authorizationEpoch }
        }
      )
    } catch (err) {
      if (isUserAuthorizationFailure(err)) {
        throw new LarkUserIdentityUnavailableError(
          "Lark send-as-user authorization expired; reconnect before sending",
          { cause: err }
        )
      }
      throw err
    }
  }

  async function doRequest(
    purpose: TenantTokenPurposeV1,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    urlPath: string,
    body?: unknown,
    reqOpts?: {
      asUser?: LarkUserSendIdentity
      credentialContext?: PersonalCredentialContext
    }
  ): Promise<unknown> {
    const creds = await resolveCredentials()

    // Opt-in send-as-user path: act on behalf of the connected user when a user
    // token is present, refreshing it once on invalidation. Identity is an
    // authorization boundary: never silently downgrade to the bot.
    if (reqOpts?.asUser) {
      try {
        return await withUserTokenRefresh(
          {
            adapterId: opts.id,
            principal: reqOpts.asUser.principal,
            ...creds,
            expectedAuthorizationEpoch: reqOpts.asUser.authorizationEpoch,
            credentialContext: reqOpts.credentialContext,
          },
          async (tok) => {
            return rawRequest(method, urlPath, body, tok)
          }
        )
      } catch (err) {
        loggers.network.warn("[lark] user-token send failed; delivery stopped", {
          id: opts.id,
          reason: err instanceof Error ? err.message : String(err),
        })
        if (isUserAuthorizationFailure(err)) {
          throw new LarkUserIdentityUnavailableError(
            "Lark send-as-user authorization expired; reconnect before sending",
            { cause: err }
          )
        }
        // Preserve rate-limit, 5xx, network, and payload errors (e.g. 230099
        // template fallback) without silently downgrading to the bot (IM06).
        throw err
      }
    }

    return withTatRefresh(creds, purpose, async () => {
      const tat = await getTenantToken(creds, purpose)
      return rawRequest(method, urlPath, body, tat)
    })
  }

  async function start(ctx: AdapterContext): Promise<void> {
    if (abortController) return // already started
    stopCalled = false

    // Pre-flight credential check. A Lark adapter with no appId/appSecret can
    // never connect — Rust `open()` aborts with "not configured in keyring",
    // and the long-conn transport would otherwise retry that terminal failure
    // forever, spamming warns. Skip such adapters cleanly (auto-exclude the
    // empty ones) instead of starting a doomed reconnect loop.
    let creds: { appId: string; appSecret: string }
    try {
      creds = await resolveCredentials()
    } catch (err) {
      // Resolving credentials can fail for reasons that are *not* an
      // app-level fault — most commonly the OS keyring denying access to a
      // not-yet-configured adapter (e.g. the user only reuses the Claude
      // subscription and never set up Lark, or a dev rebuild changed the
      // signing identity so the keychain ACL no longer matches). The outcome
      // is identical to the empty-credential case below — the adapter simply
      // cannot start — so skip it cleanly with a single non-alarming warn
      // (reason attached for diagnosis) instead of a red ERROR that re-fires
      // on every boot.
      healthState = "down"
      healthReason = "credentials_unavailable"
      loggers.network.warn("[lark] adapter skipped — credentials unavailable", {
        id: opts.id,
        reason: err instanceof Error ? err.message : String(err),
      })
      return
    }
    if (!creds.appId || !creds.appSecret) {
      healthState = "down"
      healthReason = "credentials_missing"
      loggers.network.warn("[lark] adapter skipped — appId/appSecret not configured", {
        id: opts.id,
      })
      return
    }

    abortController = new AbortController()
    const signal = abortController.signal

    // Deliberately stay in "starting": credentials resolving only proves the
    // keyring works. `markInboundActivity` (first inbound envelope) or WS
    // `connected` flips to "running"; outbound `send()` does not (IM08).
    healthState = "starting"
    healthReason = undefined

    // An empty selfBotOpenId silently disables self-mention detection —
    // under the default `mention_only` at-strategy every group message
    // would be dropped with no trace. Warn loudly so the operator knows
    // to run the whoami probe (which persists the bot's open_id).
    if (!opts.selfBotOpenId) {
      loggers.network.warn(
        "[lark] selfBotOpenId is empty — @-mention detection is disabled; " +
          "run the bot identity probe (whoami) so mention_only gating can work",
        { id: opts.id }
      )
    }

    // Inbound observability — the long-conn path was previously silent on
    // success and swallowed failures, so a non-working bot left no trace.
    // These [lark] info logs surface to stdout + the in-app log panel.
    loggers.network.info("[lark] adapter start", {
      id: opts.id,
      transport: opts.transport,
    })

    // Start-time chat-surface sweep: reconcile
    // pending / backoff-elapsed / stale Cognia Chat Tabs + group menus.
    // Flag-gated inside the sweep; fire-and-forget so a platform outage
    // can never delay transport startup.
    void sweepLarkChatSurfaces({ adapterId: opts.id, resolveCreds: resolveCredentials }).catch(
      (err) =>
        loggers.network.warn("[lark] chat-surface sweep failed", {
          id: opts.id,
          error: err instanceof Error ? err.message : String(err),
        })
    )

    const enrichEventMedia = (event: NormalizedInboundEvent) =>
      enrichLarkInboundMedia(event, { getAccessToken: () => getTat("service-data") })
    getBus().registerInboundMediaEnricher?.(opts.id, enrichEventMedia)

    // Feishu's `/` panel lists what `slash-commands.ts` registers. Same
    // fire-and-forget contract: an app without the slash-command scopes keeps
    // working, typed commands included, and says why once in the log.
    void (async () => {
      const row = await getAdapterInstance(opts.id).catch(() => undefined)
      const settings = (row?.settings ?? {}) as {
        larkManagedSlashCommands?: unknown
        larkManagedSlashCommandIds?: unknown
        larkSlashRevokePending?: unknown
      }
      const previouslyManaged = Array.isArray(settings.larkManagedSlashCommands)
        ? settings.larkManagedSlashCommands.filter((v): v is string => typeof v === "string")
        : undefined
      const rawManagedIds = settings.larkManagedSlashCommandIds
      const parsedManagedIds: Record<string, string> | undefined =
        rawManagedIds && typeof rawManagedIds === "object" && !Array.isArray(rawManagedIds)
          ? Object.fromEntries(
              Object.entries(rawManagedIds as Record<string, unknown>).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === "string" && entry[1].length > 0
              )
            )
          : undefined
      if (!isLarkFeatureEnabled("larkNativeSlash", row)) {
        const shouldRevoke =
          (previouslyManaged && previouslyManaged.length > 0) ||
          (parsedManagedIds && Object.keys(parsedManagedIds).length > 0) ||
          settings.larkSlashRevokePending === true
        if (!shouldRevoke) return
        const removed = await removeLarkSlashCommands(
          (method, path, body) => doRequest("adapter-admin", method, path, body),
          {
            managedNames: previouslyManaged,
            managedCommandIds: parsedManagedIds,
          }
        )
        if (removed.failed.length === 0) {
          await patchAdapterInstanceSettings(opts.id, {
            larkManagedSlashCommands: [],
            larkManagedSlashCommandIds: {},
            larkSlashRevokePending: false,
          }).catch(() => undefined)
        } else if (removed.deleted.length > 0) {
          const deletedSet = new Set(removed.deleted)
          const remainingNames = (previouslyManaged ?? []).filter((name) => !deletedSet.has(name))
          const remainingIds = parsedManagedIds
            ? Object.fromEntries(
                Object.entries(parsedManagedIds).filter(([name]) => !deletedSet.has(name))
              )
            : {}
          await patchAdapterInstanceSettings(opts.id, {
            larkManagedSlashCommands: remainingNames,
            larkManagedSlashCommandIds: remainingIds,
            larkSlashRevokePending: true,
          }).catch(() => undefined)
        }
        if (removed.deleted.length > 0 || removed.failed.length > 0) {
          loggers.network.info("[lark] slash commands revoked", {
            id: opts.id,
            deleted: removed.deleted.length,
            failed: removed.failed,
          })
        }
        return
      }
      const manifest = larkSlashCommandManifest()
      const result = await syncLarkSlashCommands(
        (method, path, body) => doRequest("adapter-admin", method, path, body),
        manifest,
        {
          previouslyManaged,
          managedCommandIds: parsedManagedIds ?? {},
        }
      )
      // IM09: Only mark commands confirmed created/updated/unchanged (plus
      // previously-managed commands that were not deleted or rejected as
      // conflicts). Never claim unattempted commands after a write-scope break.
      const deletedSet = new Set(result.deleted)
      const conflictSet = new Set((result.conflicts ?? []).map((item) => item.command))
      const nextManagedSet = new Set<string>([
        ...result.created,
        ...result.updated,
        ...result.unchanged,
      ])
      for (const prev of previouslyManaged ?? []) {
        if (!deletedSet.has(prev) && !conflictSet.has(prev)) {
          nextManagedSet.add(prev)
        }
      }
      const nextManaged = [...nextManagedSet]
      const nextManagedIds = result.managedCommandIds ?? parsedManagedIds ?? {}
      const idsChanged =
        parsedManagedIds === undefined ||
        Object.keys(parsedManagedIds).length !== Object.keys(nextManagedIds).length ||
        Object.entries(nextManagedIds).some(([name, id]) => parsedManagedIds[name] !== id)
      const managedChanged =
        !previouslyManaged ||
        previouslyManaged.length !== nextManaged.length ||
        previouslyManaged.some((name, idx) => name !== nextManaged[idx]) ||
        idsChanged ||
        settings.larkSlashRevokePending === true
      if (managedChanged) {
        await patchAdapterInstanceSettings(opts.id, {
          larkManagedSlashCommands: nextManaged,
          larkManagedSlashCommandIds: nextManagedIds,
          larkSlashRevokePending: false,
        }).catch(() => undefined)
      }
      const changed = result.created.length + result.updated.length + result.deleted.length
      if (changed > 0 || result.failed.length > 0 || (result.conflicts?.length ?? 0) > 0) {
        loggers.network.info("[lark] slash commands synced", {
          id: opts.id,
          created: result.created.length,
          updated: result.updated.length,
          unchanged: result.unchanged.length,
          deleted: result.deleted.length,
          failed: result.failed,
          ...(result.conflicts?.length ? { conflicts: result.conflicts } : {}),
        })
      }
    })().catch((err) =>
      loggers.network.warn("[lark] slash commands not registered", {
        id: opts.id,
        error: err instanceof Error ? err.message : String(err),
      })
    )

    // Registry seeding. Runs before the first inbound
    // event so an existing workspace never sees a "not linked yet" reply for
    // people it has already been talking to. Flag-gated and once-per-tenant
    // inside the bootstrap; fire-and-forget for the same reason as the sweep.
    void (async () => {
      const row = await getAdapterInstance(opts.id)
      if (!row) return
      const result = await bootstrapFeishuRegistry({ adapterId: opts.id, adapterRow: row })
      if (result.status === "seeded") {
        loggers.network.info("[lark] principal registry seeded", {
          id: opts.id,
          seeded: result.seeded,
          skipped: result.skipped,
        })
      }
    })().catch((err) =>
      loggers.network.warn("[lark] principal registry bootstrap failed", {
        id: opts.id,
        error: err instanceof Error ? err.message : String(err),
      })
    )

    const callbackTasks = new Set<Promise<void>>()
    function dispatchLarkCallback(
      callback: ConnectorCallbackEvent,
      callbackId?: string,
      locale?: string
    ): void {
      let responded = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const respondRaw = (body: Record<string, unknown>) => {
        if (!callbackId || responded) return
        responded = true
        clearTimeout(timer)
        void connectorsLarkCallbackRespond(callbackId, body)
          .then((delivered) => {
            if (delivered === false) {
              loggers.network.warn("[lark] callback reply expired before delivery", {
                adapterId: opts.id,
                callbackId,
              })
            }
          })
          .catch((error: unknown) => {
            loggers.network.warn("[lark] callback reply failed", {
              adapterId: opts.id,
              error: error instanceof Error ? error.message : String(error),
            })
          })
      }
      const respond = (decision: ConnectorCallbackDecision) => {
        if (decision.status === "in_flight") return
        respondRaw({ toast: larkCallbackToast(decision, locale) })
      }
      // An undecided callback is not accepted. Ask for redelivery before Rust's 2.5s deadline.
      if (callbackId) timer = setTimeout(() => respondRaw({ _cognia_retry: true }), 2_200)
      const task = Promise.resolve()
        .then(() => getBus().dispatchConnectorCallback(callback, { onDecision: respond }))
        .then((outcome) => {
          // Convert retryable bus outcomes without a terminal toast into
          // the Rust retry sentinel so Feishu receives HTTP 503 / WS 500 instead
          // of an empty 200 acknowledgement.
          if (outcome === "retry" && !responded) {
            respondRaw({ _cognia_retry: true })
          }
          loggers.network.info("[lark] callback dispatched", {
            adapterId: opts.id,
            triggerId: callback.triggerId,
            outcome,
          })
        })
        .catch((error: unknown) => {
          respond({ status: "failed" })
          loggers.network.warn("[lark] callback dispatch failed", {
            adapterId: opts.id,
            triggerId: callback.triggerId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
        .finally(() => callbackTasks.delete(task))
      callbackTasks.add(task)
    }

    const dispatchCardCallbackEnvelope = (
      envelope: LarkEventEnvelope,
      callbackId?: string
    ): void => {
      markInboundActivity()
      void maybeBackfillTenantKey(envelope)
      loggers.network.info("[lark] inbound envelope", {
        id: opts.id,
        eventType: envelope.header?.event_type,
      })
      const callback = parseLarkInteractiveCallback(
        opts.id,
        opts.selfBotOpenId,
        envelope,
        (reason) => {
          loggers.network.warn("[lark] invalid interactive callback", {
            adapterId: opts.id,
            eventId: envelope.header?.event_id,
            reason,
          })
        }
      )
      if (callback) {
        lastActivityAt = Date.now()
        const locale = (envelope.event as { operator?: { locale?: unknown } }).operator?.locale
        dispatchLarkCallback(callback, callbackId, typeof locale === "string" ? locale : undefined)
      } else if (callbackId) {
        // Malformed/unsupported callbacks still get visible feedback.
        void connectorsLarkCallbackRespond(callbackId, {
          toast: larkCallbackToast({ status: "failed" }),
        })
          .then((delivered) => {
            if (delivered === false) {
              loggers.network.warn("[lark] callback reply expired before delivery", {
                adapterId: opts.id,
                callbackId,
              })
            }
          })
          .catch((error: unknown) => {
            loggers.network.warn("[lark] callback reply failed", {
              adapterId: opts.id,
              error: error instanceof Error ? error.message : String(error),
            })
          })
      }
    }

    /**
     * Resolve the real conversationKey for Lark reaction / read system events
     * whose wire payloads omit `chat_id` (IM11). Consults local storage first
     * (messages, inbound jobs, outbound delivery ledger), then falls back to
     * `GET /im/v1/messages/:id` via `messageFactsOf`.
     */
    const resolveSystemEventConversation = async (
      event: NormalizedInboundEvent
    ): Promise<NormalizedInboundEvent> => {
      if (
        event.kind !== "system" ||
        (event.systemKind !== "reaction_added" &&
          event.systemKind !== "reaction_removed" &&
          event.systemKind !== "read_indicator")
      ) {
        return event
      }
      const targetMsgId = event.replacesMessageId
      if (!targetMsgId || event.channel.platformChannelId !== targetMsgId) {
        return event
      }
      const applyResolvedKey = (
        conversationKey: string,
        fallbackKind: "private" | "group" | "thread" = "group"
      ): NormalizedInboundEvent => {
        try {
          const parsed = parseConversationKey(conversationKey)
          const scopeKind: "private" | "group" | "thread" = parsed.threadId
            ? "thread"
            : fallbackKind
          return {
            ...event,
            conversationKey,
            conversationRef: {
              platform: "lark",
              adapterId: opts.id,
              channelId: parsed.remoteChatId,
              ...(parsed.threadId ? { threadTs: parsed.threadId } : {}),
              ...(scopeKind === "private" ? { channelKind: "private" } : {}),
            },
            conversationAddress: {
              conversationKey,
              platform: "lark",
              adapterId: opts.id,
              scopeKind,
              containerId: parsed.remoteChatId,
              ...(parsed.threadId ? { topicId: parsed.threadId } : {}),
            },
            channel: {
              id: conversationKey,
              kind: scopeKind,
              platformChannelId: parsed.remoteChatId,
            },
          }
        } catch {
          return event
        }
      }
      const normalizeScopeKind = (kind: string | undefined): "private" | "group" | "thread" =>
        kind === "private" || kind === "thread" ? kind : "group"
      try {
        const db = getDb()
        const storedMessages = await db.messages
          .where("platformMessageId")
          .equals(targetMsgId)
          .toArray()
        const matchedMessage = storedMessages.find((row) => {
          const pm = row.metadata?.platformMessage as
            { adapterId?: string; conversationKey?: string } | undefined
          return pm?.adapterId === opts.id && typeof pm.conversationKey === "string"
        })
        const messageConvKey = (
          matchedMessage?.metadata?.platformMessage as { conversationKey?: string } | undefined
        )?.conversationKey
        if (messageConvKey) {
          const state = await db.connectorConversationStates
            .get(messageConvKey)
            .catch(() => undefined)
          return applyResolvedKey(
            messageConvKey,
            normalizeScopeKind(state?.deliveryTarget?.address?.scopeKind)
          )
        }
        const matchedJob = await db.connectorInboundJobs
          .where("[adapterId+sourceMessageId]")
          .equals([opts.id, targetMsgId])
          .first()
        if (matchedJob?.conversationKey) {
          return applyResolvedKey(
            matchedJob.conversationKey,
            normalizeScopeKind(matchedJob.event?.channel?.kind)
          )
        }
        const deliveredKey = await findDeliveredConversationKey(opts.id, targetMsgId)
        if (deliveredKey) {
          const state = await db.connectorConversationStates
            .get(deliveredKey)
            .catch(() => undefined)
          return applyResolvedKey(
            deliveredKey,
            normalizeScopeKind(state?.deliveryTarget?.address?.scopeKind)
          )
        }
      } catch {
        // Fall through to remote facts lookup.
      }
      try {
        const facts = await messageFactsOf(targetMsgId)
        if (facts?.chatId) {
          const threadCandidate =
            opts.replyInThread !== false ? (facts.rootId ?? facts.threadId) : facts.threadId
          const conversationKey = buildConversationKey(
            "lark",
            opts.id,
            facts.chatId,
            threadCandidate
          )
          return applyResolvedKey(conversationKey, threadCandidate ? "thread" : "group")
        }
      } catch {
        // Keep the synthetic anchor when the platform lookup is unavailable.
      }
      return event
    }

    /**
     * Shared envelope dispatcher — handles both the long-connection and
     * webhook paths. Interactive-card callbacks (G3.4) go through the
     * ConnectorBus callback channel (and bypass the serial queue via
     * `onCardCallback`, F07); everything else flows to `ctx.emit` with
     * durable-ingest ACK.
     */
    const MAX_IN_FLIGHT_DISPATCHES = 256
    const inFlightDispatches = new Set<Promise<void>>()
    const runEnvelopeWithAckGate = async (
      envelope: LarkEventEnvelope,
      callbackId?: string,
      ingestAckId?: string
    ): Promise<void> => {
      if (inFlightDispatches.size >= MAX_IN_FLIGHT_DISPATCHES) {
        if (ingestAckId) {
          void connectorsLarkCallbackRespond(ingestAckId, { ack: false }).catch(() => {})
        } else if (callbackId) {
          void connectorsLarkCallbackRespond(callbackId, { _cognia_retry: true }).catch(() => {})
        }
        loggers.network.warn("[lark] in-flight dispatch cap reached; NACKed event for retry", {
          adapterId: opts.id,
          inFlight: inFlightDispatches.size,
          eventId: envelope.header?.event_id,
        })
        return
      }
      let releaseAckGate!: () => void
      const ackGate = new Promise<void>((resolve) => {
        releaseAckGate = resolve
      })
      const task = dispatchEnvelope(envelope, callbackId, ingestAckId, releaseAckGate).finally(
        () => {
          releaseAckGate()
          inFlightDispatches.delete(task)
        }
      )
      inFlightDispatches.add(task)
      // Advance the transport loop as soon as durable acceptance fires (or the
      // envelope exits early) so slow attachment downloads / OCR on message N
      // cannot starve message N+1's 2.5s Rust ACK budget.
      await Promise.race([ackGate, task])
    }

    const dispatchEnvelope = async (
      envelope: LarkEventEnvelope,
      callbackId?: string,
      ingestAckId?: string,
      onAckSettled?: () => void
    ): Promise<void> => {
      if (
        envelope.header?.event_type === "im.interactive_message.action_triggered_v1" ||
        envelope.header?.event_type === "card.action.trigger" ||
        callbackId
      ) {
        onAckSettled?.()
        dispatchCardCallbackEnvelope(envelope, callbackId)
        return
      }

      let ackSent = false
      const ackOnce = (accepted: boolean) => {
        if (ackSent) return
        ackSent = true
        onAckSettled?.()
        if (!ingestAckId) return
        void connectorsLarkCallbackRespond(ingestAckId, { ack: accepted }).catch(
          (error: unknown) => {
            loggers.network.warn("[lark] ingest ack reply failed", {
              adapterId: opts.id,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        )
      }

      try {
        // Any envelope — even one that gets gated or fails to parse — proves
        // the transport is connected and delivering.
        markInboundActivity()
        // Record the sender's tenant on first sight (external-group awareness).
        void maybeBackfillTenantKey(envelope)
        loggers.network.info("[lark] inbound envelope", {
          id: opts.id,
          eventType: envelope.header?.event_type,
        })
        // Bot-menu quick command clicks — mapped keys run the same gate ->
        // bus -> ai-run path as a regular message; link / unknown outcomes are
        // terminal at the adapter (URL reply / bilingual notice + audit) and
        // never reach the model. Static bot-menu built-ins (`cognia.*`) are
        // decoupled from `larkNativeSlash`.
        if (envelope.header?.event_type === "application.bot.menu_v6") {
          const outcome = parseLarkBotMenuEvent(
            opts.id,
            opts.selfBotOpenId,
            envelope,
            opts.quickCommands,
            { replyInThread: opts.replyInThread !== false }
          )
          if (!outcome) {
            ackOnce(true)
            return
          }
          lastActivityAt = Date.now()
          const needsAdapterRow = outcome.kind === "link"
          const adapterRow = needsAdapterRow
            ? await getAdapterInstance(opts.id).catch(() => undefined)
            : undefined
          if (outcome.kind === "mapped") {
            if (!(await gateInboundEvent(opts.id, outcome.event))) {
              ackOnce(true)
              return
            }
            if (outcome.builtIn) recordConnectorMetric("lark_native_slash_total")
            registerInboundAcceptanceHook(outcome.event, {
              onAccepted: () => ackOnce(true),
            })
            await ctx.emit(outcome.event)
            ackOnce(true)
            return
          }
          if (outcome.kind === "link") {
            await handleMenuLink(opts.id, adapterRow ?? undefined, outcome)
          } else {
            await handleMenuUnknownKey(opts.id, outcome)
          }
          ackOnce(true)
          return
        }
        // Bot newly added to a chat → seed/reconcile its Cognia surfaces
        // (flag-gated inside the reconcilers; failures audit + back off).
        // Falls through — the member_added system event still parses below.
        if (envelope.header?.event_type === "im.chat.member.bot.added_v1") {
          const addedChatId = (envelope.event as { chat_id?: string } | undefined)?.chat_id
          if (addedChatId) {
            const surfaceCtx = { adapterId: opts.id, resolveCreds: resolveCredentials }
            const logSurfaceError = (surface: string) => (err: unknown) =>
              loggers.network.warn("[lark] chat-surface reconcile failed", {
                id: opts.id,
                surface,
                error: err instanceof Error ? err.message : String(err),
              })
            void reconcileChatTabSurface(surfaceCtx, addedChatId).catch(logSurfaceError("chat_tab"))
            void reconcileGroupMenuSurface(surfaceCtx, addedChatId).catch(
              logSurfaceError("group_menu")
            )
          }
        }
        const parsedEvent = parseLarkEventEnvelope(opts.id, opts.selfBotOpenId, envelope, {
          replyInThread: opts.replyInThread !== false,
        })
        if (!parsedEvent) {
          const eventType = envelope.header?.event_type
          const fields = { id: opts.id, eventType }
          if (LARK_INFORMATIONAL_EVENTS.has(eventType ?? "")) {
            loggers.network.debug("[lark] inbound envelope not parsed into an event", fields)
          } else {
            loggers.network.warn("[lark] inbound envelope not parsed into an event", fields)
          }
          ackOnce(true)
          return
        }
        const event = await resolveSystemEventConversation(parsedEvent)
        // Gate inbound `create` messages on
        // the operator-configured at-strategy + chat allow/blocklist
        // before the bus is invoked. Helper audits `inbound.policy_blocked`
        // on deny and fails open on Dexie read errors.
        if (!(await gateInboundEvent(opts.id, event))) {
          loggers.network.warn("[lark] inbound event blocked by gate (at-strategy / allowlist)", {
            id: opts.id,
          })
          ackOnce(true)
          return
        }
        lastActivityAt = Date.now()
        loggers.network.info("[lark] inbound event passed gate → emit to bus", { id: opts.id })
        // Persist first, ACK immediately on durable commit, then download rich
        // media so slow image/file fetches never breach Feishu's 3s ACK limit.
        let enrichedByBus = false
        let busAccepted = false
        registerInboundAcceptanceHook(event, {
          onAccepted: () => {
            busAccepted = true
            ackOnce(true)
          },
          afterAccepted: async () => {
            enrichedByBus = true
            await enrichEventMedia(event)
          },
        })
        await ctx.emit(event)
        ackOnce(true)
        // Only fall back to direct enrichment when ctx.emit bypassed
        // ConnectorBus (e.g. unit-test mocks); deduped/blocked events handled
        // by ConnectorBus must not spend TAT quota downloading attachments.
        if (!enrichedByBus && !busAccepted) {
          await enrichEventMedia(event)
        }
      } catch (err) {
        ackOnce(false)
        loggers.network.warn("[lark] inbound dispatch failed before durable acceptance", {
          id: opts.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (opts.transport === "long-connection") {
      ;(async () => {
        try {
          const generator = startLarkLongConn({
            adapterId: opts.id,
            signal,
            onCardCallback: ({ envelope, callbackId }) => {
              dispatchCardCallbackEnvelope(envelope, callbackId)
            },
            onStatus: (status) => {
              if (stopCalled || signal.aborted) return
              if (status.state === "connected") {
                healthState = "running"
                healthReason = undefined
                // IM04: Trigger history catch-up when a live WS reconnects
                // while the Host stayed running.
                if (status.reconnected) {
                  void getBus()
                    .recoverActiveConversationHistory({ adapterId: opts.id })
                    .catch((err: unknown) => {
                      loggers.network.warn("[lark] reconnect history recovery failed", {
                        id: opts.id,
                        error: err instanceof Error ? err.message : String(err),
                      })
                    })
                }
              } else if (status.state === "reconnecting") {
                healthState = "degraded"
                healthReason = status.reason ? `reconnecting:${status.reason}` : "reconnecting"
              }
            },
          })
          for await (const { envelope, callbackId, ingestAckId } of generator) {
            if (signal.aborted) break
            await runEnvelopeWithAckGate(envelope, callbackId, ingestAckId)
          }
          if (!stopCalled) {
            healthState = "down"
            healthReason = "no_data"
            loggers.network.warn("[lark] long-conn generator ended (no data, health=down)", {
              id: opts.id,
            })
          }
        } catch (err) {
          if (!stopCalled) {
            healthState = "degraded"
            healthReason = "transport_error"
            loggers.network.error("[lark] long-conn generator threw (health=degraded)", err, {
              id: opts.id,
            })
          }
        }
      })()
    } else {
      // webhook transport
      ;(async () => {
        try {
          const generator = startLarkWebhookTransport({
            adapterId: opts.id,
            signal,
            onCardCallback: ({ envelope, callbackId }) => {
              dispatchCardCallbackEnvelope(envelope, callbackId)
            },
          })
          for await (const { envelope, callbackId, ingestAckId } of generator) {
            if (signal.aborted) break
            await runEnvelopeWithAckGate(envelope, callbackId, ingestAckId)
          }
          if (!stopCalled) {
            healthState = "down"
            healthReason = "no_data"
          }
        } catch {
          if (!stopCalled) {
            healthState = "degraded"
            healthReason = "transport_error"
          }
        }
      })()
    }
  }

  async function stop(): Promise<void> {
    stopCalled = true
    getBus().unregisterInboundMediaEnricher?.(opts.id)
    abortController?.abort()
    abortController = null
    healthState = "down"
    healthReason = undefined
    uploadCache.clear()
  }

  function health(): AdapterHealth {
    return { state: healthState, reason: healthReason, lastActivityAt }
  }

  const ephemeral = createLarkEphemeral({
    request: (method, path, body, purpose) => doRequest(purpose, method, path, body),
    classifyError: larkOutboundError,
    sendAsUser: opts.sendAsUser,
  })

  async function deliverCardRequest(
    req: OutboundRequest,
    editMessageId?: string,
    credentialContext?: PersonalCredentialContext,
    sendOptions?: AdapterSendOptions
  ) {
    // Identity is a precondition for the whole outbound transaction. Check
    // before media upload so an expired user binding cannot upload bytes
    // under the bot and only then fail the user-authored message send.
    const creds = await resolveCredentials()
    const sendIdentity = !editMessageId
      ? await requireUserSendIdentity(creds, credentialContext)
      : undefined
    const assertSendIdentity = async () => {
      if (!sendIdentity) return
      const current = await connectorsLarkUserAuth({
        action: "snapshot",
        adapterId: opts.id,
        principal: sendIdentity.principal,
      })
      if (
        !current.configured ||
        !current.accessToken ||
        current.authorizationEpoch !== sendIdentity.authorizationEpoch
      ) {
        throw new LarkUserIdentityUnavailableError(
          "Lark send-as-user identity changed during media preparation"
        )
      }
    }
    const guardedMedia = async <T>(operation: () => Promise<T>): Promise<T> => {
      await assertSendIdentity()
      const result = await operation()
      await assertSendIdentity()
      return result
    }
    const hasTemplate = req.segments.some(
      (segment) => segment.type === "card" && isLarkResultTemplatePayload(segment.card.payload)
    )
    let botCreated = false
    const attempt = async (useFallback: boolean) => {
      const segments = req.segments.map((segment) => {
        if (segment.type !== "card" || !isLarkResultTemplatePayload(segment.card.payload))
          return segment
        const template = segment.card.payload
        return {
          ...segment,
          card: {
            ...segment.card,
            payload: useFallback ? template.fallback : { type: template.type, data: template.data },
          },
        }
      })
      // Upload pre-pass — Rust `connectors_lark_upload_*` commands surface
      // TAT invalidation as Error.message text; `withTatRefresh` detects
      // those by substring and retries with a fresh token.
      const resolvedSegments = await withTatRefresh(creds, "transport", () =>
        resolveLarkMediaKeys(segments, {
          getAccessToken:
            sendIdentity === undefined
              ? getTat
              : () => guardedMedia(() => getTenantToken(creds, "transport")),
          uploadFile:
            sendIdentity === undefined
              ? undefined
              : (args) => guardedMedia(() => connectorsLarkUploadFile(args)),
          uploadImage:
            sendIdentity === undefined
              ? undefined
              : (args) => guardedMedia(() => connectorsLarkUploadImage(args)),
          uploadCache,
        })
      )
      const batches = editMessageId
        ? [resolvedSegments]
        : partitionLarkDeliveryBatches(resolvedSegments)
      let primaryResponse: { data?: { message_id?: string; chat_id?: string } } | null = null
      for (let i = 0; i < batches.length; i += 1) {
        const batchSegments = batches[i]
        const partIdempotencyKey =
          i === 0 ? req.metadata.idempotencyKey : `${req.metadata.idempotencyKey}:part:${i}`
        const prepared: OutboundRequest = {
          ...req,
          segments: batchSegments,
          metadata: { ...req.metadata, idempotencyKey: partIdempotencyKey },
        }
        const call = editMessageId
          ? await serializeEditAsync(editMessageId, prepared, opts.id)
          : await serializeOutboundAsync(prepared, opts.id)
        const urlPath = call.url.replace(LARK_API_BASE, "")
        // Replies are the identity-bearing path — the owner's own replies go
        // out as them when opted in. Edits / deletes / reactions stay on the bot
        // identity (they act on bot-owned messages such as live-activity cards).
        const asUser = editMessageId ? undefined : sendIdentity
        // Only a new message the bot sent to a receive id lands where that id
        // points (a person's open id: the bot's single chat with them); a reply
        // lands in its parent's chat, and a user-sent one in the user's chat.
        if (i === 0) {
          botCreated = !asUser && urlPath.startsWith("/im/v1/messages?receive_id_type=")
        }
        const prior = sendOptions?.deliveredParts?.[i]
        if (prior) {
          if (i === 0) primaryResponse = { data: { message_id: prior.id, chat_id: prior.chatId } }
          continue
        }
        const resp = (await doRequest("transport", call.method, urlPath, call.payload, {
          ...(asUser ? { asUser } : {}),
          credentialContext,
        })) as {
          data?: { message_id?: string; chat_id?: string }
        } | null
        // An edit targets a message that exists; its response carries no id.
        if (!editMessageId) confirmedLarkMessageId(resp)
        if (i === 0) primaryResponse = resp
        if (batches.length > 1) {
          await sendOptions?.onPartDelivered?.({
            id: resp?.data?.message_id,
            chatId: resp?.data?.chat_id,
          })
        }
      }
      return primaryResponse
    }
    // Templates render one whole card; mixed A2UI/media replies must keep
    // their surrounding content using the built-in, composable result card.
    const landedChat = (response: Awaited<ReturnType<typeof attempt>>) =>
      botCreated && response?.data?.chat_id ? response.data.chat_id : undefined
    if (hasTemplate && req.segments.length > 1) {
      const response = await attempt(true)
      return {
        response,
        fallbackReason: "lark_result_template_mixed_content",
        landedChatId: landedChat(response),
      }
    }
    try {
      const response = await attempt(false)
      return { response, fallbackReason: undefined, landedChatId: landedChat(response) }
    } catch (err) {
      // 230099 confirms card creation was rejected. Never change content
      // after an ambiguous network/5xx result or an auth/rate-limit failure.
      if (
        !hasTemplate ||
        !(err instanceof LarkApiError) ||
        err.code !== 230099 ||
        err.status >= 500 ||
        err.status === 429
      )
        throw err
      const response = await attempt(true)
      return {
        response,
        fallbackReason: "lark_result_template_rejected",
        landedChatId: landedChat(response),
      }
    }
  }

  async function send(
    req: OutboundRequest,
    sendOptions?: AdapterSendOptions
  ): Promise<OutboundResult> {
    const identity = sendOptions?.executionIdentity
    const credentialContext: PersonalCredentialContext = identity
      ? {
          sessionId: identity.sessionId,
          executionRunId: identity.runId,
          delivery: true,
        }
      : sendOptions?.localAuthorization === LOCAL_PERSON_RUN
        ? { localAuthorization: LOCAL_PERSON_RUN }
        : { executionRunId: "" }

    try {
      if (req.metadata.larkEphemeral) {
        return await ephemeral.send(req, async () => {
          const creds = await resolveCredentials()
          const segments = req.segments.map((segment) => {
            if (segment.type !== "card" || !isLarkResultTemplatePayload(segment.card.payload))
              return segment
            return {
              ...segment,
              card: {
                ...segment.card,
                payload: { type: "template", data: segment.card.payload.data },
              },
            }
          })
          const resolvedSegments = await withTatRefresh(creds, "transport", () =>
            resolveLarkMediaKeys(segments, { getAccessToken: getTat, uploadCache })
          )
          const call = await serializeOutboundAsync({ ...req, segments: resolvedSegments }, opts.id)
          return call.payload.msg_type === "interactive" && typeof call.payload.content === "string"
            ? JSON.parse(call.payload.content)
            : null
        })
      }
      const {
        response: resp,
        fallbackReason,
        landedChatId,
      } = await deliverCardRequest(req, undefined, credentialContext, sendOptions)
      // Only a platform-issued ID can be used as an edit or reaction target.
      const messageId = resp?.data?.message_id
      // IM08: Outbound HTTP send succeeding proves nothing about inbound
      // transport liveness (long-conn WS or webhook ingress). Never promote
      // `starting` → `running` or stamp inbound `lastActivityAt` from `send()`.
      return {
        ok: true,
        ...(messageId ? { platformMessageId: messageId } : {}),
        ...(landedChatId ? { platformChatId: landedChatId } : {}),
        ...(fallbackReason
          ? {
              downgrades: [
                {
                  from: "card" as const,
                  to: "card" as const,
                  reason: fallbackReason,
                },
              ],
            }
          : {}),
      }
    } catch (err) {
      return { ok: false, error: larkOutboundError(err) }
    }
  }

  async function edit(messageId: string, patch: OutboundRequest): Promise<OutboundResult> {
    try {
      if (patch.metadata.larkEphemeral)
        return {
          ok: false,
          error: {
            code: "validation",
            message: "Private Lark cards cannot use normal message editing",
            retryable: false,
          },
        }
      const { fallbackReason } = await deliverCardRequest(patch, messageId)
      // An edit keeps the platform message id — echo it back so callers
      // (workflow send node with editTargetMessageId, runner audit) get the
      // same feedback shape as a fresh send.
      return {
        ok: true,
        platformMessageId: messageId,
        ...(fallbackReason
          ? {
              downgrades: [
                {
                  from: "card" as const,
                  to: "card" as const,
                  reason: fallbackReason,
                },
              ],
            }
          : {}),
      }
    } catch (err) {
      return { ok: false, error: larkOutboundError(err) }
    }
  }

  async function deleteMessage(messageId: string): Promise<void> {
    const call = serializeDelete(messageId)
    const urlPath = call.url.replace(LARK_API_BASE, "")
    await doRequest("transport", call.method, urlPath)
  }

  /**
   * Walk Lark's `/im/v1/messages` list with `page_token` cursor
   * pagination. Each raw message is wrapped in a synthetic
   * im.message.receive_v1 envelope and projected through the live event
   * parser so the consumer sees the same NormalizedInboundEvent shape.
   *
   * Order: newest first when only `before` (or nothing) bounds the walk, so a
   * capped result is the part closest to the boundary; oldest first from
   * `after`.
   *
   * Bounds:
   *   - per-page size = 50 (Lark default; max 50)
   *   - max pages    = `opts.historyMaxPages` ?? 20
   *   - `historyOpts.before` / `historyOpts.after` are forwarded as
   *     `end_time` / `start_time`. Lark expects epoch SECONDS; callers that
   *     pass epoch-milliseconds (any value > 10^12) are normalised, since a
   *     ms value would otherwise select an empty window in the year ~56000.
   *   - `historyOpts.max` further caps the total messages yielded.
   */
  function toEpochSeconds(value: string): string {
    const n = Number(value)
    if (!Number.isFinite(n)) return value
    return n > 1e12 ? String(Math.floor(n / 1000)) : value
  }

  /**
   * `end_time` is second-granular, so a millisecond boundary asks for the end
   * of its second and `lastMs` drops what lies after it. A boundary given in
   * seconds covers that whole second.
   */
  function historyUpperBound(before: number): { endTime: string; lastMs: number } {
    return before > 1e12
      ? { endTime: String(Math.floor(before / 1000) + 1), lastMs: before }
      : { endTime: String(before), lastMs: before * 1000 + 999 }
  }

  async function fetchHistoryPage(
    target: ConversationDeliveryTarget,
    cursor: PlatformHistoryCursor | undefined,
    pageOpts: { max: number }
  ): Promise<HistoryPage> {
    if (cursor && cursor.kind !== "timestamp") {
      throw new Error("Lark history requires a timestamp cursor; message ids are not timestamps")
    }
    const chatId = target.address.containerId
    const conversationKey = target.address.conversationKey
    const topicId = target.address.topicId
    const managedThread = topicId?.startsWith("om_") === true
    let threadId = topicId
    let rootItems: Array<Record<string, unknown>> | undefined
    const knownRoot = managedThread ? messageFacts.get(topicId!) : undefined
    if (knownRoot?.threadId && knownRoot.chatId === chatId) {
      threadId = knownRoot.threadId
    } else if (managedThread) {
      // Managed topics use the stable root message id locally. The history
      // API requires the platform's allocated omt_ id, obtainable from the root.
      const rootResponse = (await doRequest(
        "service-data",
        "GET",
        `/im/v1/messages/${encodeURIComponent(topicId!)}`
      )) as { data?: { items?: Array<Record<string, unknown>> } } | null
      const root = rootResponse?.data?.items?.find((item) => item.message_id === topicId)
      if (!root || root.chat_id !== chatId) {
        throw new Error("Lark thread root could not be verified in the requested chat")
      }
      threadId = typeof root.thread_id === "string" && root.thread_id ? root.thread_id : undefined
      // A newly created root can have no replies and no allocated thread yet.
      if (!threadId) rootItems = [root]
      else remember(messageFacts, topicId!, messageFactsIn(root)!)
    }
    const afterSeconds =
      cursor?.afterTimestamp === undefined
        ? undefined
        : Number(toEpochSeconds(String(cursor.afterTimestamp)))
    // A thread takes no time range, so walking up to `after` would pass all of
    // its history on every reconnect. Its catch-up walks back from the newest
    // message to `after` instead and answers as one page: the caller handles
    // messages oldest first, and cannot start until the oldest one is here.
    const threadCatchUp = topicId !== undefined && afterSeconds !== undefined
    const pageSize = threadCatchUp ? 50 : Math.max(1, Math.min(50, pageOpts.max))
    const params: Record<string, string> = {
      container_id_type: topicId ? "thread" : "chat",
      container_id: threadId ?? chatId,
      page_size: String(pageSize),
    }
    // Feishu rejects a new order within one page_token chain, and each cursor of
    // a chain repeats its bounds. A chat's catch-up keeps the ascending default
    // its persisted tokens were issued for.
    if (threadCatchUp || afterSeconds === undefined) params["sort_type"] = "ByCreateTimeDesc"
    // Lark does not support time ranges on thread containers. Filter the
    // returned items locally while retaining the platform pagination cursor.
    if (!topicId && cursor?.afterTimestamp !== undefined) {
      params["start_time"] = toEpochSeconds(String(cursor.afterTimestamp))
    }
    const upperBound =
      cursor?.beforeTimestamp !== undefined ? historyUpperBound(cursor.beforeTimestamp) : undefined
    if (!topicId && upperBound) params["end_time"] = upperBound.endTime

    const readPage = async (pageToken: string | undefined) => {
      const search = new URLSearchParams({
        ...params,
        ...(pageToken ? { page_token: pageToken } : {}),
      })
      const response = (await doRequest("service-data", "GET", `/im/v1/messages?${search}`)) as {
        data?: { items?: Array<Record<string, unknown>>; page_token?: string; has_more?: boolean }
      } | null
      const { items = [], page_token, has_more } = response?.data ?? {}
      return { items, nextToken: has_more && page_token ? page_token : undefined }
    }
    let nextToken: string | undefined
    let items = rootItems
    if (!items && threadCatchUp) {
      items = []
      const read = new Set<string>()
      do {
        if (nextToken) read.add(nextToken)
        const page = await readPage(nextToken)
        items.push(...page.items)
        const passed = page.items.some((item) => Number(item.create_time) / 1000 < afterSeconds)
        nextToken = passed ? undefined : page.nextToken
        if (nextToken && read.has(nextToken)) throw new Error("Repeated history cursor")
      } while (nextToken)
      items.reverse()
    } else if (!items) {
      ;({ items, nextToken } = await readPage(cursor?.pageToken))
    }

    const events: NormalizedInboundEvent[] = []
    const appId = await opts.appId()
    // When `/im/v1/messages` omits `chat_type` (standard Feishu behaviour) and
    // the caller target does not already prove `private` scope, lazily query
    // `GET /im/v1/chats/:id` once to learn whether an `oc_` chat is `p2p`.
    let inferredChatType: "p2p" | "group" | undefined
    const resolveMissingChatType = async (): Promise<"p2p" | "group"> => {
      if (inferredChatType) return inferredChatType
      if (
        target.address.scopeKind === "private" ||
        target.conversationRef.channelKind === "private" ||
        !chatId.startsWith("oc_")
      ) {
        inferredChatType = "p2p"
        return inferredChatType
      }
      const mode = await chatModeOf(chatId).catch(() => undefined)
      inferredChatType = mode === "p2p" ? "p2p" : "group"
      return inferredChatType
    }
    // `page_size` already honours `max`. Return every fetched item: `nextCursor`
    // continues after this page, so an item left out here is never seen again.
    for (const item of items) {
      // History items differ from live push events in TWO shapes (proven
      // against the real API): the type field is `msg_type` (live:
      // `message_type`) and the content JSON lives under `body.content`
      // (live: `content`). Normalise into the live shape so
      // `parseLarkEventEnvelope` → `buildSegments` sees real content
      // instead of silently yielding empty events. Recalled messages
      // ("This message was recalled") and system notices carry no
      // recoverable content — skip them.
      const raw = item as {
        message_id?: string
        chat_id?: string
        chat_type?: string
        tenant_key?: string
        msg_type?: string
        body?: { content?: string }
        mentions?: unknown
        create_time?: string
        thread_id?: string | null
        root_id?: string | null
        parent_id?: string | null
        deleted?: boolean
      }
      if (raw.deleted === true || raw.msg_type === "system") continue
      const resolvedChatType = raw.chat_type ?? (await resolveMissingChatType())
      const normalizedMessage = {
        message_id: raw.message_id ?? "",
        chat_id: raw.chat_id ?? chatId,
        chat_type: resolvedChatType,
        message_type: raw.msg_type ?? "",
        content: raw.body?.content ?? "",
        mentions: raw.mentions,
        create_time: raw.create_time,
        thread_id: raw.thread_id ?? null,
        root_id: raw.root_id ?? null,
        parent_id: raw.parent_id ?? null,
      }
      const envelope: LarkEventEnvelope = {
        schema: "2.0",
        header: {
          app_id: appId,
          tenant_key: raw.tenant_key,
          event_id: `hist:${raw.message_id ?? "?"}`,
          event_type: "im.message.receive_v1",
        },
        event: {
          sender: (item as { sender?: LarkEventEnvelope["event"]["sender"] }).sender,
          message: normalizedMessage as unknown as LarkEventEnvelope["event"]["message"],
        },
      }
      const event = parseLarkEventEnvelope(opts.id, opts.selfBotOpenId, envelope, {
        // Re-project private history through the same root-key rule as live
        // messages; the exact-key filter below excludes other threads.
        replyInThread:
          managedThread || (normalizedMessage.chat_type === "p2p" && opts.replyInThread !== false),
      })
      if (event?.conversationKey !== conversationKey) continue
      const createdMs = Number(raw.create_time)
      if (upperBound && createdMs > upperBound.lastMs) continue
      if (
        topicId &&
        (!Number.isFinite(createdMs) ||
          (afterSeconds !== undefined && createdMs / 1000 < afterSeconds))
      )
        continue
      events.push(event)
    }

    const nextCursor = nextToken
      ? {
          kind: "timestamp" as const,
          beforeTimestamp: cursor?.beforeTimestamp,
          afterTimestamp: cursor?.afterTimestamp,
          pageToken: nextToken,
        }
      : undefined
    return { events, nextCursor }
  }

  async function* fetchHistory(
    conversationKey: string,
    historyOpts: { before?: string; after?: string; max?: number }
  ): AsyncIterable<NormalizedInboundEvent> {
    // Compatibility surface for plugin/API callers. Runtime recovery uses
    // fetchHistoryPage with the persisted target directly. Reuse any persisted
    // target first so private/thread scope is preserved when Lark omits
    // `chat_type` from `/im/v1/messages`; otherwise verify `chat_mode` for
    // `oc_` chats so private chats are never misclassified as groups.
    const parsed = parseConversationKey(conversationKey)
    let target: ConversationDeliveryTarget | undefined
    try {
      const [{ getConnectorConversationState }, { findSessionByConversationKey }] =
        await Promise.all([
          import("@/lib/db/connector-conversation-state"),
          import("@/lib/connectors/session-bindings"),
        ])
      const state = await getConnectorConversationState(conversationKey).catch(() => undefined)
      if (
        state?.deliveryTarget &&
        state.deliveryTarget.address.conversationKey === conversationKey &&
        state.deliveryTarget.address.adapterId === opts.id
      ) {
        target = state.deliveryTarget
      } else {
        const session = await findSessionByConversationKey(conversationKey).catch(() => undefined)
        const persisted = session?.platformBinding?.deliveryTarget
        if (
          persisted &&
          persisted.address.conversationKey === conversationKey &&
          persisted.address.adapterId === opts.id
        ) {
          target = persisted
        }
      }
    } catch {
      // Pure unit environments without IndexedDB fall through to platform lookup.
    }
    if (!target) {
      const isPrivate = !parsed.remoteChatId.startsWith("oc_")
      target = {
        address: {
          conversationKey,
          platform: "lark",
          adapterId: opts.id,
          scopeKind: isPrivate ? "private" : parsed.threadId ? "thread" : "group",
          containerId: parsed.remoteChatId,
          ...(parsed.threadId ? { topicId: parsed.threadId } : {}),
        },
        conversationRef: {
          platform: "lark",
          adapterId: opts.id,
          channelId: parsed.remoteChatId,
          ...(isPrivate ? { channelKind: "private" as const } : {}),
          ...(parsed.threadId ? { threadTs: parsed.threadId } : {}),
        },
        refreshedAt: Date.now(),
      }
    }
    const maxPages = opts.historyMaxPages ?? 20
    const overallCap = historyOpts.max ?? Number.POSITIVE_INFINITY
    let cursor: PlatformHistoryCursor | undefined = {
      kind: "timestamp",
      beforeTimestamp: historyOpts.before ? Number(historyOpts.before) : undefined,
      afterTimestamp: historyOpts.after ? Number(historyOpts.after) : undefined,
    }
    let yielded = 0
    for (let pageIndex = 0; pageIndex < maxPages && yielded < overallCap; pageIndex++) {
      const page = await fetchHistoryPage(target, cursor, {
        max: 50,
      })
      for (const event of page.events) {
        if (yielded >= overallCap) return
        yielded++
        yield event
      }
      if (!page.nextCursor) return
      cursor = page.nextCursor
    }
  }

  // No setTyping: Lark has no typing indicator for bots. The adapter
  // contract treats an ABSENT method as "unsupported" (matching `typing`
  // not being declared in LARK_CAPS) — a silent no-op would instead tell
  // callers the indicator was set.

  async function refreshCredentials(): Promise<void> {
    // All token resolvers call fresh on each request; cache handles the rest.
  }

  // Presence (system status badge + pin). Status-id persistence rides the adapter
  // row's `presenceState` JSON column via lazy imports so the Dexie graph
  // stays out of the adapter's eager bundle.
  const presence = createLarkPresence({
    adapterId: opts.id,
    request: (method, urlPath, body) => doRequest("service-data", method, urlPath, body),
    getStatusId: async () => {
      const { getAdapterInstance } = await import("@/lib/db/adapter-instances")
      const row = await getAdapterInstance(opts.id)
      return row?.presenceState?.platformStatusId
    },
    setStatusId: async (id) => {
      const { getAdapterInstance, updateAdapterInstance } =
        await import("@/lib/db/adapter-instances")
      const row = await getAdapterInstance(opts.id)
      await updateAdapterInstance(opts.id, {
        presenceState: { ...row?.presenceState, platformStatusId: id },
      })
    },
  })

  async function addReaction(messageId: string, emojiType: string): Promise<ReactionRef> {
    const call = serializeReaction(messageId, emojiType)
    const urlPath = call.url.replace(LARK_API_BASE, "")
    // Surface the platform reaction_id so callers can later `removeReaction`
    // exactly this reaction (Lark keys removals by reaction_id, not emoji).
    const resp = (await doRequest("transport", call.method, urlPath, call.payload)) as {
      data?: { reaction_id?: string }
    } | null
    return { ...(resp?.data?.reaction_id ? { reactionId: resp.data.reaction_id } : {}) }
  }

  async function removeReaction(messageId: string, reactionId: string): Promise<void> {
    const call = serializeRemoveReaction(messageId, reactionId)
    const urlPath = call.url.replace(LARK_API_BASE, "")
    await doRequest("transport", call.method, urlPath, call.payload)
  }

  /**
   * Forward a single message, or merge-forward several as one card, to another
   * conversation. `input.target` is a conversation key
   * (`lark:adapterId:channelId[:threadId]`) or a bare Lark receive id
   * (`oc_...`, `ou_...`, `on_...`, `omt_...`). Thread targets must resolve to a
   * verified `omt_...` thread id and never fall back to the parent chat (IM01).
   */
  async function forwardMessage(input: ForwardMessageInput): Promise<OutboundResult> {
    try {
      const trimmedTarget = input.target.trim()
      if (!trimmedTarget) {
        return {
          ok: false,
          error: {
            code: "validation",
            message: "forwardMessage requires a non-empty target",
            retryable: false,
          },
        }
      }
      const ids = (input.messageIds ?? []).filter(Boolean)
      const singleId = input.messageId ?? ids[0]
      // Guard the degenerate call: with neither messageId nor messageIds the
      // old code built POST /im/v1/messages//forward (guaranteed 4xx after a
      // pointless network round-trip).
      if (!singleId && ids.length === 0) {
        return {
          ok: false,
          error: {
            code: "validation",
            message: "forwardMessage requires messageId or a non-empty messageIds",
            retryable: false,
          },
        }
      }

      let receiveIdType: string
      let receiveId: string
      if (trimmedTarget.includes(":")) {
        const parsed = parseConversationKey(trimmedTarget)
        if (parsed.platform !== "lark" || parsed.adapterId !== opts.id || !parsed.remoteChatId) {
          return {
            ok: false,
            error: {
              code: "validation",
              message: `forwardMessage target '${input.target}' does not match Lark adapter '${opts.id}'`,
              retryable: false,
            },
          }
        }
        if (parsed.threadId) {
          if (parsed.threadId.startsWith("omt_")) {
            receiveIdType = "thread_id"
            receiveId = parsed.threadId
          } else if (parsed.threadId.startsWith("om_")) {
            // Managed/private threads use the root message id locally; resolve
            // its platform-allocated `omt_` thread id and verify chat ownership.
            const rootResponse = (await doRequest(
              "service-data",
              "GET",
              `/im/v1/messages/${encodeURIComponent(parsed.threadId)}`
            )) as {
              data?: {
                items?: Array<{ message_id?: string; chat_id?: string; thread_id?: string }>
              }
            } | null
            const root = rootResponse?.data?.items?.find(
              (item) => item.message_id === parsed.threadId
            )
            if (
              !root ||
              root.chat_id !== parsed.remoteChatId ||
              typeof root.thread_id !== "string" ||
              !root.thread_id.startsWith("omt_")
            ) {
              return {
                ok: false,
                error: {
                  code: "validation",
                  message: `Cannot forward into Lark thread '${parsed.threadId}': target has no verifiable thread_id in chat '${parsed.remoteChatId}'`,
                  retryable: false,
                },
              }
            }
            receiveIdType = "thread_id"
            receiveId = root.thread_id
          } else {
            return {
              ok: false,
              error: {
                code: "validation",
                message: `Cannot forward into unsupported Lark thread id '${parsed.threadId}'`,
                retryable: false,
              },
            }
          }
        } else {
          ;({ receiveIdType, receiveId } = sniffReceiveId(parsed.remoteChatId))
        }
      } else {
        if (trimmedTarget.startsWith("om_") && !trimmedTarget.startsWith("omt_")) {
          return {
            ok: false,
            error: {
              code: "validation",
              message: `Cannot forward to raw Lark message id '${trimmedTarget}'; use a chat_id, open_id, or thread_id (omt_...)`,
              retryable: false,
            },
          }
        }
        ;({ receiveIdType, receiveId } = sniffReceiveId(trimmedTarget))
      }

      const call =
        ids.length > 1
          ? serializeMergeForward(ids, receiveIdType, receiveId)
          : serializeForward(singleId ?? "", receiveIdType, receiveId)
      const urlPath = call.url.replace(LARK_API_BASE, "")
      const resp = await doRequest("transport", call.method, urlPath, call.payload)
      return { ok: true, platformMessageId: confirmedLarkMessageId(resp) }
    } catch (err) {
      return { ok: false, error: larkOutboundError(err) }
    }
  }

  /**
   * Escalate an already-sent message to `userIds` (open_ids) via an urgent
   * notification channel. Requires the elevated `im:message.urgent*` scope — a
   * bot without it throws a Lark scope error, which the caller surfaces.
   */
  async function sendUrgent(
    messageId: string,
    userIds: string[],
    via: UrgentChannel = "app"
  ): Promise<void> {
    const call = serializeUrgent(messageId, userIds, via)
    const urlPath = call.url.replace(LARK_API_BASE, "")
    await doRequest("transport", call.method, urlPath, call.payload)
  }

  /**
   * Where a reply to or an edit of `messageId` lands (ADR-0239). Lark's reply
   * and edit endpoints are keyed by the message id alone, so the message's
   * own chat decides: read it (`GET /im/v1/messages/:id`, as message import
   * does) and compare it with the reference's chat.
   *
   * A reference that names a person (`ou_`: a conversation bootstrapped by
   * open id) has no chat id; its messages go to the bot's single chat with
   * that person, and the bot has one with each. A message is placed there
   * when its chat is one the host's sends to the person landed in
   * (`evidence.landedChatIds`, from the send responses' `chat_id`), or when
   * its chat is a single chat (`chat_mode: "p2p"`, `GET /im/v1/chats/:id`)
   * whose person is this one: the message's sender, or else whoever wrote in
   * the chat (its history). Another person's single chat, or a group, is
   * elsewhere. Every lookup is the bot's own, so a chat it reads is one it
   * is in; no person's authorization is borrowed to place a message.
   *
   * When Lark will not show the bot the message although the bot may be in
   * its chat (the app lacks `im:message.group_msg`, needed to read a group
   * message that does not mention the bot, or the message is hidden from
   * the bot), the route is unknown and the gap is logged once. Any other
   * refusal is final too: the bot is not in the message's chat or the
   * message was deleted, so Lark would refuse the reply or edit as well.
   *
   * A message never changes chat, so lookups are cached. A failure Lark
   * would let a send retry (network, 5xx, rate limit) throws, so the host
   * places the message again before it sends; any other answer is final.
   */
  const LOOKUP_CACHE_LIMIT = 512
  interface MessageFacts {
    chatId: string
    senderOpenId?: string
    threadId?: string
    rootId?: string
  }
  const messageFacts = new Map<string, MessageFacts>()
  const chatModes = new Map<string, string>()
  function remember<V>(cache: Map<string, V>, key: string, value: V): V {
    if (cache.size >= LOOKUP_CACHE_LIMIT) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
    return value
  }
  /** `undefined` when Lark gives a final no; throws when it could not be asked. */
  async function lookup<T>(
    path: string,
    read: (resp: unknown) => T | undefined
  ): Promise<T | undefined> {
    try {
      return read(await doRequest("service-data", "GET", path))
    } catch (err) {
      if (larkOutboundError(err).retryable) throw err
      if (hiddenFromBot(err)) noteHiddenFromBot(err)
      return undefined
    }
  }
  /** Lark refused the bot a read the app's scopes or the message hide from it. */
  function hiddenFromBot(err: unknown): err is LarkApiError {
    return (
      err instanceof LarkApiError &&
      (err.status === 403 ||
        (err.code !== null &&
          (LARK_HIDDEN_MESSAGE_CODES.has(err.code) || LARK_PERMISSION_CODES.has(err.code))))
    )
  }
  let hiddenFromBotNoted = false
  function noteHiddenFromBot(err: LarkApiError) {
    if (hiddenFromBotNoted) return
    hiddenFromBotNoted = true
    loggers.network.warn(
      "[lark] the bot cannot read a message a plugin replies to or edits; grant the app im:message.group_msg so the host can place it",
      { id: opts.id, code: err.code }
    )
  }
  function messageFactsIn(raw: Record<string, unknown> | undefined): MessageFacts | undefined {
    const item = raw as
      | {
          chat_id?: string
          thread_id?: string | null
          root_id?: string | null
          sender?: { id?: string; id_type?: string }
        }
      | undefined
    if (!item?.chat_id) return undefined
    return {
      chatId: item.chat_id,
      ...(item.sender?.id_type === "open_id" && item.sender.id
        ? { senderOpenId: item.sender.id }
        : {}),
      ...(typeof item.thread_id === "string" && item.thread_id ? { threadId: item.thread_id } : {}),
      ...(typeof item.root_id === "string" && item.root_id ? { rootId: item.root_id } : {}),
    }
  }
  async function messageFactsOf(messageId: string) {
    const cached = messageFacts.get(messageId)
    if (cached) return cached
    const found = await lookup(`/im/v1/messages/${encodeURIComponent(messageId)}`, (resp) => {
      const item = (resp as { data?: { items?: Array<Record<string, unknown>> } } | null)?.data
        ?.items?.[0]
      return item?.message_id === messageId ? messageFactsIn(item) : undefined
    })
    return found ? remember(messageFacts, messageId, found) : undefined
  }
  async function chatModeOf(chatId: string) {
    const cached = chatModes.get(chatId)
    if (cached) return cached
    const mode = await lookup(`/im/v1/chats/${encodeURIComponent(chatId)}`, (resp) => {
      const value = (resp as { data?: { chat_mode?: unknown } } | null)?.data?.chat_mode
      return typeof value === "string" && value ? value : undefined
    })
    return mode ? remember(chatModes, chatId, mode) : undefined
  }
  /**
   * The person of a single chat: its only non-bot member, read from who
   * wrote there (`GET /im/v1/messages`, newest first, a few pages).
   */
  const P2P_HISTORY_PAGES = 5
  const chatPeople = new Map<string, string>()
  async function p2pPersonOf(chatId: string) {
    const cached = chatPeople.get(chatId)
    if (cached) return cached
    let pageToken: string | undefined
    for (let page = 0; page < P2P_HISTORY_PAGES; page++) {
      const cursor = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""
      const found = await lookup(
        `/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(chatId)}&sort_type=ByCreateTimeDesc&page_size=50${cursor}`,
        (resp) => {
          const data = (
            resp as {
              data?: {
                items?: Array<{ sender?: { id?: string; id_type?: string; sender_type?: string } }>
                has_more?: boolean
                page_token?: string
              }
            } | null
          )?.data
          const writer = data?.items?.find(
            (item) =>
              item.sender?.sender_type === "user" &&
              item.sender.id_type === "open_id" &&
              item.sender.id
          )?.sender?.id
          return { writer, next: data?.has_more ? data.page_token : undefined }
        }
      )
      if (found?.writer) return remember(chatPeople, chatId, found.writer)
      pageToken = found?.next
      if (!pageToken) return undefined
    }
    return undefined
  }
  async function matchesRequestedThread(
    messageId: string,
    facts: { chatId: string; threadId?: string; rootId?: string },
    refThread: string
  ): Promise<MessageRoute> {
    if (refThread.startsWith("omt_")) {
      return facts.threadId === refThread ? "within" : "elsewhere"
    }
    if (refThread.startsWith("om_")) {
      if (messageId === refThread || facts.rootId === refThread) return "within"
      if (facts.threadId) {
        const rootFacts = await messageFactsOf(refThread)
        if (
          rootFacts &&
          rootFacts.chatId === facts.chatId &&
          rootFacts.threadId === facts.threadId
        ) {
          return "within"
        }
      }
      return "elsewhere"
    }
    return "elsewhere"
  }

  async function messageRoute(
    messageId: string,
    _use: "reply" | "edit",
    conversationRef: ConversationReference,
    evidence?: MessageRouteEvidence
  ): Promise<MessageRoute> {
    const refRecord = conversationRef as Record<string, unknown>
    const refChat = String(refRecord["channelId"] ?? "")
    const refThread =
      typeof refRecord["threadTs"] === "string" && refRecord["threadTs"].trim()
        ? refRecord["threadTs"].trim()
        : undefined
    const person = refChat.startsWith("ou_") ? refChat : undefined
    if (!messageId || (!refChat.startsWith("oc_") && !person)) return "unknown"
    const facts = await messageFactsOf(messageId)
    if (!facts) return "unknown"
    if (!person) {
      if (facts.chatId !== refChat) return "elsewhere"
      return refThread ? matchesRequestedThread(messageId, facts, refThread) : "within"
    }
    // The bot's sends to the person landed in their single chat, and the bot
    // has one single chat with each person.
    const landed = evidence?.landedChatIds ?? []
    if (landed.includes(facts.chatId)) {
      return refThread ? matchesRequestedThread(messageId, facts, refThread) : "within"
    }
    const mode = await chatModeOf(facts.chatId)
    if (!mode) return "unknown"
    // A group or topic chat is never the bot's single chat with the person.
    if (mode !== "p2p") return "elsewhere"
    if (landed.length > 0) return "elsewhere"
    // A single chat holds the bot and one person: whoever wrote there.
    if (facts.senderOpenId) {
      if (facts.senderOpenId !== person) return "elsewhere"
      return refThread ? matchesRequestedThread(messageId, facts, refThread) : "within"
    }
    const chatPerson = await p2pPersonOf(facts.chatId)
    if (!chatPerson) return "unknown"
    if (chatPerson !== person) return "elsewhere"
    return refThread ? matchesRequestedThread(messageId, facts, refThread) : "within"
  }

  /**
   * Query who has read a message (feedback). Bot needs `im:message` readonly.
   * Walks the `page_token` cursor until exhausted (capped at
   * READ_RECEIPT_MAX_PAGES pages of 50); `hasMore` is true only when the cap
   * cut the walk short.
   */
  const READ_RECEIPT_MAX_PAGES = 10
  async function getReadReceipt(messageId: string): Promise<ReadReceipt> {
    const readers: ReadReceipt["readers"] = []
    let pageToken: string | undefined
    let hasMore = false
    for (let page = 0; page < READ_RECEIPT_MAX_PAGES; page++) {
      const cursor = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""
      const resp = (await doRequest(
        "service-data",
        "GET",
        `/im/v1/messages/${encodeURIComponent(messageId)}/read_users?user_id_type=open_id&page_size=50${cursor}`
      )) as {
        data?: {
          items?: Array<{ user_id?: string; timestamp?: string }>
          has_more?: boolean
          page_token?: string
        }
      } | null
      const items = resp?.data?.items ?? []
      for (const it of items) {
        const userId = String(it.user_id ?? "")
        if (userId.length === 0) continue
        readers.push({ userId, ...(it.timestamp ? { readAt: Number(it.timestamp) } : {}) })
      }
      hasMore = resp?.data?.has_more === true
      pageToken = resp?.data?.page_token
      if (!hasMore || !pageToken) break
    }
    return { readers, hasMore: hasMore && !!pageToken }
  }

  // Multi-bot chat management: five optional PlatformAdapter methods,
  // paired with the `chat.create` / `chat.members` / `chat.update` /
  // `contact.resolve` flags declared in LARK_CAPS.
  const chatMgmt = createLarkChatManagement(opts.id, resolveCredentials)

  const adapter: PlatformAdapter & { addReaction?: typeof addReaction } = {
    get meta() {
      return {
        type: "lark" as const,
        displayName: opts.displayName,
        version: "0.1.0",
        capabilities: opts.sendAsUser
          ? LARK_CAPS.filter((capability) => capability !== "send.ephemeral")
          : LARK_CAPS,
        transportModes: [opts.transport === "long-connection" ? "gateway" : "webhook"] as const,
        configSchema: LARK_CONFIG_SCHEMA,
      }
    },
    id: opts.id,
    runPresentation: createLarkRunPresentationDriver(
      (method, path, body) => doRequest("transport", method, path, body),
      {
        statusReactions: true,
        webEntryBaseUrl: opts.webEntryBaseUrl,
        cot: true,
        uploadImage: async (sourceUrl) => {
          const accessToken = await getTat("transport")
          return connectorsLarkUploadImage({ accessToken, sourceUrl })
        },
        presentation: opts.cardPresentation,
      }
    ),
    runtimeCapabilities: builtInConnectorRuntimeCapabilities("lark"),
    historyCursorKind: "timestamp",
    start,
    stop,
    health,
    resolvePersonalAudience: async (conversationKey) => {
      const key = parseConversationKey(conversationKey)
      if (key.adapterId !== opts.id || key.platform !== "lark")
        return { kind: "unknown", label: "mismatched Lark conversation" }
      if (/^ou_[A-Za-z0-9_-]+$/.test(key.remoteChatId))
        return {
          kind: "person",
          person: {
            kind: "platform",
            platform: "lark",
            adapterId: opts.id,
            remoteUserId: key.remoteChatId,
          },
        }
      const mode = await chatModeOf(key.remoteChatId)
      if (mode === "group") return { kind: "group" }
      if (mode === "p2p") {
        const peer = await p2pPersonOf(key.remoteChatId)
        if (peer)
          return {
            kind: "person",
            person: { kind: "platform", platform: "lark", adapterId: opts.id, remoteUserId: peer },
          }
      }
      return { kind: "unknown", label: "unresolved Lark chat" }
    },
    send,
    edit,
    delete: deleteMessage,
    fetchHistory,
    fetchHistoryPage,
    refreshCredentials,
    setPresenceStatus: presence.setPresenceStatus,
    pinMessage: presence.pinMessage,
    unpinMessage: presence.unpinMessage,
    createChat: chatMgmt.createChat,
    addChatMembers: chatMgmt.addChatMembers,
    removeChatMembers: chatMgmt.removeChatMembers,
    updateChat: chatMgmt.updateChat,
    resolveContacts: chatMgmt.resolveContacts,
    readRoomMembers: chatMgmt.readRoomMembers,
    a2uiCapability: () => LARK_A2UI_CAPABILITY,
    platformSkillCapabilities: () => {
      // Lazy ESM import via the synchronous bundler entry. The runtime
      // installer awaits `whenBuiltInSkillsRegistered()` before it asks, so
      // the Lark families and their lark-cli gate are loaded;
      // `summariseSkillCapabilities` just walks the registry — zero I/O,
      // safe in adapter start.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("@/lib/skills/built-in")
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { summariseSkillCapabilities } = require("@/lib/skills/built-in/manifest") as {
        summariseSkillCapabilities: typeof import("@/lib/skills/built-in/manifest").summariseSkillCapabilities
      }
      return summariseSkillCapabilities("lark")
    },
    addReaction,
    removeReaction,
    forwardMessage,
    sendUrgent,
    messageRoute,
    deleteEphemeralCard: ephemeral.delete,
    getReadReceipt,
  }

  return adapter
}
