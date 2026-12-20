/**
 * OutboundRequest → QQ Official Bot REST call.
 *
 * QQ addresses each scene with a different endpoint:
 *   - group   → POST /v2/groups/{group_openid}/messages
 *   - c2c     → POST /v2/users/{user_openid}/messages
 *   - channel → POST /channels/{channel_id}/messages
 *   - direct  → POST /dms/{guild_id}/messages
 *
 * Passing `msg_id` makes the send a (free) passive reply inside the reply
 * window. Group/C2C use the captured inbound `msgId` or interaction `eventId`;
 * a visible quote uses a separate index in `message_reference`.
 *
 * Passive-reply constraints enforced here (per the v2 send docs):
 *   - `msg_seq` pairs with `msg_id` on group/C2C sends; it defaults to 1 when
 *     omitted and the same msg_id+msg_seq combo is rejected as a duplicate,
 *     so every distinct reply to the same inbound message needs its own seq.
 *   - Each msg_id accepts at most 4 C2C or 5 group passive replies.
 *   - msg_id expires: group / channel / direct after 5 minutes, C2C after
 *     60 minutes. An expired msg_id fails the whole send.
 *
 * Platform idempotency (ADR-0009): `msg_seq` is DERIVED from the outbound
 * job's `idempotencyKey` (`1 + fnv1a(key) % 65535`), not from a per-send
 * counter. A retry of the same job therefore re-sends the same
 * `msg_id + msg_seq` pair and the platform rejects it as a duplicate instead
 * of delivering twice. QQ stays `reconciliation_required` because the
 * rejection is an error, not the original message id (UNVERIFIED: the exact
 * error code QQ returns for a duplicate pair). The per-msg_id bookkeeping
 * that remains only tracks how many DISTINCT replies (idempotency keys) a
 * msg_id has consumed, to honour its scene's reply cap.
 */

import { validateQQKeyboard } from "./keyboard"
import type { ConversationReference } from "@cognia/plugin-contract/types/connectors/event"
import type {
  OutboundRequest,
  SegmentDowngrade,
} from "@cognia/plugin-contract/types/connectors/outbound"
import type {
  ImageTextCard,
  MessageSegment,
} from "@cognia/plugin-contract/types/connectors/segment"
import { fnv1a32 } from "../_shared/fnv1a"
import { isPublicHttpUrl } from "../_shared/inbound-media"
import { escapeMarkdown } from "../_shared/inbound-markdown"
import { qqReferenceIndex, type QQScene } from "./parse"
export { encodeQQMessageId } from "./parse"

export interface QQPassiveReservation {
  adapterId: string
  msgId: string
  key: string
  expiresAt: number
  scene: "group" | "c2c"
  /** Effective per-msg_id passive reply cap (4 C2C, 5 standard group, 50 developer-admin group). */
  maxReplies: number
}

export interface QQSendCall {
  downgrades?: SegmentDowngrade[]
  path: string
  payload: Record<string, unknown>
  upload?: {
    path: string
    payload: { file_type: number; url?: string; file_name?: string; srv_send_msg: false }
    binary?: QQBinarySource
  }
}

const callPassiveReservations = new WeakMap<QQSendCall, QQPassiveReservation>()

/** Return passive reply reservation metadata associated with a serialized QQ call. */
export function qqPassiveReservationOf(call: QQSendCall): QQPassiveReservation | undefined {
  return callPassiveReservations.get(call)
}

/** Trusted adapter configuration, never inferred from caller conversation data. */
export interface QQSendOptions {
  adapterId?: string
  guildMarkdownEnabled?: boolean
  /**
   * Trusted operator opt-in for QQ groups where the bot's developer is group
   * owner or administrator, raising the group passive reply cap from 5 to 50
   * within the 60-minute window (QQ-02).
   */
  elevatedGroupQuota?: boolean
}

export interface QQBinarySource {
  sourceUrl: string
  fileName: string
}
export const QQ_MAX_UPLOAD_BYTES = 200_000_000

function qqBinarySource(
  resource: Extract<MessageSegment, { type: "image" | "file" | "video" | "voice" }>
): { url?: string; binary?: QQBinarySource; fileName: string } {
  const fileName =
    resource.type === "file"
      ? resource.name.trim().split(/[\\/]/).at(-1)!
      : resource.type === "image"
        ? "image.png"
        : resource.type === "video"
          ? "video.mp4"
          : resource.mimeType && ["audio/mpeg", "audio/mp3"].includes(resource.mimeType)
            ? "voice.mp3"
            : resource.mimeType && ["audio/wav", "audio/x-wav"].includes(resource.mimeType)
              ? "voice.wav"
              : "voice.silk"
  if (
    !fileName ||
    fileName === "." ||
    fileName === ".." ||
    fileName.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(fileName)
  )
    throw new QQValidationError("QQ upload requires a valid file name")
  if (
    resource.type === "file" &&
    (!Number.isSafeInteger(resource.sizeBytes) ||
      resource.sizeBytes < 0 ||
      resource.sizeBytes > QQ_MAX_UPLOAD_BYTES)
  )
    throw new QQValidationError(
      "QQ file exceeds the 200000000-byte upload limit or has an invalid size"
    )
  let source = resource.url
  if ("dataBase64" in resource && resource.dataBase64 !== undefined) {
    const mime =
      resource.mimeType || (resource.type === "image" ? "image/png" : "application/octet-stream")
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime))
      throw new QQValidationError("QQ inline media has an invalid MIME type")
    source = `data:${mime};base64,${resource.dataBase64}`
  }
  if (source.startsWith("data:")) {
    const separator = source.indexOf(",")
    const encoded = source.slice(separator + 1)
    if (
      separator < 0 ||
      separator > 4096 ||
      !source.slice(0, separator).endsWith(";base64") ||
      !encoded.length ||
      encoded.length > Math.ceil(QQ_MAX_UPLOAD_BYTES / 3) * 4 ||
      encoded.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
    )
      throw new QQValidationError("QQ inline media requires bounded valid base64 data")
    return { fileName, binary: { sourceUrl: source, fileName } }
  }
  // Public connector segments (including plugin hooks) are not filesystem
  // grants. User-selected files arrive as bytes through the composer intake.
  try {
    const url = new URL(source)
    if (url.username || url.password || !isPublicHttpUrl(url.href))
      throw new Error("invalid public URL")
    return { url: source, fileName }
  } catch {
    throw new QQValidationError(
      "QQ media requires a public HTTP(S) URL or explicit inline bytes; local path strings are not authorized"
    )
  }
}

