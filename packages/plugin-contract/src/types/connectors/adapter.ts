import type { PlatformKind } from "./platform-kind"
import type { A2UICapabilityMatrix, Capability } from "./capability"
import type {
  ChatMembersInput,
  ChatMembersResult,
  ContactCandidate,
  CreateChatInput,
  CreateChatResult,
  ResolveContactsInput,
  UpdateChatInput,
} from "./chat-management"
import type {
  ConversationDeliveryTarget,
  ConversationReference,
  NormalizedInboundEvent,
} from "./event"
import type { OutboundRequest, OutboundResult } from "./outbound"
import type { PresenceStatusInput } from "./presence"
import type { RoomMemberRead, RoomMemberReadOptions } from "./room-members"
import type { RunPresentationDriver } from "../execution/run"
import type { ConnectorRuntimeCapabilityMatrix } from "./runtime-capability"

export type TransportMode =
  "longpoll" | "webhook" | "reverse-ws" | "forward-ws" | "gateway" | "imap-smtp" | "stub" // tests only

export interface AdapterMeta {
  type: PlatformKind
  displayName: string
  version: string
  capabilities: readonly Capability[]
  transportModes: readonly TransportMode[]
  /** JSON Schema (draft-07) describing the per-instance settings shape. Drives the auto-generated form. */
  configSchema: object
}

export type AdapterHealthState = "starting" | "running" | "degraded" | "down"

export interface AdapterHealth {
  state: AdapterHealthState
  reason?: string
  /** Wall-clock timestamp of the last successful inbound or outbound. */
  lastActivityAt?: number
}

export interface AdapterLogger {
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>): void
}

/** Keyring helpers scoped to one adapter instance. Backed by Tauri keyring on desktop, refused on web. */
export interface AdapterSecrets {
  get(name: string): Promise<string | null>
  set(name: string, value: string): Promise<void>
  delete(name: string): Promise<void>
  list(): Promise<string[]>
}

export interface AdapterAttachmentRef {
  /**
   * Outbound uploads: the platform-side URL of the uploaded file.
   *
   * Inbound cache fetches: an opaque `cognia-attachment:<cacheKey>` handle,
   * NOT a path. The connector cache holds encrypted envelopes only — there is
   * no decrypted file to point at, and bytes come back through
   * `ctx.tauri.readAttachment`. (This field used to promise a
   * `convertFileSrc`-able path, which required writing every attachment to
   * disk in the clear.)
   */
  localUrl: string
  /** Original platform-side reference (e.g. Telegram file_id). */
  remoteRef: string
  /** Inbound cache fetches only: the handle Rust deletes by. */
  cacheKey?: string
}

export interface AttachmentDescriptor {
  url: string
  name?: string
  mimeType?: string
  sizeBytes?: number
}

export interface HistoryFetchOpts {
  before?: string
  after?: string
  max?: number
  /**
   * Include what this bot itself posted. An adapter whose history already does
   * may ignore it; without it one may leave those messages out.
   */
  includeOwn?: boolean
}

export type PlatformHistoryCursor =
  | {
      kind: "timestamp"
      beforeTimestamp?: number
      afterTimestamp?: number
      pageToken?: string
    }
  | { kind: "message_id"; beforeMessageId?: string; afterMessageId?: string; pageToken?: string }

export interface HistoryPage {
  events: NormalizedInboundEvent[]
  nextCursor?: PlatformHistoryCursor
}

/**
 * A single incremental reply chunk pushed to the platform while the
 * assistant turn is still generating. Carried by the optional
 * {@link PlatformAdapter.streamReply} method.
 *
 * `conversationRef` is the inbound event's opaque ref (the same one the
 * authoritative final message flows through via `send()`), so the adapter
 * can derive a stable platform-side stream id and correlate the live
 * preview frames with the terminal `send()`. `text` is the accumulated
 * reply so far — adapters that update a single platform-side message in
 * place (WeCom 智能机器人 `aibot_respond_msg` stream frames) replace the
 * content on each call rather than appending.
 */
export interface StreamReplyRequest {
  /** Explicit non-passive streams use the same delivery intent as their queued final. */
  sendOptions?: OutboundRequest["sendOptions"]
  /** Logical destination, resolved to the host's stored target before plugin streaming. */
  conversationKey?: string
  conversationRef: ConversationReference
  /** Per-capture identity shared with the authoritative final request. */
  streamKey?: string
  /** Accumulated assistant reply text so far (full text, not a delta). */
  text: string
}

