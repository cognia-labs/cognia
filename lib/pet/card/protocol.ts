// The pet card's conversation bridge (ADR-0273 §5, plan §4.2). The card is a
// view over the main window's runtime: the main window alone holds the account
// database and the chat runtime, so the card asks it for every read beyond the
// broadcast `claude://message` frames and for every write. This file is the
// wire: message shapes, the limits, and the decoders both sides run on what
// they receive. Pure, so the card window loads it without the chat runtime.
//
// Transport is a same-origin `BroadcastChannel` (`PET_CARD_CHANNEL`), the one
// the figure bridge (`lib/pet/figure/bridge.ts`) already rides between these
// windows. Values travel by structured clone, so media bytes cross as a
// `Uint8Array` with no encoding.
//
// Card → main: `request` (`requestId`, `source: "pet-card"`, a `kind`).
// Main → card: `result` (the answer to one request) and `event` (`ready` when
// the main side starts, `conversation-changed`, `state`, `approvals`,
// `attachment`, `dictation`, `activity`, `call`).
//
// Every request that names the conversation carries the `conversationId` the
// card is showing. The main window refuses a mismatch with
// `conversation-changed` instead of acting on whatever conversation is the
// pet's now: a clear or a pet change between the card's read and its write must
// not send the card's words into a conversation the card is not showing.

import type { UIMessage } from "ai"
import type {
  ApprovalDecision,
  Character,
  PendingApproval,
  SessionTimelinePage,
  SessionTurnMessagesPage,
  SessionTurnMessagesRequest,
} from "@cognia/agent-config-types"
import {
  TRANSCRIPT_DETAIL_PAGE_MAX,
  TRANSCRIPT_TIMELINE_PAGE_MAX,
} from "@cognia/agent-config-types"
import type { ComposerImageInput } from "@/lib/chat/attachments/image-input"
import type { SessionMessageLocation } from "@/lib/chat/transcript/source"
import type { PetDeliverySource } from "@cognia/plugin-contract/types/pet/index"
import {
  decodePetActivity,
  PET_ACTIVITY_SECTION_MAX,
  type PetActivity,
} from "@/lib/pet/activity/tray"
import {
  isLiveVoiceCallAvailability,
  isLiveVoiceCallFailure,
  isLiveVoiceCallPhase,
  type LiveVoiceCallAvailability,
} from "@/lib/runtime/live-voice-call"
import type {
  LiveVoiceCallHandOver,
  LiveVoiceCallHandOverDecision,
  LiveVoiceCallPlan,
  LiveVoiceCallReport,
  LiveVoiceCallSession,
  LiveVoiceCallSessionRequest,
  LiveVoiceCallToolRequest,
  LiveVoiceCallToolResult,
  LiveVoiceCallTranscript,
  LiveVoiceCallUpdate,
} from "@/lib/voice/live/call"
import type { AnnouncementEnd, HeardUtterance } from "@/lib/voice/live/controller"
import type { PetTopicStanding } from "@/types/pet/push"
import type { OutboundAttachmentRefusal } from "@/lib/chat/attachments/prepare-outbound"
import {
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_VIDEO_SOURCE_MAX_BYTES,
} from "@/lib/chat/attachments/prepare"

/** The `BroadcastChannel` name both window sides share. */
export const PET_CARD_CHANNEL = "cognia-pet-card"
/** The only `source` the main window answers. */
export const PET_CARD_SOURCE = "pet-card"
/** How long the card waits for one answer before it shows a retryable error. */
export const PET_CARD_REQUEST_TIMEOUT_MS = 10_000
/** The card's connection retries after a timed-out snapshot, then "open the main window". */
export const PET_CARD_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 7_000]
/**
 * The card holds the pet conversation open in the main window by a lease it
 * renews (`presence`). A card that crashed stops renewing, and the main window
 * lets the pane go after the lease runs out, so an approval is never parked on
 * a card that will not answer it.
 */
export const PET_CARD_PRESENCE_TTL_MS = 45_000
export const PET_CARD_PRESENCE_RENEW_MS = 15_000
/** The pane id the card's lease holds in the chat store (`retainPane`). */
export const PET_CARD_PANE_ID = "pet-card"

/**
 * How much of a file one `attachmentChunk` carries. The channel is in-process
 * and carries bytes unencoded, so this only bounds how long one message holds
 * either window; it is unrelated to the companion RPC's body ceiling.
 */
export const PET_CARD_ATTACHMENT_CHUNK_BYTES = 1024 * 1024

const ID_MAX = 512
const FILENAME_MAX = 1024
const MEDIA_TYPE_MAX = 256
const HASH_MAX = 256
const CODE_MAX = 64

/** Where `openInMain` takes the person. */
export type PetCardOpenTarget =
  | "conversation"
  | "pet-settings"
  | "pet-pushes"
  | "pet-deliveries"
  /** What the voice call handed over: the task that asks for something first. */
  | "call-tasks"
  /** The list to choose the window for the voice call's desktop tasks from. */
  | "call-window"

/** What the card offers in the picker when there is no pet. */
export interface PetCardPickerOption {
  characterId: string
  name: string
  avatarColor: string
  avatarEmoji?: string
}

export interface PetCardPickerOptions {
  characters: PetCardPickerOption[]
}

/** Make an existing agent the pet, or create one from the template (an empty name takes the default). */
export type PetCardPetChoice = { characterId: string } | { template: { name: string } }

const TEMPLATE_NAME_MAX = 120

/** Where the pet conversation's turn is. */
export type PetCardRunStatus = "idle" | "running" | "awaiting-approval" | "error"

/** A follow-up waiting for the running turn's boundary (the chat's steer queue). */
export interface PetCardQueuedInput {
  id: string
  text: string
}