export class QQValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "QQValidationError"
  }
}

/** Validate the portable card at the provider boundary; emit only reviewed fields. */
function qqImageTextCard(payload: unknown): ImageTextCard["payload"] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new QQValidationError("QQ image-text card requires an object")
  const fields = payload as Record<string, unknown>
  const text = (key: string, max: number) => {
    const value = fields[key]
    if (
      typeof value !== "string" ||
      !value.trim() ||
      [...value].length > max ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
    )
      throw new QQValidationError(`QQ image-text card ${key} must contain 1-${max} characters`)
    return value
  }
  const httpsUrl = (key: string) => {
    const value = text(key, 1024)
    try {
      const url = new URL(value)
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.href.length > 1024 ||
        !isPublicHttpUrl(value) ||
        value !== value.trim() ||
        /[\u0000-\u0020\u007f]/.test(value)
      )
        throw new Error("invalid URL")
      return url.href
    } catch {
      throw new QQValidationError(
        `QQ image-text card ${key} requires a public HTTPS URL without credentials`
      )
    }
  }
  return {
    title: text("title", 50),
    description: text("description", 200),
    url: httpsUrl("url"),
    imageUrl: httpsUrl("imageUrl"),
  }
}

/**
 * Passive-reply validity window per scene (docs updated 2026-11-17:
 * group/C2C 60 min, text channel/DM 5 min; event_id remains 5 min).
 */
export const QQ_PASSIVE_WINDOW_MS: Record<QQScene, number> = {
  group: 60 * 60_000,
  c2c: 60 * 60_000,
  channel: 5 * 60_000,
  direct: 5 * 60_000,
}

/** Scene-specific reply limits; guild endpoints do not use this counter. */
export const QQ_MAX_PASSIVE_REPLIES = { group: 5, c2c: 4 } as const

/** Elevated group passive reply limit when the bot developer is group owner/admin (QQ-02). */
export const QQ_MAX_PASSIVE_REPLIES_ELEVATED_GROUP = 50

/** Effective per-msg_id passive reply cap for a group, C2C, or group-to-C2C send. */
export function qqMaxPassiveReplies(
  scene: "group" | "c2c",
  options?: { elevatedGroupQuota?: boolean; originScene?: QQScene }
): number {
  if (scene === "group" || options?.originScene === "group") {
    return options?.elevatedGroupQuota === true
      ? QQ_MAX_PASSIVE_REPLIES_ELEVATED_GROUP
      : QQ_MAX_PASSIVE_REPLIES.group
  }
  return QQ_MAX_PASSIVE_REPLIES.c2c
}

/**
 * Construct a QQ group-originated C2C passive reply `conversationRef` (QQ-03).
 * Routes to `POST /v2/users/{senderOpenId}/messages` using the group `msg_id`,
 * sharing the group's 60-minute window and `(adapterId, msgId)` passive quota.
 */
export function buildQQGroupToC2CReplyRef(input: {
  adapterId: string
  groupOpenId: string
  senderOpenId: string
  msgId: string
  receivedAt: number
}): ConversationReference {
  if (!input.groupOpenId.trim() || !input.senderOpenId.trim() || !input.msgId.trim()) {
    throw new QQValidationError(
      "QQ group-to-C2C reply requires non-empty groupOpenId, senderOpenId, and msgId"
    )
  }
  return {
    platform: "qq-official",
    adapterId: input.adapterId,
    scene: "c2c",
    sceneId: input.senderOpenId,
    msgId: input.msgId,
    receivedAt: input.receivedAt,
    originScene: "group",
    originGroupOpenId: input.groupOpenId,
    originMemberOpenId: input.senderOpenId,
  }
}

/**
 * Bound on live unexpired passive-reply origins tracked in memory. Expired
 * origins are pruned first so bursts of unrelated traffic cannot evict a
 * still-valid exhausted origin (QQ-A04).
 */
export const QQ_PASSIVE_MAP_CAP = 2000
const MSG_SEQ_MAP_CAP = QQ_PASSIVE_MAP_CAP

/** `msg_seq` is a positive integer; keep it inside a 16-bit range. */
const MSG_SEQ_MODULUS = 65535

/**
 * Deterministic passive `msg_seq` for one outbound job. Same idempotencyKey
 * → same seq on every retry (the platform then rejects the duplicate pair
 * rather than delivering twice). Two distinct keys colliding on the same seq
 * for the same msg_id has probability 1/65535 per pair — the send would be
 * rejected as a duplicate and dead-lettered as `platform_4xx`, visible in
 * the audit; acceptable versus a silent double delivery.
 */