export interface AdapterContext {
  /** Reject on failed admission. The legacy requireAcceptance option is now implicit. */
  emit: (event: NormalizedInboundEvent, options?: { requireAcceptance?: boolean }) => Promise<void>
  /** Reach into Rust-side connectors_* commands. */
  tauri: {
    httpRequest: (req: TauriHttpRequest) => Promise<TauriHttpResponse>
    openWs: (req: TauriWsRequest) => Promise<TauriWsHandle>
    fetchAttachment: (adapterId: string, remoteRef: string) => Promise<AdapterAttachmentRef>
    bindWebhookRoute: (adapterId: string, path: string) => Promise<void>
    unbindWebhookRoute: (adapterId: string, path: string) => Promise<void>
    /** Resolve the public URL prefix the user pasted into the platform. */
    publicBaseUrl: () => Promise<string | null>
  }
  secrets: AdapterSecrets
  logger: AdapterLogger
  /** Aborts when the adapter stops; long-running loops should respect this. */
  signal: AbortSignal
  /** This instance's id; convenience accessor. */
  adapterId: string
}

export interface TauriHttpRequest {
  url: string
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

export interface TauriHttpResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export interface TauriWsRequest {
  url: string
  headers?: Record<string, string>
}

export interface TauriWsHandle {
  /** Stable handle id. Renderer subscribes to `connectors://ws/<id>` events. */
  id: string
  send: (data: string) => Promise<void>
  close: () => Promise<void>
}

/**
 * Reference to a platform reaction, returned by `addReaction` so the same
 * reaction can later be removed. `reactionId` is absent when the platform's
 * reaction API doesn't surface a handle.
 */
export interface ReactionRef {
  reactionId?: string
}

/** One reader of a message, from `getReadReceipt`. */
export interface MessageReader {
  /** Platform user id (open_id on Lark). */
  userId: string
  /** Unix ms when the user read the message, when the platform reports it. */
  readAt?: number
}

/** Read-receipt snapshot for a single message. */
export interface ReadReceipt {
  readers: MessageReader[]
  /** True when the platform paginated and more readers exist beyond this page. */
  hasMore: boolean
}

/** What {@link PlatformAdapter.messageRoute} answers. */
export type MessageRoute = "within" | "elsewhere" | "unknown"

/** What the host knows of a conversation when it asks {@link PlatformAdapter.messageRoute}. */
export interface MessageRouteEvidence {
  /**
   * Platform chat ids the host's own deliveries through this conversation
   * landed in, as the adapter reported them ({@link OutboundResult.platformChatId}).
   * A reference that names a person rather than a chat (a Lark open id) has
   * its chat known only this way.
   */
  landedChatIds: readonly string[]
}

/** Urgent (加急) escalation channel for {@link PlatformAdapter.sendUrgent}. */
export type UrgentChannel = "app" | "sms" | "phone"

/**
 * Input for {@link PlatformAdapter.forwardMessage}. Provide EITHER a single
 * `messageId` (plain forward) OR `messageIds` (merge-forward several messages
 * into one combined card). `target` is a conversation key
 * (`platform:adapterId:channelId`) or a raw platform receive id.
 */
export interface ForwardMessageInput {
  messageId?: string
  messageIds?: string[]
  target: string
}

/** Host-owned persistence callbacks, separate from cloneable/untrusted request payloads. */
export interface AdapterSendOptions {
  /** Host-only delivery identity; never copied from OutboundRequest metadata. */
  executionIdentity?: { sessionId: string; runId: string }
  /** In-memory Host UI proof; serialized values cannot grant. */
  localAuthorization?: symbol
  /** Ordered prefix of confirmed outbound pages or attachments for this job. */
  deliveredParts?: Array<{ id?: string; chatId?: string }>
  onPartDelivered?: (part: { id?: string; chatId?: string }) => Promise<void>
  onPendingReceipt?: (receipt: { id: string }) => Promise<void>
}

export interface PlatformAdapter {
  /** Explicit caller-initiated encrypted room-key backup; recovery keys are secrets. */
  readonly crossSigning?: {
    bootstrap(auth?: Record<string, unknown>): Promise<{
      hasMaster: boolean
      hasSelfSigning: boolean
      hasUserSigning: boolean
      masterKey: string | null
      identityVerified: boolean
      deviceCrossSigned: boolean
      deviceTrusted: boolean
    }>
    status(
      userId?: string,
      deviceId?: string
    ): Promise<{
      hasMaster: boolean
      hasSelfSigning: boolean
      hasUserSigning: boolean
      masterKey: string | null
      identityVerified: boolean
      deviceCrossSigned: boolean
      deviceTrusted: boolean
    }>
  }
  /** Caller compares SAS / scans QR and explicitly confirms; never auto-trust. */
  readonly verification?: {
    /** Refresh signed keys only after proof completion; does not confirm SAS or QR. */
    refreshTrust(
      userId: string,
      flowId: string
    ): ReturnType<NonNullable<PlatformAdapter["verification"]>["interact"]>
    pending(userId: string): Promise<
      Array<{
        flowId: string
        userId: string
        deviceId: string | null
        state: string
        deviceVerified: boolean
      }>
    >
    interact(input: {
      action:
        | "request"
        | "status"
        | "accept"
        | "startSas"
        | "acceptSas"
        | "confirmSas"
        | "generateQr"
        | "scanQr"
        | "confirmQr"
        | "cancel"
      userId: string
      deviceId?: string
      flowId?: string
      qrBytes?: number[]
    }): Promise<{
      flowId: string
      userId: string
      deviceId: string | null
      state: "requested" | "ready" | "sas" | "qr" | "done" | "cancelled"
      deviceVerified: boolean
      decimals?: [number, number, number] | null
      emojiIndices?: number[] | null
      confirmed?: boolean
      scanned?: boolean
      qrBytes?: number[]
      qrImage?: { size: number; modules: boolean[] }
      sasStartedByUs?: boolean
    }>
  }
  readonly keyBackup?: {
    create(): Promise<{ version: string; recoveryKey: string }>
    restore(
      recoveryKey: string,
      version?: string
    ): Promise<{ version: string; imported: number; total: number }>
  }