/** The pet conversation's live state, as the main window's runtime holds it. */
export interface PetCardConversationState {
  conversationId: string
  status: PetCardRunStatus
  /** The failed turn's message while `status` is `error`. */
  errorMessage: string | null
  queued: PetCardQueuedInput[]
  /** `sessionState`: the unread count and the watermark a read reports back. */
  unread: { count: number; readThrough: number }
  /** The transcript revision the timeline pages are read at. */
  revision: number
  /** Set while the conversation's model would not see an image. */
  imageInput?: PetCardImageInput
}

/** How the person dictates (Settings → Speech), as the card needs to know it. */
export interface PetCardDictationPrefs {
  /** `browser` recognises in the card itself; the others in the main window. */
  source: "browser" | "local" | "provider"
  language: string
  /** False while a provider engine still misses its model or the consent to upload. */
  ready: boolean
  /** Tidy the transcript with the model once it is in. */
  autoFormat: boolean
}

/** What a dictation the main window recognises tells the card. */
export type PetCardDictationUpdate =
  /** The engine is ready: record like this and stream it. */
  | { kind: "record"; sampleRate: number; frameSamples: number; deviceId?: string }
  | { kind: "interim"; text: string }
  /** It ended by itself; `code` is the speech engine's. */
  | { kind: "error"; code: string }

/**
 * The images staged for the conversation would not reach its model, and why
 * (`useComposerImageInput`, the main composer's own check).
 */
export type PetCardImageInput = Exclude<ComposerImageInput, { accepted: true }>

export interface PetCardSnapshot {
  /** The pet's Character, or null when there is no pet to talk to. */
  pet: Character | null
  conversationId: string | null
  /** When do not disturb ends (epoch ms), or null. */
  dndUntil: number | null
  state: PetCardConversationState | null
  approvals: PendingApproval[]
  /**
   * The running turn's messages as the main window has reduced them, from its
   * user message on. Empty when no turn runs. The card replays the frames it
   * buffered since subscribing on top (`live-tail.ts`).
   */
  liveTail: UIMessage[]
  /**
   * Offer once to set a shortcut for the card (ADR-0273 §4): true until the
   * person answers the offer or binds a chord to the card's toggle.
   */
  offerShortcut: boolean
  dictation: PetCardDictationPrefs
  /** What the activity tray lists (ADR-0273 §8). */
  activity: PetActivity
  /** Whether the card can call the pet (ADR-0273 §11). */
  call: LiveVoiceCallAvailability
}

export interface PetCardClearResult {
  conversationId: string
  /** The old conversation could not be deleted and stays, unpinned. */
  previousConversationKept: boolean
}

export interface PetCardMedia {
  mediaType: string
  bytes: Uint8Array
}

/**
 * Where a file the card is handing over stands in the main window.
 *
 * - `receiving`: `received` chunks are in; the card sends that index next.
 * - `preparing`: all bytes are in and the main window's attachment pipeline
 *   reads the file (`progress` is 0..1, for a video).
 * - `ready`: it can go out with a send.
 * - `rejected`: the pipeline refused it, for the same reasons as a file staged
 *   in the main composer.
 */
export type PetCardAttachmentState =
  | { status: "receiving"; received: number }
  | { status: "preparing"; progress?: number }
  | { status: "ready" }
  | { status: "rejected"; reason: OutboundAttachmentRefusal }

/** One slice of a file: `index` counts chunks of {@link PET_CARD_ATTACHMENT_CHUNK_BYTES}. */
export interface PetCardAttachmentChunk {
  uploadId: string
  name: string
  mediaType: string
  /** The whole file's size; it decides how many chunks there are. */
  size: number
  index: number
  bytes: Uint8Array
}

/** How many chunks a file of `size` bytes takes. */
export function petCardChunkCount(size: number): number {
  return Math.ceil(size / PET_CARD_ATTACHMENT_CHUNK_BYTES)
}