export function qqPassiveMsgSeq(idempotencyKey: string): number {
  return 1 + (fnv1a32(idempotencyKey) % MSG_SEQ_MODULUS)
}

interface PassiveReplyEntry {
  adapterId: string
  msgId: string
  keys: Set<string>
  expiresAt: number
}

/**
 * Adapter-scoped map of `(adapterId, msgId) → distinct reply keys` with
 * expiry-aware eviction (QQ-A04). Durable hydration/persistence lives in
 * `references.ts` (`qq-passive` namespace in `inboundLedger`).
 */
const passiveEntries = new Map<string, PassiveReplyEntry>()

function passiveMapKey(adapterId: string, msgId: string): string {
  return `${adapterId}\0${msgId}`
}

function prunePassiveEntries(now: number): void {
  if (passiveEntries.size <= MSG_SEQ_MAP_CAP) return
  for (const [mapKey, entry] of passiveEntries) {
    if (entry.expiresAt <= now) passiveEntries.delete(mapKey)
  }
  while (passiveEntries.size > MSG_SEQ_MAP_CAP) {
    const oldest = passiveEntries.keys().next().value
    if (oldest === undefined) break
    passiveEntries.delete(oldest)
  }
}

function scopedPassiveKeys(msgId: string, adapterId: string): Set<string> {
  const result = new Set<string>()
  const own = passiveEntries.get(passiveMapKey(adapterId, msgId))
  if (own) for (const k of own.keys) result.add(k)
  if (adapterId) {
    const unscoped = passiveEntries.get(passiveMapKey("", msgId))
    if (unscoped) for (const k of unscoped.keys) result.add(k)
  }
  return result
}

export function hasQQPassiveReply(msgId: string, key: string, adapterId = ""): boolean {
  if (passiveEntries.get(passiveMapKey(adapterId, msgId))?.keys.has(key)) return true
  if (adapterId && passiveEntries.get(passiveMapKey("", msgId))?.keys.has(key)) return true
  return false
}

/**
 * Register `key` as a passive reply to `(adapterId, msgId)` and return how
 * many distinct replies that origin has now consumed. Idempotent for a
 * repeated key.
 */
export function registerQQPassiveReply(
  msgId: string,
  key: string,
  options?: string | { adapterId?: string; expiresAt?: number }
): number {
  const adapterId = typeof options === "string" ? options : (options?.adapterId ?? "")
  const now = Date.now()
  const expiresAt =
    typeof options === "object" && options?.expiresAt !== undefined
      ? options.expiresAt
      : now + QQ_PASSIVE_WINDOW_MS.c2c
  const mapKey = passiveMapKey(adapterId, msgId)
  const existing = passiveEntries.get(mapKey)
  const keys = existing?.keys ?? new Set<string>()
  keys.add(key)
  const nextExpiresAt = existing ? Math.max(existing.expiresAt, expiresAt) : expiresAt
  // Re-insert to refresh recency in the insertion-ordered eviction queue.
  passiveEntries.delete(mapKey)
  passiveEntries.set(mapKey, { adapterId, msgId, keys, expiresAt: nextExpiresAt })
  prunePassiveEntries(now)
  return scopedPassiveKeys(msgId, adapterId).size
}

/** Release a passive reply slot that was reserved before a pre-send abort (QQ-A02/A03). */
export function releaseQQPassiveReply(msgId: string, key: string, adapterId = ""): void {
  const mapKey = passiveMapKey(adapterId, msgId)
  const entry = passiveEntries.get(mapKey)
  if (!entry) return
  entry.keys.delete(key)
  if (entry.keys.size === 0) passiveEntries.delete(mapKey)
}

/** Merge durably persisted passive keys for `(adapterId, msgId)` into memory (QQ-A04). */
export function hydrateQQPassiveReplies(
  adapterId: string,
  msgId: string,
  keys: readonly string[],
  expiresAt: number
): void {
  if (!keys.length) return
  const mapKey = passiveMapKey(adapterId, msgId)
  const existing = passiveEntries.get(mapKey)
  const set = existing?.keys ?? new Set<string>()
  for (const key of keys) set.add(key)
  const nextExpiresAt = existing ? Math.max(existing.expiresAt, expiresAt) : expiresAt
  passiveEntries.delete(mapKey)
  passiveEntries.set(mapKey, { adapterId, msgId, keys: set, expiresAt: nextExpiresAt })
  prunePassiveEntries(Date.now())
}

/** How many distinct passive replies `msgId` has consumed so far (0 when unknown). */
export function qqPassiveReplyCount(msgId: string, adapterId?: string): number {
  if (adapterId !== undefined) return scopedPassiveKeys(msgId, adapterId).size
  const unscoped = passiveEntries.get(passiveMapKey("", msgId))
  const combined = new Set<string>(unscoped?.keys ?? [])
  for (const entry of passiveEntries.values()) {
    if (entry.msgId === msgId) {
      for (const k of entry.keys) combined.add(k)
    }
  }
  return combined.size
}

/** One native quote per logical message, also covering explicit reply segments. */
export function qqQuoteTarget(req: OutboundRequest): string | undefined {
  const targets = new Set(
    [
      req.replyTo?.messageId,
      ...req.segments.flatMap((segment) => (segment.type === "reply" ? [segment.messageId] : [])),
    ].filter((id): id is string => typeof id === "string" && Boolean(id))
  )
  if (targets.size > 1) throw new QQValidationError("QQ message has conflicting quote targets")
  return targets.values().next().value
}

/** Test-only: reset the module-level msg_seq state. */
export function __resetQQMsgSeqForTesting(): void {
  passiveEntries.clear()
}

