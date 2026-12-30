/**
 * OneBot adapter factory — assembles parse + serialize + capability +
 * transport into a PlatformAdapter.
 *
 * Transport (selected per instance via `transportMode`):
 *   - reverse-ws: the OneBot client (NapCat/Lagrange/LLOneBot) connects TO us;
 *     the Rust axum server accepts the WS upgrade on `/ws/onebot/:adapter_id`
 *     and bridges it through Tauri events.
 *   - forward-ws: cognia dials a NapCat WS server (`forwardWsUrl`, e.g.
 *     `ws://host:3001`) as a client via the generic Rust WS client.
 * Both carry the identical event stream + echo-matched RPC, so the parse /
 * serialise layers below are transport-agnostic.
 *
 * Outbound: routes through `transport.send` (echo-matched RPC), using the v11
 * or v12 serialiser based on the cached variant from the first inbound event.
 *
 * Edit / typing: not implemented — OneBot has neither API. The methods are
 * left absent (not stubbed) because callers feature-detect them: the outbound
 * runner falls back to send() only when `edit` is missing, and the run
 * presentation picks card-edit whenever `edit` exists.
 * Delete: uses delete_msg (v11) / delete_message (v12).
 */

import type {
  PlatformAdapter,
  AdapterContext,
  AdapterHealth,
  AdapterHealthState,
  AdapterSendOptions,
  ForwardMessageInput,
  ReactionRef,
} from "@cognia/plugin-contract/types/connectors/adapter"
import type {
  OutboundRequest,
  OutboundResult,
} from "@cognia/plugin-contract/types/connectors/outbound"
import { builtInConnectorRuntimeCapabilities } from "@cognia/plugin-contract/types/connectors/runtime-capability"
import { conversationBoundRoute } from "@/lib/connectors/adapters/_shared/message-route"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { ONEBOT_A2UI_CAPABILITY, ONEBOT_CAPS } from "./capability"
import { readOneBotRoomMembers } from "./room-members"
import { parseOneBotEvent, clearVariantCache } from "./parse"
import { parseV11HistoryMessage, type OneBotV11Event } from "./v11"
import {
  serializeOutboundV11,
  serializeOutboundV12,
  uploadOutboundV12Media,
  serializeDeleteV11,
  serializeDeleteV12,
  serializeGetGroupMsgHistoryV11,
  serializeGetFriendMsgHistoryV11,
  serializeSetMsgEmojiLike,
  serializeGetLoginInfoV11,
  serializeGetLoginInfoV12,
  serializeSendForwardMsgV11,
  OneBotUnsupportedError,
  OneBotValidationError,
  type SerializedOneBotCall,
} from "./serialize"
import { resolveForwardContent } from "./inbound-forward"
import { resolveReplySnippet } from "./inbound-reply"
import { createReverseWsTransport } from "./transport-reverse-ws"
import { createForwardWsTransport } from "./transport-forward-ws"
import {
  assertOneBotSuccess,
  oneBotMessageId,
  OneBotRpcError,
  type OneBotTransport,
} from "./transport"
import { enrichOneBotInboundMedia } from "./inbound-media"
import { createArrivalOrder, handOver } from "@/lib/connectors/adapters/_shared/hand-over"
import { deliveredParts } from "@/lib/connectors/adapters/_shared/delivered-parts"
import { sentMessages } from "@/lib/connectors/adapters/_shared/sent-messages"
import { getBus } from "@/lib/connectors/bus"
import { gateInboundEvent } from "@/lib/connectors/at-gate"
import { captureDatabaseScope } from "@/lib/db/schema"
import { HistoryUnsupportedError } from "@/lib/connectors/history-support"

/** OneBot v11's answer to an action the server does not have. */
const UNKNOWN_ACTION_RETCODE = 1404

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OneBotAdapterOptions {
  id: string
  displayName: string
  /** Bot's QQ UIN (the account number). */
  selfBotUin: string
  /** Resolves the bearer token from the keyring on each check (optional). */
  bearerToken?: () => Promise<string>
  /** Hint for documentation display only. */
  expectedClient?: "napcat" | "lagrange" | "llonebot"
  /**
   * Connection direction. `reverse-ws` (default): NapCat dials cognia.
   * `forward-ws`: cognia dials the NapCat WS server at `forwardWsUrl`.
   */
  transportMode?: "reverse-ws" | "forward-ws"
  /** NapCat WS server URL — required when `transportMode === "forward-ws"`. */
  forwardWsUrl?: string
  /** Override the forward-WS reconnect backoff base ms (tests only). */
  _backoffBaseMs?: number
}