/** Each request kind, with what it carries and what it answers. */
export interface PetCardRequestMap {
  snapshot: { body: Record<never, never>; value: PetCardSnapshot }
  /** Renew (or, with `leaving`, drop) the card's hold on the pet conversation. */
  presence: { body: { leaving?: boolean }; value: { held: boolean } }
  timeline: {
    body: { conversationId: string; cursor?: string; limit?: number }
    value: SessionTimelinePage
  }
  turnMessages: {
    body: { conversationId: string; request: Omit<SessionTurnMessagesRequest, "sessionId"> }
    value: SessionTurnMessagesPage
  }
  takeMessageTarget: { body: { conversationId: string }; value: { messageId: string | null } }
  locateMessage: {
    body: { conversationId: string; messageId: string }
    value: SessionMessageLocation
  }
  media: {
    body: { conversationId: string; hash: string; variant: "thumbnail" | "canonical" }
    value: PetCardMedia
  }
  /**
   * `clientRequestId` makes a retried send land once. `attachments` names
   * uploads that are `ready`, in the order the message carries them; the text
   * may then be empty. `confirmedLarge` answers `attachments-large`.
   */
  send: {
    body: {
      conversationId: string
      clientRequestId: string
      text: string
      attachments?: string[]
      confirmedLarge?: true
    }
    value: { accepted: true }
  }
  /**
   * Hand over one slice of a file, in order. A repeated index is not added
   * twice; the answer always says where the upload stands, so a retry resumes.
   */
  attachmentChunk: {
    body: { conversationId: string } & PetCardAttachmentChunk
    value: { state: PetCardAttachmentState }
  }
  /** Drop an upload the person removed. */
  attachmentDiscard: { body: { uploadId: string }; value: { discarded: true } }
  /**
   * Recognise speech the card records. One runs at a time, a new one ends the
   * last. `dictation` events carry on from the answer.
   */
  dictationStart: {
    body: { conversationId: string; dictationId: string }
    value: { started: true }
  }
  /** The next stretch of the recording. */
  dictationAudio: {
    body: { dictationId: string; sampleRate: number; samples: Float32Array }
    value: { taken: true }
  }
  /** The recording ended: its transcript, or `dictation` with the engine's code. */
  dictationStop: { body: { dictationId: string }; value: { text: string } }
  dictationCancel: { body: { dictationId: string }; value: { cancelled: true } }
  /** Punctuate and tidy a transcript; a refusal is `dictation` with its reason. */
  dictationFormat: { body: { conversationId: string; text: string }; value: { text: string } }
  abort: { body: { conversationId: string }; value: { stopped: boolean } }
  approve: {
    body: {
      conversationId: string
      approvalRequestId: string
      decision: ApprovalDecision
      message?: string
      updatedInput?: Record<string, unknown>
      forRequest?: boolean
    }
    value: { answered: true }
  }
  /** Take down an interrupted ask's notice (an interrupted ask has no answer). */
  dismissApproval: {
    body: { conversationId: string; approvalRequestId: string }
    value: { dismissed: true }
  }
  /** Monotonic: a read never clears what arrived after `readThrough`. */
  markRead: { body: { conversationId: string; readThrough: number }; value: { read: true } }
  clear: { body: { conversationId: string; confirm: true }; value: PetCardClearResult }
  openInMain: { body: { target: PetCardOpenTarget }; value: { opened: true } }
  /**
   * The person answered the shortcut offer: it is not made again, and taking
   * it opens Settings → Pet → Windows, where the card's shortcut is set.
   */
  answerShortcutOffer: { body: { take: boolean }; value: { answered: true } }
  pickerOptions: { body: Record<never, never>; value: PetCardPickerOptions }
  /** Go to what delivered a message, or take no more from it. */
  deliverySource: {
    body: { from: PetDeliverySource; action: "open" | "stop" }
    value: { done: true }
  }
  /** Get a voice call ready. It takes the place of one already running here. */
  callPrepare: { body: { conversationId: string; callId: string }; value: LiveVoiceCallPlan }
  /** Mint a session for one of the plan's deployments, or restore the one in use. */
  callSession: {
    body: { callId: string; session: LiveVoiceCallSessionRequest }
    value: LiveVoiceCallSession
  }
  /** Decide a tool call. Waits for the person when the policy asks them. */
  callDecide: {
    body: { callId: string; tool: LiveVoiceCallToolRequest }
    value: { approved: boolean }
  }
  /** Run a tool call the main window approved, as it approved it. */
  callTool: {
    body: { callId: string; toolCallId: string }
    value: LiveVoiceCallToolResult
  }
  callCancelTool: { body: { callId: string; toolCallId: string }; value: { cancelled: true } }
  /** Find out what the voice model handed over. It runs nothing. */
  callHandOver: {
    body: { callId: string; request: LiveVoiceCallHandOver }
    value: LiveVoiceCallHandOverDecision
  }
  /** The call's turns so far, for the conversation. */
  callSave: {
    body: { callId: string; transcript: LiveVoiceCallTranscript }
    value: { saved: true }
  }
  callReport: { body: { callId: string; report: LiveVoiceCallReport }; value: { taken: true } }
  /** Hang up and save the whole call. Repeating it retries a save that failed. */
  callEnd: {
    body: { callId: string; transcript: LiveVoiceCallTranscript }
    value: { ended: true }
  }
  /** Open one of the activity tray's rows in the main window. */
  openActivity: { body: { rowId: string }; value: { opened: true } }
  /** Mark unread tray rows as seen. */
  clearActivity: { body: { rowIds: string[] }; value: { cleared: true } }
  /** Where a topic the pet offered to watch stands; `watch` answers the offer. */
  watchTopic: { body: { topic: string; watch?: boolean }; value: { standing: PetTopicStanding } }
  choosePet: { body: { choice: PetCardPetChoice }; value: { conversationId: string } }
}

export type PetCardRequestKind = keyof PetCardRequestMap

export type PetCardRequest = {
  [K in PetCardRequestKind]: {
    requestId: string
    source: typeof PET_CARD_SOURCE
    kind: K
  } & PetCardRequestMap[K]["body"]
}[PetCardRequestKind]

export type PetCardRequestOf<K extends PetCardRequestKind> = Extract<PetCardRequest, { kind: K }>

/**
 * Why the main window refused.
 *
 * - `no-pet`: there is no pet (none picked, or the pet is off).
 * - `conversation-changed`: the pet's conversation is not the one the request
 *   named; take a fresh snapshot.
 * - `busy`: the conversation is stopping a turn, or preparing one, and takes
 *   no input until it settles.
 * - `already-resolved`: the approval was answered elsewhere, or its call ended.
 * - `not-permitted`: "allow always" on an ask that offers no standing grant.
 * - `not-found`: the media named no longer exists.
 * - `transcript`: a timeline or turn read was refused; `code` carries the
 *   transcript protocol's code (`TRANSCRIPT_STALE`, `TURN_NOT_FOUND`, …) so
 *   the card's transcript controller recovers exactly as it does over a
 *   paired transport.
 * - `attachment-missing`: the main window does not hold that upload (it
 *   restarted, or the card's lease lapsed); hand the file over again.
 * - `attachment-pending`: an attachment of the send is not ready yet.
 * - `attachment-rejected`: an attachment of the send cannot be sent.
 * - `attachments-large`: the attachments add more context than one message
 *   carries unasked; `code` is the estimated token count. Ask the person, then
 *   send again with `confirmedLarge`.
 * - `dictation`: recognising or tidying speech failed; `code` says how.
 * - `call`: a voice call did not start or could not go on; `code` says why
 *   (`LiveVoiceCallFailure`).
 * - `unavailable`: the main window's chat runtime is not mounted yet.
 * - `failed`: anything else; the card offers a retry.
 */