/** Flatten segments into the plain text QQ `msg_type: 0` accepts. */
export function buildQQContent(
  segments: MessageSegment[],
  downgrades: SegmentDowngrade[] = []
): string {
  const parts: string[] = []
  for (const seg of segments) {
    switch (seg.type) {
      case "text":
        parts.push(seg.text)
        break
      case "markdown":
        parts.push(seg.md)
        break
      case "code":
        parts.push(seg.code)
        break
      case "image":
      case "video":
      case "voice":
      case "file":
        parts.push(`[${seg.type}] ${seg.url}`)
        break
      case "a2ui":
        parts.push(seg.plainTextMirror || "[interactive message]")
        break
      case "emoji":
        parts.push(seg.code)
        break
      case "mention":
        if (seg.audience === "all") {
          parts.push("<qqbot-at-everyone />")
          break
        }
        parts.push(`@${seg.displayName ?? seg.userId}`)
        downgrades.push({ from: "mention", to: "text", reason: "qq_mention_text_alternative" })
        break
      case "reply":
        parts.push(`> ${seg.snippet}`)
        downgrades.push({ from: "reply", to: "text", reason: "qq_reply_text_alternative" })
        break
      case "poll":
        parts.push(`${seg.question}\n${seg.options.map((option) => `- ${option}`).join("\n")}`)
        downgrades.push({ from: "poll", to: "text", reason: "qq_poll_text_alternative" })
        break
      case "location":
        parts.push(`[location ${seg.lat},${seg.lon}${seg.name ? ` ${seg.name}` : ""}]`)
        downgrades.push({ from: "location", to: "text", reason: "qq_location_text_alternative" })
        break
      case "card":
        throw new QQValidationError(
          "QQ opaque cards require a supported reviewed template; no generic card payload can be sent"
        )
      default:
        break
    }
  }
  return parts.join("\n")
}

/**
 * Passive `msg_id` + `msg_seq` fields for group/C2C payloads.
 *
 * This adapter currently supports passive sends only. Exhausted context
 * must fail explicitly rather than authorizing a different proactive send.
 */
function passiveReplyFields(
  scene: "group" | "c2c",
  adapterId: string,
  msgId: string | undefined,
  idempotencyKey: string,
  reserve: boolean,
  expiresAt: number,
  maxReplies: number,
  eventId?: string
): { fields: Record<string, unknown>; reservation?: QQPassiveReservation } {
  if (!msgId) return { fields: {} }
  // A request without an idempotency key (should not happen — the runner
  // always stamps one) still needs a unique seq per send; fall back to a
  // synthetic key that is unique per registration.
  const key = idempotencyKey || `anon:${msgId}:${qqPassiveReplyCount(msgId, adapterId) + 1}`
  const fields = {
    ...(eventId ? { event_id: eventId } : { msg_id: msgId }),
    msg_seq: qqPassiveMsgSeq(key),
  }
  const reservation: QQPassiveReservation = {
    adapterId,
    msgId,
    key,
    expiresAt,
    scene,
    maxReplies,
  }
  // A retry (same key) reproduces the same pair without consuming a slot.
  if (hasQQPassiveReply(msgId, key, adapterId)) return { fields, reservation }
  if (qqPassiveReplyCount(msgId, adapterId) >= maxReplies)
    throw new QQValidationError(
      `QQ passive reply exceeds the ${maxReplies}-reply limit; proactive push is unavailable`
    )
  if (reserve) registerQQPassiveReply(msgId, key, { adapterId, expiresAt })
  return { fields, reservation }
}