  readonly meta: AdapterMeta
  readonly id: string
  /** Optional, capability-gated reusable assets, publication and administration. */
  readonly management?: import("./management").ConnectorManagement

  /** Host sink proof using existing bot-visible chat metadata; never a permission-list read. */
  resolvePersonalAudience?(
    conversationKey: string
  ): Promise<import("../execution/personal-sink").SinkAudienceV1>
  /** Open exactly one private peer conversation; Host must verify the connected owner first. */
  personalDirectConversation?(remoteUserId: string): Promise<string | undefined>

  start(ctx: AdapterContext): Promise<void>
  stop(): Promise<void>
  health(): AdapterHealth

  /**
   * Native projection for durable execution runs. This is also the TypeScript
   * connector-plugin extension contract; the plugin bridge preserves the
   * driver by identity. Absence selects the generic A2UI/edit/append fallback.
   * Snapshot labels and targets are already IM-safe and must not be replaced
   * with raw prompts, tool input/output, commands, queries, or error bodies.
   */
  readonly runPresentation?: RunPresentationDriver
  /**
   * Explicit runtime/presentation degradation contract for built-in and
   * TypeScript plugin adapters. Declare actual capabilities; callers must not
   * infer message editing support from the presence of a platform message id.
   */
  readonly runtimeCapabilities?: ConnectorRuntimeCapabilityMatrix
  /** Native cursor domain expected by the legacy history stream. */
  readonly historyCursorKind?: "message_id" | "timestamp"