export type PetCardError =
  | "no-pet"
  | "conversation-changed"
  | "busy"
  | "already-resolved"
  | "not-permitted"
  | "not-found"
  | "transcript"
  | "attachment-missing"
  | "attachment-pending"
  | "attachment-rejected"
  | "attachments-large"
  | "dictation"
  | "call"
  | "unavailable"
  | "failed"

export const PET_CARD_ERRORS: readonly PetCardError[] = [
  "no-pet",
  "conversation-changed",
  "busy",
  "already-resolved",
  "not-permitted",
  "not-found",
  "transcript",
  "attachment-missing",
  "attachment-pending",
  "attachment-rejected",
  "attachments-large",
  "dictation",
  "call",
  "unavailable",
  "failed",
]

export type PetCardResult =
  | { requestId: string; ok: true; value: unknown }
  | { requestId: string; ok: false; error: PetCardError; code?: string }

export type PetCardEvent =
  /** The main side (re)started: a card waiting on it asks again now. */
  | { event: "ready" }
  /** The pet or its conversation changed: take a fresh snapshot. */
  | { event: "conversation-changed"; conversationId: string | null }
  | { event: "state"; state: PetCardConversationState }
  | { event: "approvals"; conversationId: string; approvals: PendingApproval[] }
  /** An upload moved on after its last chunk was answered. */
  | { event: "attachment"; uploadId: string; state: PetCardAttachmentState }
  | { event: "dictation"; dictationId: string; update: PetCardDictationUpdate }
  | { event: "activity"; activity: PetActivity }
  | { event: "call"; callId: string; update: LiveVoiceCallUpdate }

export type PetCardMessage =
  | { v: 1; t: "request"; request: PetCardRequest }
  | ({ v: 1; t: "result" } & PetCardResult)
  | ({ v: 1; t: "event" } & PetCardEvent)

// ── Decoding ────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isId(value: unknown, max = ID_MAX): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
}

function isOptionalId(value: unknown): boolean {
  return value === undefined || isId(value)
}

function isCount(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max
}

/** Upload ids a send names: a few, each once. */
function isUploadIdList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= COMPOSER_MAX_ATTACHMENTS &&
    value.every((id) => isId(id)) &&
    new Set(value).size === value.length
  )
}

/** By tag, not `instanceof`: a structured clone may come from another realm. */
function isBytes(value: unknown): value is Uint8Array {
  return Object.prototype.toString.call(value) === "[object Uint8Array]"
}

function decodeAttachmentChunk(raw: Record<string, unknown>): PetCardAttachmentChunk | null {
  const { uploadId, name, mediaType, size, index, bytes } = raw
  if (!isId(uploadId) || !isId(name, FILENAME_MAX)) return null
  if (typeof mediaType !== "string" || mediaType.length > MEDIA_TYPE_MAX) return null
  // The largest source the composer takes; the pipeline holds each kind of
  // file to its own ceiling once the name and type say what it is.
  if (!isCount(size, COMPOSER_VIDEO_SOURCE_MAX_BYTES)) return null
  if (typeof index !== "number" || !Number.isInteger(index)) return null
  if (index < 0 || index >= petCardChunkCount(size)) return null
  if (!isBytes(bytes)) return null
  const expected = Math.min(
    PET_CARD_ATTACHMENT_CHUNK_BYTES,
    size - index * PET_CARD_ATTACHMENT_CHUNK_BYTES
  )
  if (bytes.byteLength !== expected) return null
  return { uploadId, name, mediaType, size, index, bytes }
}

/** One message of a recording: at most a few seconds of it. */
function isRecording(sampleRate: unknown, samples: unknown): samples is Float32Array {
  return (
    isSampleRate(sampleRate) &&
    Object.prototype.toString.call(samples) === "[object Float32Array]" &&
    (samples as Float32Array).length > 0 &&
    (samples as Float32Array).length <= sampleRate * 4
  )
}

function isSampleRate(value: unknown): value is number {
  return typeof value === "number" && value >= 8_000 && value <= 192_000
}

function isDecision(value: unknown): value is ApprovalDecision {
  return value === "allow" || value === "allow_always" || value === "deny"
}

function isOpenTarget(value: unknown): value is PetCardOpenTarget {
  return (
    value === "conversation" ||
    value === "pet-settings" ||
    value === "pet-pushes" ||
    value === "pet-deliveries" ||
    value === "call-tasks" ||
    value === "call-window"
  )
}

function decodeTurnMessagesRequest(
  value: unknown
): Omit<SessionTurnMessagesRequest, "sessionId"> | null {
  if (!isRecord(value) || !isId(value.turnKey)) return null
  if (!isOptionalId(value.cursor)) return null
  if (value.limit !== undefined && !isCount(value.limit, TRANSCRIPT_DETAIL_PAGE_MAX)) return null
  const { revision, detailRevision } = value
  if (typeof revision !== "number" || !Number.isFinite(revision)) return null
  if (typeof detailRevision !== "number" || !Number.isFinite(detailRevision)) return null
  return {
    turnKey: value.turnKey,
    revision,
    detailRevision,
    ...(value.cursor !== undefined ? { cursor: value.cursor as string } : {}),
    ...(value.limit !== undefined ? { limit: value.limit as number } : {}),
  }
}

function decodeDeliverySource(value: unknown): PetDeliverySource | null {
  if (!isRecord(value) || !isId(value.id) || !isId(value.name)) return null
  const { kind } = value
  if (kind !== "plugin" && kind !== "workflow" && kind !== "agent") return null
  return { kind, id: value.id, name: value.name }
}