export function serializeOutbound(
  req: OutboundRequest,
  reserve = true,
  options: QQSendOptions = {}
): QQSendCall | null {
  if (JSON.stringify(req.segments).includes("<qqbot-at-everyone"))
    throw new QQValidationError("QQ broadcast mentions require a structured mention segment")
  const ref = req.conversationRef as {
    scene?: QQScene
    sceneId?: string
    msgId?: string
    eventId?: string
    receivedAt?: number
    qqMsgIndex?: string
    qqQuoteIndex?: string
    originScene?: QQScene
    originGroupOpenId?: string
    originMemberOpenId?: string
  }
  const scene = ref.scene
  const sceneId = ref.sceneId
  if (!scene || !sceneId) return null
  const groupToC2c = scene === "c2c" && ref.originScene === "group"
  if (ref.originScene !== undefined && !groupToC2c)
    throw new QQValidationError("QQ cross-scene reply is only supported from group to C2C")
  if (groupToC2c) {
    if (
      typeof ref.originGroupOpenId !== "string" ||
      !ref.originGroupOpenId.trim() ||
      typeof ref.originMemberOpenId !== "string" ||
      ref.originMemberOpenId !== sceneId
    )
      throw new QQValidationError(
        "QQ group-to-C2C reply must target the original group message sender"
      )
    if (req.replyTo)
      throw new QQValidationError("QQ group-to-C2C reply does not support cross-scene quoting")
  }
  const nativeQuoteScene = scene === "group" || scene === "c2c"
  const quoteTarget = nativeQuoteScene ? qqQuoteTarget(req) : undefined
  const quoteIndex = quoteTarget
    ? qqReferenceIndex(ref.qqQuoteIndex ?? (quoteTarget === ref.msgId ? ref.qqMsgIndex : undefined))
    : undefined
  const bodySegments =
    nativeQuoteScene && quoteIndex
      ? req.segments.filter((segment) => segment.type !== "reply")
      : req.segments

  const imageTextSegments = req.segments.filter(
    (segment) => segment.type === "card" && segment.card.kind === "image-text"
  )
  if (imageTextSegments.length && !nativeQuoteScene)
    throw new QQValidationError("QQ image-text cards require group/C2C scenes")
  if (
    imageTextSegments.length > 1 ||
    (imageTextSegments.length && bodySegments.some((segment) => segment !== imageTextSegments[0]))
  )
    throw new QQValidationError("QQ image-text cards require separate exclusive message parts")
  const imageTextSegment = imageTextSegments[0]
  const imageText =
    imageTextSegment?.type === "card" ? qqImageTextCard(imageTextSegment.card.payload) : undefined

  const cards = nativeQuoteScene
    ? req.segments.filter((s) => s.type === "card" && s.card.kind === "qq-keyboard")
    : []
  if (cards.length > 1) throw new QQValidationError("QQ requires separate keyboard message parts")
  const nativeCard =
    cards[0]?.type === "card" ? (cards[0].card.payload as Record<string, unknown>) : undefined
  let keyboard: ReturnType<typeof validateQQKeyboard> | undefined
  if (nativeCard) {
    try {
      keyboard = validateQQKeyboard(nativeCard.keyboard, scene as "group" | "c2c")
    } catch (error) {
      throw new QQValidationError(error instanceof Error ? error.message : "Invalid QQ keyboard")
    }
    if (nativeCard.content !== undefined && typeof nativeCard.content !== "string")
      throw new QQValidationError("QQ keyboard content must be text")
    if (
      nativeCard.markdown !== undefined &&
      (!nativeCard.markdown ||
        typeof nativeCard.markdown !== "object" ||
        typeof (nativeCard.markdown as { content?: unknown }).content !== "string")
    )
      throw new QQValidationError("QQ keyboard Markdown must have content")
    if (nativeCard.content && nativeCard.markdown)
      throw new QQValidationError("QQ content and Markdown are exclusive")
  }
  // QQ renders keyboards only on Markdown messages. Public text bodies are
  // literal content, so upgrading them must not activate Markdown syntax.
  const cardMarkdown = nativeCard
    ? ((nativeCard.markdown as { content?: string } | undefined)?.content ??
      escapeMarkdown(typeof nativeCard.content === "string" ? nativeCard.content : ""))
    : undefined
  const media = req.segments.filter(
    (segment) =>
      segment.type === "image" ||
      segment.type === "voice" ||
      segment.type === "video" ||
      segment.type === "file"
  )
  if (media.length > 1) throw new QQValidationError("QQ requires one media resource per message")
  const resource = media[0]
  const useMarkdown =
    (nativeQuoteScene ||
      ((scene === "channel" || scene === "direct") && options.guildMarkdownEnabled === true)) &&
    (req.segments.some((segment) => segment.type === "markdown") || cardMarkdown !== undefined)
  if (keyboard && resource)
    throw new QQValidationError("QQ keyboards and media require separate parts")
  if (useMarkdown && resource)
    throw new QQValidationError("QQ Markdown and media require separate message parts")
  let uploadSource: ReturnType<typeof qqBinarySource> | undefined
  if (resource) {
    if ((scene === "channel" || scene === "direct") && resource.type !== "image")
      throw new QQValidationError(`QQ ${scene} does not support ${resource.type} media`)
    uploadSource = qqBinarySource(resource)
    if ((scene === "channel" || scene === "direct") && uploadSource.binary)
      throw new QQValidationError("QQ guild images require a public HTTP(S) URL")
    if (
      resource.type === "voice" &&
      resource.mimeType &&
      !(
        scene === "group"
          ? ["audio/silk", "audio/x-silk", "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav"]
          : ["audio/silk", "audio/x-silk"]
      ).includes(resource.mimeType)
    )
      throw new QQValidationError("QQ voice resources must use SILK encoding")
  }
  const downgrades: SegmentDowngrade[] = []
  if (nativeCard?.fallback)
    downgrades.push({ from: "a2ui", to: "text", reason: "qq_a2ui_widgets_text_alternative" })
  for (const segment of req.segments)
    if (segment.type === "a2ui")
      downgrades.push({
        from: "a2ui",
        to: "text",
        reason: nativeQuoteScene ? "qq_a2ui_text_alternative" : "qq_a2ui_scene_unsupported",
      })
  const content = imageText
    ? ""
    : nativeCard
      ? (cardMarkdown ?? (nativeCard.content as string) ?? " ")
      : useMarkdown
        ? bodySegments
            .map((segment) =>
              segment.type === "markdown"
                ? segment.md
                : segment.type === "mention" && segment.audience === "all"
                  ? "<qqbot-at-everyone />"
                  : escapeMarkdown(buildQQContent([segment], downgrades))
            )
            .join("\n")
        : buildQQContent(
            bodySegments.filter((segment) => segment !== resource),
            downgrades
          )
  if (useMarkdown && !content.trim()) throw new QQValidationError("QQ Markdown content is empty")
  if (!useMarkdown) {
    for (const segment of req.segments) {
      if (segment.type === "markdown")
        downgrades.push({
          from: "markdown",
          to: "text",
          reason: "qq_markdown_scene_unsupported",
        })
    }
  }
  if (
    req.segments.some((segment) => segment.type === "mention" && segment.audience) &&
    scene !== "group"
  )
    throw new QQValidationError("QQ broadcast mentions require a group")
  if (req.segments.some((segment) => segment.type === "mention" && segment.audience === "online"))
    throw new QQValidationError("QQ online-only mentions are unsupported")
  if (req.sendOptions?.imagePolicy === "require-complete" && (!useMarkdown || !nativeQuoteScene))
    throw new QQValidationError("QQ strict image verification requires group/C2C native Markdown")
  const explicitPush =
    req.sendOptions?.mode === "proactive" || req.sendOptions?.mode === "reengagement"
  if (groupToC2c && explicitPush)
    throw new QQValidationError("QQ group-to-C2C reply must use passive reply mode")
  if (explicitPush && !nativeQuoteScene)
    throw new QQValidationError("QQ proactive delivery requires group or C2C")
  if (req.sendOptions?.mode === "reengagement" && scene !== "c2c")
    throw new QQValidationError("QQ reengagement requires C2C")
  const idempotencyKey = req.metadata?.idempotencyKey ?? ""
  if (ref.eventId && ref.msgId)
    throw new QQValidationError("QQ event_id and msg_id are mutually exclusive")
  if (ref.eventId && !nativeQuoteScene)
    throw new QQValidationError("QQ event replies require group/C2C")
  if (groupToC2c && (!ref.msgId || ref.eventId))
    throw new QQValidationError("QQ group-to-C2C reply requires a group msg_id")
  const msgId = explicitPush
    ? undefined
    : nativeQuoteScene
      ? ref.eventId
        ? `event:${ref.eventId}`
        : ref.msgId
      : (req.replyTo?.messageId ?? ref.msgId)
  if (!msgId && !explicitPush)
    throw new QQValidationError("QQ requires passive reply context; proactive push is unavailable")

  const adapterId =
    options.adapterId ??
    (typeof req.conversationRef.adapterId === "string" ? req.conversationRef.adapterId : "")
  const windowMs = ref.eventId
    ? 5 * 60_000
    : groupToC2c
      ? QQ_PASSIVE_WINDOW_MS.group
      : QQ_PASSIVE_WINDOW_MS[scene]
  const expiresAt = (typeof ref.receivedAt === "number" ? ref.receivedAt : Date.now()) + windowMs
  const maxReplies =
    scene === "group" || scene === "c2c"
      ? qqMaxPassiveReplies(scene, {
          elevatedGroupQuota: options.elevatedGroupQuota,
          originScene: ref.originScene,
        })
      : 0

  // Never remove an expired reply context: proactive push is unavailable.
  // A selected quote never renews or replaces the passive authorization.
  if (
    msgId &&
    (nativeQuoteScene || !req.replyTo?.messageId || req.replyTo.messageId === ref.msgId) &&
    typeof ref.receivedAt === "number" &&
    Date.now() - ref.receivedAt > windowMs
  ) {
    throw new QQValidationError(
      "QQ passive reply window has expired; proactive push is unavailable"
    )
  }
  if (req.replyTo && nativeQuoteScene && !quoteIndex)
    throw new QQValidationError("QQ native reply requires a known quote index in this conversation")
  const quoteFields = quoteIndex ? { message_reference: { message_id: quoteIndex } } : {}

  switch (scene) {
    case "group": {
      const passive = explicitPush
        ? undefined
        : passiveReplyFields(
            scene,
            adapterId,
            msgId!,
            idempotencyKey,
            reserve,
            expiresAt,
            maxReplies,
            ref.eventId
          )
      const call: QQSendCall = {
        ...(downgrades.length ? { downgrades } : {}),
        path: `/v2/groups/${encodeURIComponent(sceneId)}/messages`,
        payload: {
          ...(imageText
            ? {
                msg_type: 8,
                card: {
                  type: "tuwen",
                  content: {
                    title: imageText.title,
                    description: imageText.description,
                    url: imageText.url,
                    pic_url: imageText.imageUrl,
                  },
                },
              }
            : useMarkdown
              ? {
                  msg_type: 2,
                  markdown: {
                    content,
                    ...(req.sendOptions?.imagePolicy === "require-complete"
                      ? { force_verify_image_resource: true }
                      : {}),
                  },
                }
              : { content: resource ? content || " " : content, msg_type: resource ? 7 : 0 }),
          ...(explicitPush
            ? {
                msg_seq: qqPassiveMsgSeq(idempotencyKey),
                ...(req.sendOptions?.mode === "reengagement" ? { is_wakeup: true } : {}),
              }
            : passive!.fields),
          ...(keyboard ? { keyboard } : {}),
          ...quoteFields,
        },
        ...(resource
          ? {
              upload: {
                path: `/v2/groups/${encodeURIComponent(sceneId)}/files`,
                payload: {
                  file_type:
                    resource.type === "image"
                      ? 1
                      : resource.type === "video"
                        ? 2
                        : resource.type === "voice"
                          ? 3
                          : 4,
                  ...(uploadSource?.url ? { url: uploadSource.url } : {}),
                  ...(resource.type === "file" ? { file_name: uploadSource!.fileName } : {}),
                  srv_send_msg: false as const,
                },
                ...(uploadSource?.binary ? { binary: uploadSource.binary } : {}),
              },
            }
          : {}),
      }
      if (passive?.reservation) callPassiveReservations.set(call, passive.reservation)
      return call
    }
    case "c2c": {
      const passive = explicitPush
        ? undefined
        : passiveReplyFields(
            scene,
            adapterId,
            msgId!,
            idempotencyKey,
            reserve,
            expiresAt,
            maxReplies,
            ref.eventId
          )
      const call: QQSendCall = {
        ...(downgrades.length ? { downgrades } : {}),
        path: `/v2/users/${encodeURIComponent(sceneId)}/messages`,
        payload: {
          ...(imageText
            ? {
                msg_type: 8,
                card: {
                  type: "tuwen",
                  content: {
                    title: imageText.title,
                    description: imageText.description,
                    url: imageText.url,
                    pic_url: imageText.imageUrl,
                  },
                },
              }
            : useMarkdown
              ? {
                  msg_type: 2,
                  markdown: {
                    content,
                    ...(req.sendOptions?.imagePolicy === "require-complete"
                      ? { force_verify_image_resource: true }
                      : {}),
                  },
                }
              : { content: resource ? content || " " : content, msg_type: resource ? 7 : 0 }),
          ...(explicitPush
            ? {
                msg_seq: qqPassiveMsgSeq(idempotencyKey),
                ...(req.sendOptions?.mode === "reengagement" ? { is_wakeup: true } : {}),
              }
            : passive!.fields),
          ...(keyboard ? { keyboard } : {}),
          ...quoteFields,
        },
        ...(resource
          ? {
              upload: {
                path: `/v2/users/${encodeURIComponent(sceneId)}/files`,
                payload: {
                  file_type:
                    resource.type === "image"
                      ? 1
                      : resource.type === "video"
                        ? 2
                        : resource.type === "voice"
                          ? 3
                          : 4,
                  ...(uploadSource?.url ? { url: uploadSource.url } : {}),
                  ...(resource.type === "file" ? { file_name: uploadSource!.fileName } : {}),
                  srv_send_msg: false as const,
                },
                ...(uploadSource?.binary ? { binary: uploadSource.binary } : {}),
              },
            }
          : {}),
      }
      if (passive?.reservation) callPassiveReservations.set(call, passive.reservation)
      return call
    }
    // The guild (channel/direct) v1 endpoints take msg_id only — no msg_seq.
    case "channel":
      return {
        ...(downgrades.length ? { downgrades } : {}),
        path: `/channels/${encodeURIComponent(sceneId)}/messages`,
        payload: {
          ...(useMarkdown ? { markdown: { content } } : { content }),
          ...(resource ? { image: resource.url } : {}),
          ...(msgId ? { msg_id: msgId } : {}),
        },
      }
    case "direct":
      return {
        ...(downgrades.length ? { downgrades } : {}),
        path: `/dms/${encodeURIComponent(sceneId)}/messages`,
        payload: {
          ...(useMarkdown ? { markdown: { content } } : { content }),
          ...(resource ? { image: resource.url } : {}),
          ...(msgId ? { msg_id: msgId } : {}),
        },
      }
  }
}