const ONEBOT_CONFIG_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  required: ["selfBotUin"],
  properties: {
    selfBotUin: { type: "string", title: "Bot UIN (QQ number)" },
    bearerToken: { type: "string", title: "Bearer Token (optional)" },
    expectedClient: {
      type: "string",
      enum: ["napcat", "lagrange", "llonebot", "other"],
      title: "Expected Client",
    },
    forwardWsUrl: { type: "string", title: "Forward-WS URL (ws://host:3001)" },
  },
  additionalProperties: false,
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** Which chat a raw event belongs to, before anything is parsed. */
function chatOfRawEvent(rawEvent: unknown): string {
  const { group_id, guild_id, channel_id, user_id } = (rawEvent ?? {}) as Record<string, unknown>
  return group_id !== undefined || channel_id !== undefined
    ? ["group", guild_id, channel_id, group_id].join(":")
    : `user:${String(user_id)}`
}

export function createOneBotAdapter(opts: OneBotAdapterOptions): PlatformAdapter {
  let healthState: AdapterHealthState = "starting"
  let healthReason: string | undefined = undefined
  let lastActivityAt: number | undefined = undefined
  let stopCalled = false
  let currentVariant: "v11" | "v12" | null = null
  let upstreamImpl: string | undefined
  let upstreamProbe: Promise<void> | undefined
  let supportedActions: Promise<Set<string>> | undefined
  let currentSelf: SerializedOneBotCall["self"]
  let lifecycle = 0

  async function getSupportedV12Actions(): Promise<Set<string>> {
    if (!supportedActions) {
      supportedActions = transport
        .send({
          action: "get_supported_actions",
          params: {},
          echo: `${opts.id}:actions:${Date.now()}`,
        })
        .then((response) => {
          if (
            response.status !== "ok" ||
            response.retcode !== 0 ||
            !Array.isArray(response.data) ||
            !response.data.every((action) => typeof action === "string")
          )
            throw new Error("OneBot 12 get_supported_actions failed")
          return new Set(response.data as string[])
        })
        .catch((error) => {
          supportedActions = undefined
          throw error
        })
    }
    return supportedActions
  }

  // Pick the transport. Forward-WS needs a URL; a forward-ws row missing one is
  // misconfigured, so we fall back to the safe reverse-WS default.
  const useForwardWs = opts.transportMode === "forward-ws" && !!opts.forwardWsUrl
  const transport: OneBotTransport = useForwardWs
    ? createForwardWsTransport({
        adapterId: opts.id,
        url: opts.forwardWsUrl!,
        token: opts.bearerToken,
        _backoffBaseMs: opts._backoffBaseMs,
      })
    : createReverseWsTransport(opts.id)

  function getVariant(): "v11" | "v12" {
    return currentVariant ?? "v11"
  }

  /**
   * Probe upstream impl (NapCat / Lagrange / LLOneBot) via the OneBot
   * `get_version_info` action — added at ADR-0009 v41 / A5. Result is
   * persisted on `AdapterInstanceRow.implMetadata` (schema v41) so the
   * mapper layer can choose NapCat-only extension paths (markdown card
   * buttons, file upload, emoji like) and the capability matrix view
   * can show what the upstream supports.
   *
   * Best-effort: a probe failure (timeout, unsupported action, missing
   * impl field) MUST NOT block startup. We simply leave `implMetadata`
   * unset and the mapper falls back to the standards-only path.
   *
   * Returns whether `get_version_info` itself succeeded — it is a OneBot v11
   * standard action, so the outcome doubles as the variant hint for
   * `probeIdentity` when no inbound event has revealed the variant yet.
   */
  async function probeUpstreamImpl(active: () => boolean): Promise<boolean> {
    try {
      const resp = await transport.send({
        action: "get_version_info",
        params: {},
        echo: `${opts.id}:probe:${Date.now()}`,
      })
      if (!active() || resp.status !== "ok" || resp.retcode !== 0) return false
      if (!resp.data || typeof resp.data !== "object") return true
      const data = resp.data as Record<string, unknown>
      const rawImpl = typeof data["app_name"] === "string" ? (data["app_name"] as string) : ""
      const version = typeof data["app_version"] === "string" ? (data["app_version"] as string) : ""
      // Normalise the impl name. NapCat reports "NapCat.Onebot"; Lagrange
      // reports "Lagrange.Core" or "Lagrange.OneBot"; LLOneBot reports
      // "LLOneBot". We lowercase + strip everything from the first
      // non-alphanumeric so the mapper can do `if (impl === "napcat")`.
      const impl =
        rawImpl
          .toLowerCase()
          .split(/[.\-_:\s]/)[0]
          ?.replace(/[^a-z0-9]/g, "") || "unknown"
      upstreamImpl = impl

      // Capability features advertised by extensions of the OneBot spec
      // — `markdown-card` is what NapCat calls its QQ markdown card
      // protocol; `upload_group_file` and `set_msg_emoji_like` are the
      // action endpoints we feature-test for. Lagrange ships subset.
      const features: string[] = []
      if (impl === "napcat") {
        features.push("markdown-card", "upload_group_file", "set_msg_emoji_like")
      } else if (impl === "lagrange") {
        // Lagrange supports the file upload action; markdown cards are
        // hit-or-miss across versions so we leave the flag off until
        // B5 introduces an explicit behaviour probe. set_msg_emoji_like is
        // also off — no evidence Lagrange implements it.
        features.push("upload_group_file")
      } else if (impl === "llonebot") {
        // LLOneBot originated the set_msg_emoji_like action (NapCat adopted
        // it), so reactions are safe to advertise there too.
        features.push("set_msg_emoji_like")
      } else if (impl === "snowluma") {
        // SnowLuma v2.2.0 implements these actions, but not NapCat markdown cards.
        features.push("upload_group_file", "upload_private_file", "set_msg_emoji_like")
      }

      try {
        const { updateAdapterInstance } = await import("@/lib/db/adapter-instances")
        if (!active()) return false
        await updateAdapterInstance(opts.id, {
          implMetadata: { impl, version, features, protocol: "v11" },
        })
      } catch {
        // Adapter row may not exist in the test harness or during a fresh
        // first start — non-fatal.
      }
      return true
    } catch {
      // Probe failed — leave implMetadata untouched.
      return false
    }
  }

  /**
   * Probe the bot's own identity via `get_login_info` (v11) / `get_self_info`
   * (v12) on connect and persist it into `AdapterInstanceRow.lastWhoamiResult`
   * — the same field every other platform's identity probe writes (Telegram
   * getMe / Slack auth.test / Lark bot/v3/info). The generic whoami panel then
   * renders the connected bot's nickname + UIN without any operator action.
   *
   * Unlike the HTTP-based probes, OneBot identity is only reachable over the
   * live WS transport, so this rides the same open-handshake path as
   * `probeUpstreamImpl` rather than a Settings-page button.
   *
   * Best-effort: any failure leaves the prior whoami snapshot untouched.
   * When the reported `user_id` disagrees with the operator-entered
   * `selfBotUin`, we log a warning so the mismatch is visible in logs; the
   * panel surfaces it visually.
   */
  /** One identity RPC for the given variant; null on any failure/empty id. */
  async function fetchIdentityData(
    variant: "v11" | "v12"
  ): Promise<Record<string, unknown> | null> {
    try {
      const call =
        variant === "v12" ? serializeGetLoginInfoV12(currentSelf) : serializeGetLoginInfoV11()
      const resp = await transport.send(call)
      if (resp.status !== "ok" || resp.retcode !== 0 || !resp.data || typeof resp.data !== "object")
        return null
      const data = resp.data as Record<string, unknown>
      const userId = data["user_id"]
      if (userId === undefined || userId === null || userId === "") return null
      return data
    } catch {
      return null
    }
  }

  async function probeIdentity(
    ctx: AdapterContext,
    versionInfoOk: boolean,
    active: () => boolean
  ): Promise<void> {
    // Variant choice: on a fresh connect no inbound event has revealed the
    // variant yet, and blindly defaulting to v11 sends `get_login_info` to a
    // v12 upstream (invalid action → whoami stays empty forever). Instead we
    // use the `get_version_info` outcome that just ran as the hint (v11
    // standard action: success ⇒ v11, failure ⇒ likely v12), and if the
    // hinted probe still yields nothing we retry ONCE with the other
    // variant's action.
    const known = currentVariant
    const first: "v11" | "v12" = known ?? (versionInfoOk ? "v11" : "v12")
    let detected = first
    let data = await fetchIdentityData(detected)
    if (active() && data === null && known === null) {
      detected = first === "v11" ? "v12" : "v11"
      data = await fetchIdentityData(detected)
    }
    if (!active() || data === null) return // best-effort: leave lastWhoamiResult untouched
    currentVariant = detected
    if (detected === "v12") {
      try {
        const features = Array.from(await getSupportedV12Actions())
        const { getAdapterInstance, updateAdapterInstance } =
          await import("@/lib/db/adapter-instances")
        const row = await getAdapterInstance(opts.id)
        if (!active()) return
        await updateAdapterInstance(opts.id, {
          implMetadata: {
            impl: row?.implMetadata?.impl ?? "unknown",
            version: row?.implMetadata?.version ?? "",
            features,
            protocol: "v12",
          },
        })
      } catch {
        // Discovery remains best-effort; each media send retries an unavailable probe.
      }
    }

    if (!active()) return
    const uin = String(data["user_id"])
    // v11 → `nickname`; v12 → `user_displayname` / `user_name`.
    const nickname =
      (typeof data["nickname"] === "string" && data["nickname"]) ||
      (typeof data["user_displayname"] === "string" && data["user_displayname"]) ||
      (typeof data["user_name"] === "string" && data["user_name"]) ||
      uin

    if (uin !== opts.selfBotUin) {
      ctx.logger.warn(
        `OneBot identity mismatch: configured selfBotUin=${opts.selfBotUin} but connected bot reports user_id=${uin}`
      )
    }

    try {
      const { updateAdapterInstance } = await import("@/lib/db/adapter-instances")
      if (!active()) return
      await updateAdapterInstance(opts.id, {
        lastWhoamiResult: { botName: nickname, appId: uin, openId: uin },
        lastWhoamiAt: Date.now(),
      })
    } catch {
      // Adapter row may not exist in the test harness or during a fresh
      // first start — non-fatal.
    }
  }

  async function start(ctx: AdapterContext): Promise<void> {
    stopCalled = false
    const epoch = ++lifecycle
    const scope = captureDatabaseScope()
    const active = () => !stopCalled && epoch === lifecycle && scope.isActive()
    // "starting" until the transport's onOpen confirms a live upstream.
    // Previously this set "running" unconditionally, so a forward-WS that
    // never managed to connect reported "running" forever (dial failures are
    // swallowed into the reconnect loop and onClose never fires for a socket
    // that never opened).
    healthState = "starting"
    healthReason = undefined

    // Download what the parser could only reference, so a picture sent into
    // the group reaches the model as an image rather than as the text
    // `[image: …]`. Only the address the transport is ACTUALLY dialling widens
    // the download floor — `useForwardWs`, the same condition the transport
    // picked itself. A `forwardWsUrl` left on the config after a switch back to
    // reverse-ws is not a host anything is talking to, and trusting it would
    // keep the LAN exception open with no connection behind it.
    const enrichMedia = (event: NormalizedInboundEvent) =>
      enrichOneBotInboundMedia(event, {
        ...(currentVariant === "v12"
          ? { transport, supportedActions: getSupportedV12Actions }
          : {}),
        ...(useForwardWs ? { forwardWsUrl: opts.forwardWsUrl } : {}),
      })
    getBus().registerInboundMediaEnricher(opts.id, enrichMedia)
    // The implementation pushes each message once and does not wait for us.
    const inOrder = createArrivalOrder()

    // The transport owns the socket lifecycle and the RPC response channel.
    // Kick a `get_version_info` probe on every open so reconnects update
    // implMetadata if the user upgraded their upstream (NapCat → Lagrange swap,
    // version bump, …).
    await transport.start({
      onOpen: () => {
        if (!active()) return
        supportedActions = undefined
        upstreamImpl = undefined
        healthState = "running"
        healthReason = undefined
        lastActivityAt = Date.now()
        // Fire-and-forget — the probes write Dexie + return. We don't await so
        // a slow client doesn't block other connection setup. `probeUpstreamImpl`
        // records the NapCat/Lagrange/LLOneBot impl+features and its
        // `get_version_info` outcome doubles as the variant hint for
        // `probeIdentity`, which records the bot's own UIN + nickname into the
        // whoami snapshot — hence the sequential chain.
        upstreamProbe = (async () => {
          const versionInfoOk = await probeUpstreamImpl(active)
          if (active()) await probeIdentity(ctx, versionInfoOk, active)
        })()
      },
      onClose: () => {
        if (!stopCalled) {
          healthState = "degraded"
        }
      },
      onConnectFailed: (consecutiveFailures) => {
        // Forward-WS only: N dials in a row failed without ever opening —
        // stop pretending and surface a diagnosable health state.
        if (active() && consecutiveFailures >= 3) {
          healthState = "degraded"
          healthReason = "connect_failed"
        }
      },
      onEvent: async (rawEvent) => {
        if (!active()) return
        if (rawEvent && typeof rawEvent === "object" && "self" in rawEvent) {
          const self = (rawEvent as { self?: SerializedOneBotCall["self"] }).self
          if (
            self &&
            typeof self.platform === "string" &&
            self.platform &&
            self.user_id === opts.selfBotUin
          )
            currentSelf = { ...self }
        }
        // Heartbeat / lifecycle meta events never produce a parsed event but
        // are proof of a live upstream — they count as inbound activity per
        // the health contract ("last successful inbound or outbound").
        if (rawEvent !== null && typeof rawEvent === "object") {
          const e = rawEvent as Record<string, unknown>
          if (e.post_type === "meta_event" || e.type === "meta") {
            lastActivityAt = Date.now()
          }
        }
        // Resolve any unresolved merged-forward (`get_forward_msg`) and empty
        // reply snippet (`get_msg`) before the synchronous parse so the mapper
        // renders the real bodies. Best-effort; leaves the raw event unchanged
        // on failure.
        const read = async () => {
          const enriched = await resolveReplySnippet(
            await resolveForwardContent(rawEvent, transport),
            transport
          )
          const result = parseOneBotEvent(opts.id, enriched)
          if (!active() || result === null) return null
          // Cache the detected variant
          currentVariant = result.variant
          // im-refactored-crayon — at-strategy + chat allow/blocklist gate.
          return result.parsed && (await gateInboundEvent(opts.id, result.parsed))
            ? result.parsed
            : null
        }
        await inOrder(chatOfRawEvent(rawEvent), read(), async (event) => {
          if (!event || !active()) return
          lastActivityAt = Date.now()
          await handOver(ctx, event, { enrich: enrichMedia, mayRetry: active })
        }).catch((error) => {
          if (active())
            ctx.logger.warn("onebot: inbound message not accepted", {
              reason: error instanceof Error ? error.message : String(error),
            })
        })
      },
    })
  }

  async function stop(): Promise<void> {
    stopCalled = true
    lifecycle += 1
    getBus().unregisterInboundMediaEnricher(opts.id)
    await transport.stop()
    clearVariantCache(opts.id)
    currentVariant = null
    upstreamImpl = undefined
    upstreamProbe = undefined
    currentSelf = undefined
    supportedActions = undefined
    healthState = "down"
    healthReason = undefined
  }

  function health(): AdapterHealth {
    return { state: healthState, reason: healthReason, lastActivityAt }
  }

  async function send(req: OutboundRequest, options?: AdapterSendOptions): Promise<OutboundResult> {
    const variant = getVariant()
    if (variant === "v12" && !req.conversationRef.self && currentSelf)
      req = { ...req, conversationRef: { ...req.conversationRef, self: currentSelf } }
    let calls: SerializedOneBotCall[]
    try {
      const media = req.segments.filter(
        (segment) =>
          segment.type === "image" ||
          segment.type === "voice" ||
          segment.type === "video" ||
          segment.type === "file"
      )
      let fileIds: Map<string, string> | undefined
      if (variant === "v12" && media.length > 0) {
        // Validate addressing before uploads, which must never send messages.
        serializeOutboundV12(
          req,
          opts.selfBotUin,
          new Map(media.map((segment) => [segment.url, "pending"]))
        )
        if (!(await getSupportedV12Actions()).has("upload_file"))
          throw new OneBotUnsupportedError("upload_file")
        fileIds = await uploadOutboundV12Media(req, transport)
      }
      calls =
        variant === "v11"
          ? serializeOutboundV11(req, opts.selfBotUin)
          : serializeOutboundV12(req, opts.selfBotUin, fileIds)
    } catch (err) {
      // Requests that can never succeed on the wire (no chat target, v12
      // media without upload_file) — non-retryable, per OneBotValidationError.
      if (err instanceof OneBotValidationError || err instanceof OneBotUnsupportedError) {
        return {
          ok: false,
          error: { code: "validation", message: err.message, retryable: false },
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

    if (calls.length === 0) {
      return {
        ok: false,
        error: { code: "validation", message: "no segments to send", retryable: false },
      }
    }

    const parts = deliveredParts(calls.length, options)

    try {
      for (const call of calls) {
        if (parts.alreadyDelivered()) continue
        const resp = await transport.send(call)
        await parts.confirm(oneBotMessageId(resp, call.action))
      }
      // Health contract: lastActivityAt = last successful inbound OR outbound.
      lastActivityAt = Date.now()
      return { ok: true, ...sentMessages(parts.ids) }
    } catch (err) {
      return { ...failedSend(err, parts.unrecorded()), ...sentMessages(parts.ids) }
    }
  }

  /** `uncertain`: part of the request arrived, and sent again it would show twice. */
  function failedSend(err: unknown, uncertain = false): OutboundResult {
    return {
      ok: false,
      error: {
        code: uncertain
          ? "delivery_unknown"
          : err instanceof OneBotRpcError
            ? err.code
            : "platform_5xx",
        message: err instanceof Error ? err.message : String(err),
        retryable: !uncertain && !(err instanceof OneBotRpcError),
      },
    }
  }

  async function deleteMessage(messageId: string): Promise<void> {
    const variant = getVariant()
    const call =
      variant === "v11"
        ? serializeDeleteV11(messageId, opts.selfBotUin)
        : serializeDeleteV12(messageId, opts.selfBotUin, currentSelf)

    assertOneBotSuccess(await transport.send(call), call.action)
  }

  async function refreshCredentials(): Promise<void> {
    // bearerToken is resolved on each call; nothing to refresh eagerly
  }

  /**
   * Merge-forward existing messages (`input.messageIds`, or a single
   * `input.messageId`) into `input.target` as one combined card, using the
   * NapCat `send_group_forward_msg` / `send_private_forward_msg` extension.
   * Mirrors the Lark adapter's `forwardMessage`; declared alongside the
   * `forward` capability. Each id becomes a `node` segment referencing the
   * original message.
   */
  async function forwardMessage(input: ForwardMessageInput): Promise<OutboundResult> {
    // GAP: send_group_forward_msg / send_private_forward_msg are v11-only
    // NapCat/go-cqhttp extensions; OneBot 12 defines no portable
    // merged-forward action, so fail honestly instead of sending an invalid
    // action to a v12 upstream.
    if (getVariant() === "v12") {
      return {
        ok: false,
        error: {
          code: "validation",
          message:
            "OneBot 12 has no merged-forward send action (send_*_forward_msg is a v11 extension); not supported yet",
          retryable: false,
        },
      }
    }
    const call = serializeSendForwardMsgV11(input)
    if (call === null) {
      return {
        ok: false,
        error: {
          code: "validation",
          message: "forwardMessage requires message ids and a group/private target",
          retryable: false,
        },
      }
    }
    try {
      const resp = await transport.send(call)
      const platformMessageId = oneBotMessageId(resp, call.action)
      // Health contract: lastActivityAt = last successful inbound OR outbound.
      lastActivityAt = Date.now()
      return { ok: true, platformMessageId }
    } catch (err) {
      return failedSend(err)
    }
  }

  /** Shared feature gate for the reaction pair (see addReaction docs). */
  async function assertReactionSupported(): Promise<void> {
    await upstreamProbe
    const { getAdapterInstance } = await import("@/lib/db/adapter-instances")
    const row = await getAdapterInstance(opts.id)
    const features = row?.implMetadata?.features ?? []
    if (!features.includes("set_msg_emoji_like")) {
      throw new OneBotUnsupportedError("set_msg_emoji_like (reaction)")
    }
  }

  /**
   * Add an emoji reaction to a message. The OneBot v11/v12 standard defines no
   * reaction action; LLOneBot originated and NapCat ships the
   * `set_msg_emoji_like` extension. We gate on the upstream probe result
   * (`implMetadata.features`, written by `probeUpstreamImpl`) so an
   * unsupported upstream fails honestly with `OneBotUnsupportedError` rather
   * than silently no-op'ing. `emojiId` is the QQ face id.
   *
   * Returns a {@link ReactionRef} whose `reactionId` is the emoji id itself —
   * `set_msg_emoji_like` has no server-side reaction handle; removal re-sends
   * the same message/emoji pair with `set: false`.
   */
  async function addReaction(messageId: string, emojiId: string): Promise<ReactionRef> {
    await assertReactionSupported()
    assertOneBotSuccess(
      await transport.send(serializeSetMsgEmojiLike(messageId, emojiId, true)),
      "set_msg_emoji_like"
    )
    return { reactionId: emojiId }
  }

  /**
   * Remove a reaction previously added by {@link addReaction}. `reactionId`
   * is the emoji id from the returned ReactionRef; NapCat/LLOneBot remove via
   * `set_msg_emoji_like` with `set: false`. Same runtime feature gate as add.
   */
  async function removeReaction(messageId: string, reactionId: string): Promise<void> {
    await assertReactionSupported()
    assertOneBotSuccess(
      await transport.send(serializeSetMsgEmojiLike(messageId, reactionId, false)),
      "set_msg_emoji_like"
    )
  }

  /**
   * Walk `get_group_msg_history` / `get_friend_msg_history` (NapCat /
   * go-cqhttp extension). SnowLuma uses signed `message_id` anchors; other
   * implementations retain `message_seq`. API rows are normalized separately
   * from live events so history can include self-sent and sanitized messages.
   *
   * v12 has no portable history action — calling fetchHistory on a v12
   * adapter throws because there is no honest result to yield.
   *
   * Bounds:
   *   - per-page size = 20 (NapCat / go-cqhttp default cap)
   *   - max pages    = 50 (safety stop)
   *   - `opts.before` selects the starting cursor; inclusive anchors are skipped.
   *   - `opts.max` further caps total events yielded.
   *
   * Newest first throughout. A caller goes on from the oldest message it got,
   * so what `max` leaves out has to be the oldest of a page.
   */
  async function* fetchHistory(
    conversationKey: string,
    historyOpts: { before?: string; after?: string; max?: number }
  ): AsyncIterable<NormalizedInboundEvent> {
    const variant = getVariant()
    if (variant !== "v11") {
      throw new HistoryUnsupportedError(
        "OneBot v12 does not define a portable message-history action; fetchHistory is v11-only."
      )
    }

    // OneBot conversationKey shape: `onebot:<adapterId>:<chatType>:<chatId>`
    // where chatType ∈ {"g", "p"}. The chatKey segment itself contains a
    // colon, so we can't reuse `parseConversationKey` (it would put "g" into
    // remoteChatId and the id into threadId).
    const segs = conversationKey.split(":")
    if (segs.length !== 4 || segs[0] !== "onebot" || segs[1] !== opts.id) {
      throw new Error(
        `OneBot conversationKey must encode chatType:chatId (got "${conversationKey}").`
      )
    }
    const chatType = segs[2]
    const chatId = segs[3]
    if (!chatId || (chatType !== "g" && chatType !== "p")) {
      throw new Error(
        `OneBot conversationKey must encode chatType:chatId (got "${conversationKey}").`
      )
    }

    const pageSize = 20
    const maxPages = 50
    const overallCap = historyOpts.max ?? Number.POSITIVE_INFINITY
    if (overallCap <= 0) return

    await upstreamProbe
    const { getAdapterInstance } = await import("@/lib/db/adapter-instances")
    const impl = upstreamImpl ?? (await getAdapterInstance(opts.id))?.implMetadata?.impl
    const snowLuma = impl === "snowluma"
    const cursorField = snowLuma ? "message_id" : "message_seq"
    const context = {
      selfId: Number(opts.selfBotUin),
      chatId: Number(chatId),
      messageType: chatType === "g" ? ("group" as const) : ("private" as const),
    }
    if (
      !Number.isSafeInteger(context.selfId) ||
      context.selfId <= 0 ||
      !Number.isSafeInteger(context.chatId) ||
      context.chatId <= 0
    )
      throw new OneBotValidationError("OneBot history requires numeric self and chat IDs")

    let cursor: number | undefined = historyOpts.before ? Number(historyOpts.before) : undefined
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || (snowLuma && cursor === 0)))
      throw new OneBotValidationError("OneBot history cursor must be a valid integer")
    const seen = new Set<string>(historyOpts.before ? [historyOpts.before] : [])
    const cursors = new Set<number>(cursor !== undefined ? [cursor] : [])
    // How the server lists a page, learned from the pages themselves.
    let newestFirst = false
    let yielded = 0

    for (let page = 0; page < maxPages; page++) {
      // SnowLuma includes the anchor in its page; reserve a slot for it.
      const count = pageSize + (snowLuma && cursor !== undefined ? 1 : 0)
      const call =
        chatType === "g"
          ? serializeGetGroupMsgHistoryV11(chatId, cursor, count, cursorField)
          : serializeGetFriendMsgHistoryV11(chatId, cursor, count, cursorField)

      const resp = await transport.send(call)
      if (resp.retcode === UNKNOWN_ACTION_RETCODE)
        throw new HistoryUnsupportedError(`The OneBot server has no ${call.action}`)
      assertOneBotSuccess(resp, call.action)

      const data = resp.data as { messages?: Partial<OneBotV11Event>[] } | null
      const messages = data?.messages ?? []
      if (!Array.isArray(messages))
        throw new OneBotRpcError("OneBot history returned invalid messages")
      if (messages.length === 0) return

      let oldest: { row: Partial<OneBotV11Event>; event: NormalizedInboundEvent } | undefined
      const rows: { id: number; timestamp: number }[] = []
      const unseen: NormalizedInboundEvent[] = []
      for (const msg of messages) {
        const event = parseV11HistoryMessage(opts.id, msg, context)
        if (event) {
          rows.push({ id: msg.message_id!, timestamp: event.timestamp })
          if (seen.has(event.messageId)) continue
          if (
            !oldest ||
            event.timestamp < oldest.event.timestamp ||
            (event.timestamp === oldest.event.timestamp &&
              !(snowLuma && chatType === "p") &&
              (msg.message_seq ?? 0) < (oldest.row.message_seq ?? 0))
          )
            oldest = { row: msg, event }
          seen.add(event.messageId)
          unseen.push(event)
        }
      }

      // Times are whole seconds: a page within one second shows its order only
      // by the edge the inclusive anchor is at.
      const first = rows[0]
      const last = rows.at(-1)
      if (first && last && first !== last) {
        if (first.timestamp !== last.timestamp) newestFirst = first.timestamp > last.timestamp
        else if (first.id === cursor) newestFirst = true
        else if (last.id === cursor) newestFirst = false
      }
      if (!newestFirst) unseen.reverse()
      unseen.sort((a, b) => b.timestamp - a.timestamp)
      for (const event of unseen) {
        yielded++
        yield event
        if (yielded >= overallCap) return
      }

      // Avoid querying an exhausted cursor: NapCat rejects a request beyond
      // the oldest message instead of returning another empty page.
      if (
        (!snowLuma && messages.length < count) ||
        (!(snowLuma && chatType === "p") && (unseen.length === 0 || !oldest))
      )
        return

      // Choose the oldest row even if the upstream returns newest-first.
      // A signed SnowLuma message ID is opaque, never a sortable sequence.
      let nextCursor = snowLuma
        ? oldest?.row.message_id
        : (oldest?.row.message_seq ?? oldest?.row.message_id)
      if (snowLuma && chatType === "p" && rows.length) {
        // A C2C sequence is sender-local: use the oldest page boundary. Include
        // seen rows: a filtered overlapping page can contain no new messages
        // while still offering an older, untried anchor.
        const oldestAt = Math.min(...rows.map((row) => row.timestamp))
        const anchors = rows.filter((row) => row.timestamp === oldestAt && !cursors.has(row.id))
        nextCursor = (newestFirst ? anchors.at(-1) : anchors[0])?.id
      }
      if (nextCursor === undefined || cursors.has(nextCursor)) return
      cursors.add(nextCursor)
      cursor = nextCursor
    }
  }

  const adapter: PlatformAdapter & { addReaction?: typeof addReaction } = {
    get meta() {
      return {
        type: "onebot" as const,
        displayName: opts.displayName,
        version: "0.1.0",
        capabilities: ONEBOT_CAPS,
        transportModes: ["reverse-ws", "forward-ws"] as const,
        configSchema: ONEBOT_CONFIG_SCHEMA,
      }
    },
    id: opts.id,
    start,
    stop,
    health,
    send,
    // Every delivery goes to the reference's chat: a reply's message id never
    // moves it, and there is no edit (ADR-0239).
    messageRoute: conversationBoundRoute,
    delete: deleteMessage,
    refreshCredentials,
    forwardMessage,
    runtimeCapabilities: builtInConnectorRuntimeCapabilities("onebot"),
    a2uiCapability: () => ONEBOT_A2UI_CAPABILITY,
    fetchHistory,
    addReaction,
    removeReaction,
    // The room roster (ADR-0177): `get_group_member_list`.
    readRoomMembers: (target, options) =>
      readOneBotRoomMembers(
        {
          send: (call, timeoutMs) => transport.send(call, timeoutMs),
          variant: getVariant(),
          self: currentSelf,
          adapterId: opts.id,
          groupId: target.address.containerId,
        },
        options
      ),
  }

  return adapter
}