function decodeCallSession(value: unknown): LiveVoiceCallSessionRequest | null {
  if (!isRecord(value) || !isId(value.deploymentId) || typeof value.reconnect !== "boolean") {
    return null
  }
  const { resumptionHandle } = value
  // The provider's own handle: opaque, and longer than an id.
  if (resumptionHandle !== undefined && typeof resumptionHandle !== "string") return null
  return {
    deploymentId: value.deploymentId,
    reconnect: value.reconnect,
    ...(resumptionHandle ? { resumptionHandle } : {}),
  }
}

function decodeHandOver(value: unknown): LiveVoiceCallHandOver | null {
  if (!isRecord(value) || typeof value.conversation !== "string" || !Array.isArray(value.done)) {
    return null
  }
  const done = value.done.every(
    (step) =>
      isRecord(step) &&
      typeof step.output === "string" &&
      isRecord(step.call) &&
      isId(step.call.tool) &&
      isRecord(step.call.arguments)
  )
  return done ? (value as unknown as LiveVoiceCallHandOver) : null
}

const TOOL_STATUSES: readonly unknown[] = ["completed", "rejected", "failed", "cancelled"]

/** What was said: one malformed turn refuses the whole, so none is lost silently. */
function decodeCallTranscript(value: unknown): LiveVoiceCallTranscript | null {
  if (!isRecord(value) || !Array.isArray(value.turns) || !Array.isArray(value.tools)) return null
  const turns = value.turns.every(
    (turn) =>
      isRecord(turn) &&
      isId(turn.id) &&
      (turn.role === "user" || turn.role === "assistant") &&
      typeof turn.text === "string"
  )
  const tools = value.tools.every(
    (tool) =>
      isRecord(tool) &&
      isId(tool.callId) &&
      isId(tool.name) &&
      TOOL_STATUSES.includes(tool.status) &&
      typeof tool.durationMs === "number" &&
      (tool.effect === undefined ||
        (isRecord(tool.effect) &&
          typeof tool.effect.done === "boolean" &&
          isId(tool.effect.what) &&
          (tool.effect.task === undefined || isCallNumber(tool.effect.task))))
  )
  return turns && tools ? (value as unknown as LiveVoiceCallTranscript) : null
}

const SPOKEN_COMMANDS: Record<NonNullable<HeardUtterance["command"]>, true> = {
  stop: true,
  quiet: true,
  approve: true,
  yes: true,
  no: true,
}
const LINE_ENDS: Record<AnnouncementEnd, true> = {
  told: true,
  interrupted: true,
  unsaid: true,
  unavailable: true,
}

function isWordOf<T extends string>(words: Record<T, true>, value: unknown): value is T {
  return typeof value === "string" && Object.hasOwn(words, value)
}

function decodeCallReport(value: unknown): LiveVoiceCallReport | null {
  if (!isRecord(value)) return null
  switch (value.kind) {
    case "phase":
      return isLiveVoiceCallPhase(value.phase) ? { kind: "phase", phase: value.phase } : null
    case "usage":
      if (!isId(value.operationKey) || !isRecord(value.usage)) return null
      return { kind: "usage", operationKey: value.operationKey, usage: value.usage }
    case "event": {
      const { name, attributes } = value
      if (!isId(name) || !isRecord(attributes)) return null
      const plain = Object.values(attributes).every((entry) =>
        ["string", "number", "boolean", "undefined"].includes(typeof entry)
      )
      if (!plain) return null
      const known = Object.entries(attributes).filter(([, entry]) => entry !== undefined)
      return {
        kind: "event",
        name,
        attributes: Object.fromEntries(known) as Record<string, string | number | boolean>,
      }
    }
    case "heard": {
      const { utterance } = value
      if (!isRecord(utterance)) return null
      const { text, command, answers, overVoice } = utterance
      if (typeof text !== "string" || typeof overVoice !== "boolean") return null
      if (command !== undefined && !isWordOf(SPOKEN_COMMANDS, command)) return null
      if (answers !== undefined && !isId(answers)) return null
      return {
        kind: "heard",
        utterance: {
          text,
          overVoice,
          ...(command ? { command } : {}),
          ...(answers ? { answers } : {}),
        },
      }
    }
    case "said": {
      const { line, outcome } = value
      if (!isCallNumber(line) || !isRecord(outcome)) return null
      const { end, said } = outcome
      if (!isWordOf(LINE_ENDS, end) || typeof said !== "string") return null
      return { kind: "said", line, outcome: { end, said } }
    }
    case "stop":
      return { kind: "stop" }
    default:
      return null
  }
}

function isCallNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function decodeCallUpdate(value: unknown): LiveVoiceCallUpdate | null {
  if (!isRecord(value)) return null
  switch (value.kind) {
    case "prompt":
      return isId(value.toolCallId) ? { kind: "prompt", toolCallId: value.toolCallId } : null
    case "ended":
      return isLiveVoiceCallFailure(value.code) ? { kind: "ended", code: value.code } : null
    case "say":
      if (!isCallNumber(value.line) || !isId(value.id) || typeof value.text !== "string") {
        return null
      }
      return { kind: "say", line: value.line, id: value.id, text: value.text }
    case "withdraw":
      return isId(value.id) ? { kind: "withdraw", id: value.id } : null
    case "skip-reply":
    case "silence":
      return { kind: value.kind }
    case "tasks": {
      const { tasks } = value
      if (!isRecord(tasks) || !isCallNumber(tasks.total) || !isCallNumber(tasks.asking)) return null
      return { kind: "tasks", tasks: { total: tasks.total, asking: tasks.asking } }
    }
    case "desktop": {
      const { window } = value
      if (window !== null && typeof window !== "string") return null
      return { kind: "desktop", window }
    }
    default:
      return null
  }
}