/** Preserve order across QQ's exclusive Markdown/media message types. */
export function serializeOutboundParts(
  req: OutboundRequest,
  reserve = true,
  options: QQSendOptions = {}
): QQSendCall[] {
  const parts: MessageSegment[][] = []
  let current: MessageSegment[] = []
  const scene = (req.conversationRef as { scene?: QQScene }).scene
  const nativeQuoteScene = scene === "group" || scene === "c2c"
  const nativeMarkdown =
    nativeQuoteScene ||
    ((scene === "channel" || scene === "direct") && options.guildMarkdownEnabled === true)
  if (nativeQuoteScene) {
    const target = qqQuoteTarget(req)
    const index = qqReferenceIndex(
      req.conversationRef.qqQuoteIndex ??
        (target === req.conversationRef.msgId ? req.conversationRef.qqMsgIndex : undefined)
    )
    if (index)
      req = {
        ...req,
        ...(target ? { replyTo: { messageId: target } } : {}),
        segments: req.segments.filter((segment) => segment.type !== "reply"),
      }
  }
  for (const segment of req.segments) {
    if (
      nativeQuoteScene &&
      segment.type === "card" &&
      ["qq-keyboard", "image-text"].includes(segment.card.kind)
    ) {
      if (current.length) parts.push(current)
      current = []
      parts.push([segment])
      continue
    }
    const media =
      segment.type === "image" ||
      segment.type === "voice" ||
      segment.type === "video" ||
      segment.type === "file"
    if (nativeMarkdown && media && current.some((part) => part.type === "markdown")) {
      parts.push(current)
      current = []
    }
    current.push(segment)
    if (media) {
      parts.push(current)
      current = []
    }
  }
  if (current.length) parts.push(current)
  if (!parts.length) throw new QQValidationError("QQ message is empty")
  const requests = parts.map((segments, index) => ({
    ...req,
    segments,
    metadata: {
      ...req.metadata,
      idempotencyKey:
        parts.length === 1
          ? req.metadata.idempotencyKey
          : `${req.metadata.idempotencyKey}:part:${index}`,
    },
  }))
  const preview = requests.map((part) => serializeOutbound(part, false, options))
  if (preview.some((call) => !call))
    throw new QQValidationError("QQ send: unaddressable conversationRef")
  const ref = req.conversationRef as {
    scene?: QQScene
    msgId?: string
    eventId?: string
    originScene?: QQScene
  }
  const msgId = nativeQuoteScene
    ? ref.eventId
      ? `event:${ref.eventId}`
      : ref.msgId
    : (req.replyTo?.messageId ?? ref.msgId)
  const adapterId =
    options.adapterId ??
    (typeof req.conversationRef.adapterId === "string" ? req.conversationRef.adapterId : "")
  if (
    (!req.sendOptions?.mode || req.sendOptions.mode === "reply") &&
    msgId &&
    (ref.scene === "group" || ref.scene === "c2c")
  ) {
    const cap = qqMaxPassiveReplies(ref.scene, {
      elevatedGroupQuota: options.elevatedGroupQuota,
      originScene: ref.originScene,
    })
    const newKeys = requests.filter(
      (part) => !hasQQPassiveReply(msgId, part.metadata.idempotencyKey, adapterId)
    ).length
    if (qqPassiveReplyCount(msgId, adapterId) + newKeys > cap)
      throw new QQValidationError(`QQ multipart message exceeds the remaining ${cap}-reply limit`)
  }
  return reserve
    ? requests.map((part) => serializeOutbound(part, true, options)!)
    : (preview as QQSendCall[])
}