  send(req: OutboundRequest, options?: AdapterSendOptions): Promise<OutboundResult>
  /** Encoded voice formats accepted in this destination; absent means unknown. */
  voiceFormats?(conversationRef: ConversationReference): readonly string[]
  /**
   * Build a governed private-reply destination targeting the original sender
   * of a group message (for example, QQ Official's group-to-C2C passive reply
   * sharing the group `msg_id` quota). Returns `null` when this adapter does
   * not support cross-scene private replies from the supplied context.
   */
  buildGroupPrivateReplyTarget?(input: {
    groupConversationKey: string
    groupConversationRef: ConversationReference
    recipientUserId?: string
    sourceMessageId?: string
  }): Promise<{
    conversationKey: string
    conversationRef: ConversationReference
    deliveryTarget: ConversationDeliveryTarget
    recipientUserId: string
  } | null>
  /**
   * Stream an incremental reply chunk to the platform while the assistant
   * turn is still generating (WeCom `aibot_respond_msg` or QQ C2C
   * `stream_messages`). Optional — only adapters whose
   * platform supports updating a message in place implement it.
   *
   * The connector runtime calls this from `runAndCapture`'s `onPartial`
   * callback ONLY when (a) the target adapter implements `streamReply` and
   * (b) the turn is a live reply (the inbound `conversationRef` is still
   * correlatable). The authoritative final message ALWAYS flows through the
   * durable outbound queue via `send()`; `streamReply` is a best-effort live
   * preview. QQ uses `streamKey` to correlate the queued final with its
   * acknowledged platform stream; ambiguous writes require reconciliation.
   * A throwing `streamReply` must never break the turn — callers swallow it.
   */
  streamReply?(req: StreamReplyRequest): Promise<void>
  /** Close a cancelled/failed capture using only already accepted safe content. */
  cancelStreamReply?(req: {
    conversationRef: ConversationReference
    streamKey: string
    sendOptions?: OutboundRequest["sendOptions"]
  }): Promise<void>
  edit?(messageId: string, patch: OutboundRequest): Promise<OutboundResult>
  delete?(messageId: string): Promise<void>
  /**
   * Where a delivery through `conversationRef` lands when it replies to
   * (`replyTo.messageId`) or edits (`editTargetMessageId`, {@link edit})
   * `messageId`: inside that reference's chat, in another chat, or not
   * known. On some platforms the message id alone picks the chat (Lark's
   * reply and edit endpoints), or a composite id names its own chat (an
   * edit's `chatId:messageId`), so a request could reach a chat other than
   * the one it names.
   *
   * The host asks before it lets a plugin's request point at a message it
   * has no record of in that conversation (ADR-0239); `"unknown"` and an
   * absent method refuse it. Answer `"within"` only when the platform keeps
   * the delivery in the reference's chat whatever the id says. Throw when
   * the platform cannot be asked now (a network error, a rate limit): a
   * queued delivery is then placed again just before it is sent.
   * `evidence` carries what the host recorded of the conversation.
   */
  messageRoute?(
    messageId: string,
    use: "reply" | "edit",
    conversationRef: ConversationReference,
    evidence?: MessageRouteEvidence
  ): Promise<MessageRoute>
  /** Delete a recipient-only Lark card through its distinct ephemeral lifecycle. */
  deleteEphemeralCard?(messageId: string): Promise<void>
  /**
   * Add an emoji reaction to an existing platform message. `emojiType` is
   * the platform's reaction code (Lark reaction type like "THUMBSUP") or a
   * unicode emoji, adapter-interpreted. Optional — only platforms with a
   * reaction API implement it; callers treat absence as unsupported.
   *
   * Returns a {@link ReactionRef} carrying the platform reaction id (when the
   * platform surfaces one) so the same reaction can later be removed via
   * {@link removeReaction}. Legacy callers that ignore the return value are
   * unaffected.
   */
  addReaction?(messageId: string, emojiType: string): Promise<ReactionRef | void>
  /**
   * Remove a previously added reaction by its platform reaction id (obtained
   * from {@link addReaction}). Optional; paired with the same `send.reaction`
   * capability. Callers treat absence as unsupported.
   */
  removeReaction?(messageId: string, reactionId: string): Promise<void>
  /**
   * Forward an existing message (`input.messageId`) — or merge-forward several
   * (`input.messageIds`) as one combined card — into another conversation.
   * Optional; declared alongside the `forward` capability. Returns the same
   * `{ ok, platformMessageId, error }` shape as {@link send}.
   */
  forwardMessage?(input: ForwardMessageInput): Promise<OutboundResult>
  /**
   * Escalate an already-sent message to the given users via an urgent channel
   * (Feishu 加急: in-app / SMS / phone). Optional; declared alongside the
   * `urgent` capability. NOTE: requires an elevated platform scope
   * (`im:message.urgent*` on Lark) that many bots lack — callers surface a
   * scope error to the operator.
   */
  sendUrgent?(messageId: string, userIds: string[], via?: UrgentChannel): Promise<void>
  /**
   * Query who has read an already-sent message (read receipts). Optional
   * feedback surface — only platforms with a read-user API implement it
   * (Feishu `GET /im/v1/messages/:id/read_users`). Callers treat absence as
   * "read state unknown".
   */
  getReadReceipt?(messageId: string): Promise<ReadReceipt>
  setTyping?(conversationKey: string, on: boolean): Promise<void>
  uploadFile?(file: AttachmentDescriptor): Promise<AdapterAttachmentRef>
  fetchHistory?(
    conversationKey: string,
    opts: HistoryFetchOpts
  ): AsyncIterable<NormalizedInboundEvent>
  /**
   * Durable history contract. The complete delivery target is mandatory so
   * adapters never reverse-engineer a destination from an opaque key.
   */
  fetchHistoryPage?(
    target: ConversationDeliveryTarget,
    cursor: PlatformHistoryCursor | undefined,
    opts: { max: number }
  ): Promise<HistoryPage>
  refreshCredentials?(): Promise<void>
  /**
   * Surface a short, periodically refreshed status text on the platform
   * (Lark 系统状态 badge, Slack `users.profile.set`, Discord gateway
   * presence). Optional — only adapters whose platform exposes a status
   * API implement it; they must also declare the `presence.status`
   * capability. Callers treat a throw as a soft failure (audited, retried
   * on the next refresh tick) — it must never break another flow.
   */
  setPresenceStatus?(input: PresenceStatusInput): Promise<void>
  /**
   * Pin a platform message so a periodically edited card stays visible at
   * the top of a conversation. Optional; paired with the `pin` capability.
   */
  pinMessage?(conversationKey: string, messageId: string): Promise<void>
  /**
   * Remove a previously pinned message. Optional; paired with the same `pin`
   * capability. Callers treat absence as unsupported.
   */
  unpinMessage?(messageId: string): Promise<void>
  /**
   * Chat management (W2 multi-bot) — all optional, each paired with a
   * capability flag the adapter must also declare:
   *   `createChat` ↔ `chat.create`, `addChatMembers`/`removeChatMembers` ↔
   *   `chat.members`, `updateChat` ↔ `chat.update`, `resolveContacts` ↔
   *   `contact.resolve`.
   * Consumed by the platform-neutral `im.*` built-in skills through
   * `getRunningAdapter(adapterId)` — never through platform-specific paths.
   * Permission failures throw `ChatManagementScopeError` so callers can
   * surface the missing console scope to the operator.
   */
  createChat?(input: CreateChatInput): Promise<CreateChatResult>
  addChatMembers?(input: ChatMembersInput): Promise<ChatMembersResult>
  removeChatMembers?(input: ChatMembersInput): Promise<ChatMembersResult>
  updateChat?(input: UpdateChatInput): Promise<void>
  resolveContacts?(input: ResolveContactsInput): Promise<ContactCandidate[]>
  /**
   * Who is in a conversation (ADR-0177 batch 4). Optional, paired with the
   * `chat.members.read` capability. `full` when the platform listed every
   * member, `partial` when it gives only a count and/or the admins or the
   * list passed `options.maxMembers`. Read by the room roster on the host
   * (`lib/connectors/room-roster.ts`), never on a hot path: a throw leaves the
   * conversation's last roster in place.
   */
  readRoomMembers?(
    target: ConversationDeliveryTarget,
    options: RoomMemberReadOptions
  ): Promise<RoomMemberRead>
  /**
   * Per-adapter A2UI projection matrix. Returned synchronously so
   * `build-options.ts:resolveSendOptions` can inject a capability-aware
   * system prompt without an async fan-out at every send.
   *
   * Adapters that do not implement any native A2UI projection should still
   * return a matrix where everything defaults to `"fallback"` — the
   * assistant remains free to emit A2UI, but every component will degrade
   * to `plainTextMirror`. Returning `undefined` is reserved for the `stub`
   * adapter used in tests.
   */
  a2uiCapability(): A2UICapabilityMatrix
  /**
   * Declare which built-in skill families this adapter can serve in v1
   * (ADR-0026). Read at adapter start and cached on
   * `AdapterInstanceRow.lastKnownSkillCapabilities` so the hot send
   * path (build-options) doesn't pay for a registry walk per turn.
   *
   * Adapters that don't expose any built-in skill family return `[]`.
   * The return shape lives in `types/connectors/skill-capability.ts`.
   *
   * Optional for backward compat — adapters that haven't been updated
   * are treated as "no built-in skill capabilities" by the resolver.
   */
  platformSkillCapabilities?(): readonly import("./skill-capability").PlatformSkillCapability[]
}