function decodeChoice(value: unknown): PetCardPetChoice | null {
  if (!isRecord(value)) return null
  const template = value.template
  if (isRecord(template) && value.characterId === undefined) {
    const name = template.name
    if (typeof name !== "string" || name.length > TEMPLATE_NAME_MAX) return null
    return { template: { name } }
  }
  if (isId(value.characterId) && value.template === undefined) {
    return { characterId: value.characterId }
  }
  return null
}

/**
 * A request the main window may act on, or null. Anything malformed is
 * rejected whole: an unknown kind, a missing id, a source other than the card,
 * a send with neither words nor files, a chunk whose bytes do not fill its
 * place in the file, an unconfirmed clear.
 */
export function decodePetCardRequest(raw: unknown): PetCardRequest | null {
  if (!isRecord(raw) || !isId(raw.requestId) || raw.source !== PET_CARD_SOURCE) return null
  const base = { requestId: raw.requestId, source: PET_CARD_SOURCE } as const
  const conversationId = raw.conversationId
  switch (raw.kind) {
    case "snapshot":
      return { ...base, kind: "snapshot" }
    case "pickerOptions":
      return { ...base, kind: "pickerOptions" }
    case "presence":
      if (raw.leaving !== undefined && typeof raw.leaving !== "boolean") return null
      return raw.leaving
        ? { ...base, kind: "presence", leaving: true }
        : { ...base, kind: "presence" }
    case "timeline":
      if (!isId(conversationId) || !isOptionalId(raw.cursor)) return null
      if (raw.limit !== undefined && !isCount(raw.limit, TRANSCRIPT_TIMELINE_PAGE_MAX)) return null
      return {
        ...base,
        kind: "timeline",
        conversationId,
        ...(raw.cursor !== undefined ? { cursor: raw.cursor as string } : {}),
        ...(raw.limit !== undefined ? { limit: raw.limit as number } : {}),
      }
    case "takeMessageTarget":
      if (!isId(conversationId)) return null
      return { ...base, kind: "takeMessageTarget", conversationId }
    case "locateMessage":
      if (!isId(conversationId) || !isId(raw.messageId)) return null
      return { ...base, kind: "locateMessage", conversationId, messageId: raw.messageId }
    case "turnMessages": {
      const request = decodeTurnMessagesRequest(raw.request)
      if (!isId(conversationId) || !request) return null
      return { ...base, kind: "turnMessages", conversationId, request }
    }
    case "media":
      if (!isId(conversationId) || !isId(raw.hash, HASH_MAX)) return null
      if (raw.variant !== "thumbnail" && raw.variant !== "canonical") return null
      return { ...base, kind: "media", conversationId, hash: raw.hash, variant: raw.variant }
    case "send": {
      if (!isId(conversationId) || !isId(raw.clientRequestId)) return null
      if (raw.attachments !== undefined && !isUploadIdList(raw.attachments)) return null
      if (raw.confirmedLarge !== undefined && raw.confirmedLarge !== true) return null
      const attachments = raw.attachments ?? []
      if (typeof raw.text !== "string") return null
      if (raw.text.trim().length === 0 && attachments.length === 0) return null
      return {
        ...base,
        kind: "send",
        conversationId,
        clientRequestId: raw.clientRequestId,
        text: raw.text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(raw.confirmedLarge ? { confirmedLarge: true } : {}),
      }
    }
    case "attachmentChunk": {
      const chunk = decodeAttachmentChunk(raw)
      if (!isId(conversationId) || !chunk) return null
      return { ...base, kind: "attachmentChunk", conversationId, ...chunk }
    }
    case "attachmentDiscard":
      if (!isId(raw.uploadId)) return null
      return { ...base, kind: "attachmentDiscard", uploadId: raw.uploadId }
    case "dictationStart":
      if (!isId(conversationId) || !isId(raw.dictationId)) return null
      return { ...base, kind: "dictationStart", conversationId, dictationId: raw.dictationId }
    case "dictationAudio":
      if (!isId(raw.dictationId) || !isRecording(raw.sampleRate, raw.samples)) return null
      return {
        ...base,
        kind: "dictationAudio",
        dictationId: raw.dictationId,
        sampleRate: raw.sampleRate as number,
        samples: raw.samples,
      }
    case "dictationStop":
      if (!isId(raw.dictationId)) return null
      return { ...base, kind: "dictationStop", dictationId: raw.dictationId }
    case "dictationCancel":
      if (!isId(raw.dictationId)) return null
      return { ...base, kind: "dictationCancel", dictationId: raw.dictationId }
    case "dictationFormat":
      if (!isId(conversationId) || typeof raw.text !== "string" || !raw.text.trim()) return null
      return { ...base, kind: "dictationFormat", conversationId, text: raw.text }
    case "abort":
      if (!isId(conversationId)) return null
      return { ...base, kind: "abort", conversationId }
    case "approve": {
      if (!isId(conversationId) || !isId(raw.approvalRequestId) || !isDecision(raw.decision)) {
        return null
      }
      if (raw.message !== undefined && typeof raw.message !== "string") return null
      if (raw.updatedInput !== undefined && !isRecord(raw.updatedInput)) return null
      if (raw.forRequest !== undefined && typeof raw.forRequest !== "boolean") return null
      return {
        ...base,
        kind: "approve",
        conversationId,
        approvalRequestId: raw.approvalRequestId,
        decision: raw.decision,
        ...(raw.message !== undefined ? { message: raw.message as string } : {}),
        ...(raw.updatedInput !== undefined
          ? { updatedInput: raw.updatedInput as Record<string, unknown> }
          : {}),
        ...(raw.forRequest !== undefined ? { forRequest: raw.forRequest as boolean } : {}),
      }
    }
    case "dismissApproval":
      if (!isId(conversationId) || !isId(raw.approvalRequestId)) return null
      return {
        ...base,
        kind: "dismissApproval",
        conversationId,
        approvalRequestId: raw.approvalRequestId,
      }
    case "markRead":
      if (!isId(conversationId)) return null
      if (typeof raw.readThrough !== "number" || !Number.isFinite(raw.readThrough)) return null
      if (raw.readThrough < 0) return null
      return { ...base, kind: "markRead", conversationId, readThrough: raw.readThrough }
    case "clear":
      if (!isId(conversationId) || raw.confirm !== true) return null
      return { ...base, kind: "clear", conversationId, confirm: true }
    case "openInMain":
      if (!isOpenTarget(raw.target)) return null
      return { ...base, kind: "openInMain", target: raw.target }
    case "answerShortcutOffer":
      if (typeof raw.take !== "boolean") return null
      return { ...base, kind: "answerShortcutOffer", take: raw.take }
    case "deliverySource": {
      const from = decodeDeliverySource(raw.from)
      if (!from || (raw.action !== "open" && raw.action !== "stop")) return null
      return { ...base, kind: "deliverySource", from, action: raw.action }
    }
    case "callPrepare":
      if (!isId(conversationId) || !isId(raw.callId)) return null
      return { ...base, kind: "callPrepare", conversationId, callId: raw.callId }
    case "callSession": {
      const session = decodeCallSession(raw.session)
      if (!isId(raw.callId) || !session) return null
      return { ...base, kind: "callSession", callId: raw.callId, session }
    }
    case "callDecide": {
      const { tool } = raw
      if (!isId(raw.callId) || !isRecord(tool) || !isId(tool.toolCallId)) return null
      if (!isId(tool.toolName) || !isRecord(tool.args)) return null
      return {
        ...base,
        kind: "callDecide",
        callId: raw.callId,
        tool: { toolCallId: tool.toolCallId, toolName: tool.toolName, args: tool.args },
      }
    }
    case "callTool":
    case "callCancelTool":
      if (!isId(raw.callId) || !isId(raw.toolCallId)) return null
      return { ...base, kind: raw.kind, callId: raw.callId, toolCallId: raw.toolCallId }
    case "callHandOver": {
      const request = decodeHandOver(raw.request)
      if (!isId(raw.callId) || !request) return null
      return { ...base, kind: "callHandOver", callId: raw.callId, request }
    }
    case "callSave":
    case "callEnd": {
      const transcript = decodeCallTranscript(raw.transcript)
      if (!isId(raw.callId) || !transcript) return null
      return { ...base, kind: raw.kind, callId: raw.callId, transcript }
    }
    case "callReport": {
      const report = decodeCallReport(raw.report)
      if (!isId(raw.callId) || !report) return null
      return { ...base, kind: "callReport", callId: raw.callId, report }
    }
    case "openActivity":
      if (!isId(raw.rowId)) return null
      return { ...base, kind: "openActivity", rowId: raw.rowId }
    case "clearActivity":
      if (!Array.isArray(raw.rowIds) || raw.rowIds.length > PET_ACTIVITY_SECTION_MAX) return null
      if (raw.rowIds.length === 0 || !raw.rowIds.every((id) => isId(id))) return null
      return { ...base, kind: "clearActivity", rowIds: raw.rowIds }
    case "watchTopic":
      if (!isId(raw.topic)) return null
      if (raw.watch !== undefined && typeof raw.watch !== "boolean") return null
      return {
        ...base,
        kind: "watchTopic",
        topic: raw.topic,
        ...(raw.watch !== undefined ? { watch: raw.watch } : {}),
      }
    case "choosePet": {
      const choice = decodeChoice(raw.choice)
      if (!choice) return null
      return { ...base, kind: "choosePet", choice }
    }
    default:
      return null
  }
}