// ---------------------------------------------------------------------------
// Platform message ids — `${scene}:${sceneId}:${id}`
// ---------------------------------------------------------------------------

/**
 * `send()` returns a composite platform message id because every QQ mutation
 * endpoint (delete / reaction) is scene-scoped: the bare `id` QQ returns is
 * useless without the scene and the addressing id it was posted under.
 */
export interface DecodedQQMessageId {
  scene: QQScene
  sceneId: string
  id: string
}

const QQ_SCENES: readonly QQScene[] = ["group", "c2c", "channel", "direct"]

/**
 * Decode a composite id produced by {@link encodeQQMessageId}. Returns null
 * for a bare id (pre-existing rows sent before the composite encoding, or a
 * caller passing QQ's raw id) — the caller must fail loudly, not guess.
 */
export function decodeQQMessageId(messageId: string): DecodedQQMessageId | null {
  const first = messageId.indexOf(":")
  if (first <= 0) return null
  const scene = messageId.slice(0, first)
  if (!QQ_SCENES.includes(scene as QQScene)) return null
  const rest = messageId.slice(first + 1)
  const second = rest.indexOf(":")
  if (second <= 0 || second === rest.length - 1) return null
  return { scene: scene as QQScene, sceneId: rest.slice(0, second), id: rest.slice(second + 1) }
}

export interface QQMutationCall {
  method: "POST" | "PUT" | "DELETE"
  path: string
  payload?: Record<string, unknown>
}

/**
 * Recall an already-sent message. Per-scene endpoints:
 *   - group   → DELETE /v2/groups/{group_openid}/messages/{message_id}
 *   - c2c     → DELETE /v2/users/{openid}/messages/{message_id}
 *   - channel → DELETE /channels/{channel_id}/messages/{message_id}?hidetip=false
 *   - direct  → DELETE /dms/{guild_id}/messages/{message_id}?hidetip=false
 * The guild endpoints take `hidetip` (whether to hide the "message recalled"
 * tip); we keep the tip visible so the recall is not silent for the user.
 */
export function serializeDelete(decoded: DecodedQQMessageId): QQMutationCall {
  const sceneId = encodeURIComponent(decoded.sceneId)
  const id = encodeURIComponent(decoded.id)
  switch (decoded.scene) {
    case "group":
      return { method: "DELETE", path: `/v2/groups/${sceneId}/messages/${id}` }
    case "c2c":
      return { method: "DELETE", path: `/v2/users/${sceneId}/messages/${id}` }
    case "channel":
      return { method: "DELETE", path: `/channels/${sceneId}/messages/${id}?hidetip=false` }
    case "direct":
      return { method: "DELETE", path: `/dms/${sceneId}/messages/${id}?hidetip=false` }
  }
}

/**
 * Parse the adapter-level `emojiType` for QQ channel reactions. QQ addresses
 * an emoji by `{type}/{id}` (type 1 = system emoji, type 2 = emoji character
 * code point); the connector contract carries it as a single string
 * `"<type>:<id>"`. Throws on anything else.
 */
export function parseQQEmojiType(emojiType: string): { type: string; id: string } {
  const idx = emojiType.indexOf(":")
  if (idx <= 0 || idx === emojiType.length - 1) {
    throw new Error(`QQ reaction emojiType must be "<type>:<id>", got "${emojiType}"`)
  }
  return { type: emojiType.slice(0, idx), id: emojiType.slice(idx + 1) }
}

/**
 * Reactions exist ONLY in the guild `channel` scene:
 *   PUT    /channels/{channel_id}/messages/{message_id}/reactions/{type}/{id}
 *   DELETE /channels/{channel_id}/messages/{message_id}/reactions/{type}/{id}
 * Group / C2C / direct messages cannot be reacted to by a bot — the adapter
 * throws `unsupported` for those scenes before reaching this helper.
 */
export function serializeReaction(
  channelId: string,
  messageId: string,
  emojiType: string,
  action: "add" | "remove"
): QQMutationCall {
  const emoji = parseQQEmojiType(emojiType)
  return {
    method: action === "add" ? "PUT" : "DELETE",
    path: `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji.type)}/${encodeURIComponent(emoji.id)}`,
  }
}

/** Seconds the "typing" indicator bubble stays visible on the C2C client. */
export const QQ_TYPING_INPUT_SECONDS = 60

/**
 * Typing indicator — C2C ONLY. It is a passive reply of
 * `msg_type: 6` (`input_notify`), so it needs a live inbound `msg_id` inside
 * the 60-minute C2C window and CONSUMES one of that msg_id's 5 passive-reply
 * slots. `msg_seq` is derived from a synthetic key so the indicator's pair
 * never collides with the actual reply's.
 */
export function serializeTyping(openid: string, msgId: string, msgSeq: number): QQMutationCall {
  return {
    method: "POST",
    path: `/v2/users/${encodeURIComponent(openid)}/messages`,
    payload: {
      msg_type: 6,
      input_notify: { input_type: 1, input_second: QQ_TYPING_INPUT_SECONDS },
      msg_id: msgId,
      msg_seq: msgSeq,
    },
  }
}