function isRunStatus(value: unknown): value is PetCardRunStatus {
  return (
    value === "idle" || value === "running" || value === "awaiting-approval" || value === "error"
  )
}

function decodeState(value: unknown): PetCardConversationState | null {
  if (!isRecord(value) || !isId(value.conversationId) || !isRunStatus(value.status)) return null
  if (value.errorMessage !== null && typeof value.errorMessage !== "string") return null
  if (!Array.isArray(value.queued)) return null
  const queued: PetCardQueuedInput[] = []
  for (const entry of value.queued) {
    if (!isRecord(entry) || !isId(entry.id) || typeof entry.text !== "string") return null
    queued.push({ id: entry.id, text: entry.text })
  }
  const unread = value.unread
  if (!isRecord(unread)) return null
  if (typeof unread.count !== "number" || typeof unread.readThrough !== "number") return null
  if (typeof value.revision !== "number") return null
  const imageInput = decodeImageInput(value.imageInput)
  return {
    conversationId: value.conversationId,
    status: value.status,
    errorMessage: value.errorMessage,
    queued,
    unread: { count: unread.count, readThrough: unread.readThrough },
    revision: value.revision,
    ...(imageInput ? { imageInput } : {}),
  }
}

/** The notice is advice: one this build cannot read is dropped, not fatal. */
function decodeImageInput(value: unknown): PetCardImageInput | null {
  if (!isRecord(value) || value.accepted !== false) return null
  const agentName = typeof value.agentName === "string" ? value.agentName : null
  switch (value.reason) {
    case "agent-no-images":
    case "host-outdated":
      return { accepted: false, reason: value.reason, agentName }
    case "model-no-vision":
      if (typeof value.modelName !== "string") return null
      return { accepted: false, reason: value.reason, modelName: value.modelName, agentName }
    default:
      return null
  }
}

function decodeDictationUpdate(value: unknown): PetCardDictationUpdate | null {
  if (!isRecord(value)) return null
  switch (value.kind) {
    case "record":
      if (!isSampleRate(value.sampleRate) || !isCount(value.frameSamples, value.sampleRate)) {
        return null
      }
      return {
        kind: "record",
        sampleRate: value.sampleRate,
        frameSamples: value.frameSamples,
        ...(isId(value.deviceId) ? { deviceId: value.deviceId } : {}),
      }
    case "interim":
      return typeof value.text === "string" ? { kind: "interim", text: value.text } : null
    case "error":
      return isId(value.code, CODE_MAX) ? { kind: "error", code: value.code } : null
    default:
      return null
  }
}

function isDictationPrefs(value: unknown): value is PetCardDictationPrefs {
  return (
    isRecord(value) &&
    (value.source === "browser" || value.source === "local" || value.source === "provider") &&
    typeof value.language === "string" &&
    typeof value.ready === "boolean" &&
    typeof value.autoFormat === "boolean"
  )
}

/** Where an upload stands, or null when malformed. */
export function decodePetCardAttachmentState(value: unknown): PetCardAttachmentState | null {
  if (!isRecord(value)) return null
  switch (value.status) {
    case "receiving":
      if (typeof value.received !== "number" || !Number.isInteger(value.received)) return null
      return value.received >= 0 ? { status: "receiving", received: value.received } : null
    case "preparing":
      if (value.progress === undefined) return { status: "preparing" }
      if (typeof value.progress !== "number" || !Number.isFinite(value.progress)) return null
      return { status: "preparing", progress: Math.min(1, Math.max(0, value.progress)) }
    case "ready":
      return { status: "ready" }
    case "rejected":
      if (!isId(value.reason, CODE_MAX)) return null
      return { status: "rejected", reason: value.reason as OutboundAttachmentRefusal }
    default:
      return null
  }
}

function isApprovalList(value: unknown): value is PendingApproval[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => isRecord(entry) && isId(entry.requestId) && isId(entry.sessionId))
  )
}

/** A result or event from the main window, or null when malformed. */
export function decodePetCardReply(raw: unknown): Exclude<PetCardMessage, { t: "request" }> | null {
  if (!isRecord(raw) || raw.v !== 1) return null
  if (raw.t === "result") {
    if (!isId(raw.requestId)) return null
    if (raw.ok === true)
      return { v: 1, t: "result", requestId: raw.requestId, ok: true, value: raw.value }
    if (raw.ok === false && PET_CARD_ERRORS.includes(raw.error as PetCardError)) {
      if (raw.code !== undefined && !isId(raw.code, CODE_MAX)) return null
      return {
        v: 1,
        t: "result",
        requestId: raw.requestId,
        ok: false,
        error: raw.error as PetCardError,
        ...(raw.code !== undefined ? { code: raw.code as string } : {}),
      }
    }
    return null
  }
  if (raw.t !== "event") return null
  switch (raw.event) {
    case "ready":
      return { v: 1, t: "event", event: "ready" }
    case "conversation-changed":
      if (raw.conversationId !== null && !isId(raw.conversationId)) return null
      return {
        v: 1,
        t: "event",
        event: "conversation-changed",
        conversationId: raw.conversationId as string | null,
      }
    case "state": {
      const state = decodeState(raw.state)
      return state ? { v: 1, t: "event", event: "state", state } : null
    }
    case "approvals":
      if (!isId(raw.conversationId) || !isApprovalList(raw.approvals)) return null
      return {
        v: 1,
        t: "event",
        event: "approvals",
        conversationId: raw.conversationId,
        approvals: raw.approvals,
      }
    case "attachment": {
      const state = decodePetCardAttachmentState(raw.state)
      if (!isId(raw.uploadId) || !state) return null
      return { v: 1, t: "event", event: "attachment", uploadId: raw.uploadId, state }
    }
    case "dictation": {
      const update = decodeDictationUpdate(raw.update)
      if (!isId(raw.dictationId) || !update) return null
      return { v: 1, t: "event", event: "dictation", dictationId: raw.dictationId, update }
    }
    case "call": {
      const update = decodeCallUpdate(raw.update)
      if (!isId(raw.callId) || !update) return null
      return { v: 1, t: "event", event: "call", callId: raw.callId, update }
    }
    case "activity": {
      const activity = decodePetActivity(raw.activity)
      return activity ? { v: 1, t: "event", event: "activity", activity } : null
    }
    default:
      return null
  }
}

/** The request envelope a decoded `request` message carries, or null. */
export function decodePetCardRequestMessage(raw: unknown): PetCardRequest | null {
  if (!isRecord(raw) || raw.v !== 1 || raw.t !== "request") return null
  return decodePetCardRequest(raw.request)
}

/** Map the main runtime's chat status onto the card's. */
export function petCardRunStatus(
  status: "idle" | "streaming" | "awaiting_approval" | "error" | undefined
): PetCardRunStatus {
  switch (status) {
    case "streaming":
      return "running"
    case "awaiting_approval":
      return "awaiting-approval"
    case "error":
      return "error"
    default:
      return "idle"
  }
}

/** Whether a decoded snapshot value is shaped like one (the card checks before trusting it). */
export function isPetCardSnapshot(value: unknown): value is PetCardSnapshot {
  if (!isRecord(value)) return false
  if (value.pet !== null && !(isRecord(value.pet) && isId(value.pet.id))) return false
  if (value.conversationId !== null && !isId(value.conversationId)) return false
  if (value.dndUntil !== null && typeof value.dndUntil !== "number") return false
  if (value.state !== null && !decodeState(value.state)) return false
  if (typeof value.offerShortcut !== "boolean") return false
  if (!isDictationPrefs(value.dictation) || !decodePetActivity(value.activity)) return false
  if (!isLiveVoiceCallAvailability(value.call)) return false
  return isApprovalList(value.approvals) && Array.isArray(value.liveTail)
}
