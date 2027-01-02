"use client"

/**
 * Desktop-side counterpart of the Rust
 * `companion::desktop_messages_bridge` (mobile completeness Phase 2).
 *
 * On every Tauri-only boot, this module subscribes to the three Tauri
 * events the Rust HTTP handler emits when the phone calls
 * `_rpc/message_update`, `_rpc/message_delete`, or `_rpc/session_list`.
 * For each request we run the appropriate Dexie call against
 * `messageRepository.update/delete` (lib/plugin/api/session-api.ts) or
 * the `sessions` table, build a result, and ship it back via the
 * `companion_message_response` Tauri command.
 *
 * The phone never talks directly to the desktop's Dexie — it asks
 * Rust, Rust asks the desktop WebView, the WebView reads / writes
 * Dexie, and the same primitive carries the answer all the way back.
 *
 * Modeled after `lib/sync/desktop-sync-source.ts:69` — same install
 * guard, same bridge-injection pattern for tests.
 */

import {
  preparePairedHistory,
  projectPersonalSessionHistories,
} from "@/lib/execution/personal-visibility"
import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { messageRepository } from "@/lib/plugin/api/message-repository"
import { getDb } from "@/lib/db/schema"
import { MAX_MEDIA_RESPONSE_BYTES, type RuntimeBridge } from "@/lib/headless/types"
import type {
  ChatSession,
  SessionTimelinePage,
  SessionTimelineRequest,
  SessionTurnMessagesPage,
  SessionTurnMessagesRequest,
  StoredMessage,
  TranscriptMessage,
  TranscriptTimelineItem,
} from "@cognia/agent-config-types"
import {
  TRANSCRIPT_DETAIL_PAGE_BYTE_LIMIT,
  TRANSCRIPT_DETAIL_PAGE_DEFAULT,
  TRANSCRIPT_DETAIL_PAGE_MAX,
  TRANSCRIPT_TIMELINE_PAGE_DEFAULT,
  TRANSCRIPT_TIMELINE_PAGE_MAX,
} from "@cognia/agent-config-types"
import type { UIMessage } from "@cognia/plugin-contract/types/plugin/_compat"
import { listen } from "@tauri-apps/api/event"
import { createSharedInstall, type SharedInstallOptions } from "@/lib/tauri/shared-install"
import { invoke } from "@tauri-apps/api/core"
import { isSessionExposed } from "@/lib/chat/session-exposure"
import { getMessageMedia, parseMediaRef } from "@/lib/db/message-media"
import {
  isMessageMediaReferencedBySession,
  LIBRARY_REF_SESSION_ID,
} from "@/lib/db/message-media-refs"
import { commitTranscriptIndexPage } from "@/lib/db/chat-transcript-index"
import {
  encodeTimelineCursor,
  encodeTurnDetailCursor,
  isStandaloneSystemRow,
  projectTranscriptTimeline,
  transcriptTurnVersion,
  validateTimelineCursor,
  validateTurnDetailCursor,
} from "@/lib/chat/transcript/projection"
import { transcriptCapabilitiesV1 } from "@/lib/chat/transcript/source"
import {
  answerFileSpaceAsset,
  FILESPACE_ASSET_EVENT,
  type FileSpaceAssetRequest,
} from "@/lib/filespace/asset-responder"
import {
  FILESPACE_MOUNTS_EVENT,
  readFileSpaceMounts,
  type FileSpaceMountsRequest,
} from "@/lib/filespace/mount-table"
import {
  assertLocalMutationAllowed,
  assertSharedSessionRead,
} from "@/lib/execution/shared-session-access"

const UPDATE_EVENT = "companion://message-update-request"
const DELETE_EVENT = "companion://message-delete-request"
const LIST_EVENT = "companion://session-list-request"
const GET_BY_SESSION_EVENT = "companion://message-get-by-session-request"
const SEND_EVENT = "companion://message-send-request"
const TRANSCRIPT_CAPABILITIES_EVENT = "companion://transcript-capabilities-request"
const SESSION_TIMELINE_EVENT = "companion://session-timeline-request"
const SESSION_TURN_MESSAGES_EVENT = "companion://session-turn-messages-request"
const SESSION_MEDIA_EVENT = "companion://session-media-request"
const RESPONSE_COMMAND = "companion_message_response"
const MAX_SESSION_LIST_PAGE_SIZE = 200

interface UpdateRequestEvent {
  pairedReader?: unknown
  requestId: string
  kind: "update"
  sessionId: string
  messageId: string
  updates: Partial<UIMessage> & Partial<StoredMessage>
}

interface DeleteRequestEvent {
  pairedReader?: unknown
  requestId: string
  kind: "delete"
  sessionId: string
  messageId: string
}

interface SessionListRequestEvent {
  pairedReader?: unknown
  requestId: string
  kind: "session_list"
  limit: number
  offset: number
  before?: number
}

interface GetMessagesRequestEvent {
  pairedReader?: unknown
  requestId: string
  kind: "message_get_by_session"
  sessionId: string
  limit?: number
  offset?: number
}

interface SendMessageRequestEvent {
  requestId: string
  kind: "message_send"
  sessionId: string
  content: string
  role?: string
}

interface TranscriptCapabilitiesRequestEvent {
  requestId: string
  kind: "transcript_capabilities"
}

interface SessionTimelineRequestEvent extends SessionTimelineRequest {
  pairedReader?: unknown
  requestId: string
  kind: "session_timeline"
}

interface SessionTurnMessagesRequestEvent extends SessionTurnMessagesRequest {
  pairedReader?: unknown
  requestId: string
  kind: "session_turn_messages"
}

interface SessionMediaRequestEvent {
  pairedReader?: unknown
  requestId: string
  kind: "session_media"
  sessionId: string
  hash: string
  variant: "thumbnail" | "canonical" | "original"
}

/**
 * The bridge is the shared `RuntimeBridge`, not a local restatement of it.
 *
 * This file used to declare its own three-parameter `invoke`, which is what
 * let `BridgeClient`'s two-parameter one satisfy it: the media bytes went into
 * the `args` slot and the headers were dropped, silently, on the one host that
 * needed them. `respondMedia` is a distinct required method for that reason.
 */

export interface InstallOptions extends SharedInstallOptions {
  /** Trusted isolated person-brain profile; never read from a request payload. */
  partition?: boolean
  /** Inject a Tauri bridge for tests; defaults to the dynamic real one. */
  bridge?: RuntimeBridge
}

/**
 * Listen for the Host's bridged message requests. Shared by every caller and
 * released by the last one ({@link createSharedInstall}), so a StrictMode
 * remount keeps it.
 */
export const installDesktopMessageSource = createSharedInstall<InstallOptions>(async (opts) => {
  let bridge: RuntimeBridge
  if (opts.bridge) {
    bridge = opts.bridge
  } else {
    try {
      bridge = {
        listen,
        invoke: (name, args) => invoke(name, args),
        // Tauri's raw invoke body plus `InvokeOptions.headers`, which is the
        // shape `companion_media_response` reads. Header names are lowercase
        // because the Rust side looks them up that way; Tauri normalizes, the
        // JSON envelope on the headless path does not, and having both sides
        // agree here is cheaper than discovering the difference in a timeout.
        respondMedia: async ({ requestId, bytes, mediaType, etag, error }) => {
          const headers: Record<string, string> = {
            "x-cognia-request-id": requestId,
            "content-type": mediaType,
          }
          if (etag) headers.etag = etag
          if (error) headers["x-cognia-error"] = error
          await invoke("companion_media_response", bytes, { headers })
        },
      }
    } catch {
      return null
    }
  }

  const audience = <T extends { pairedReader?: unknown }>(request: T): T =>
    opts.partition ? { ...request, pairedReader: "owner" } : request

  const offUpdate = await bridge.listen<UpdateRequestEvent>(UPDATE_EVENT, (event) => {
    void respondUpdate(audience(event.payload), bridge)
  })
  const offDelete = await bridge.listen<DeleteRequestEvent>(DELETE_EVENT, (event) => {
    void respondDelete(audience(event.payload), bridge)
  })
  const offList = await bridge.listen<SessionListRequestEvent>(LIST_EVENT, (event) => {
    void respondList(audience(event.payload), bridge)
  })
  const offGetBySession = await bridge.listen<GetMessagesRequestEvent>(
    GET_BY_SESSION_EVENT,
    (event) => {
      void respondGetMessages(audience(event.payload), bridge)
    }
  )
  const offSend = await bridge.listen<SendMessageRequestEvent>(SEND_EVENT, (event) => {
    void respondSendMessage(event.payload, bridge)
  })
  const offTranscriptCapabilities = await bridge.listen<TranscriptCapabilitiesRequestEvent>(
    TRANSCRIPT_CAPABILITIES_EVENT,
    (event) => void respondValue(event.payload.requestId, transcriptCapabilitiesV1(), bridge)
  )
  const offSessionTimeline = await bridge.listen<SessionTimelineRequestEvent>(
    SESSION_TIMELINE_EVENT,
    (event) => void respondSessionTimeline(audience(event.payload), bridge)
  )
  const offSessionTurnMessages = await bridge.listen<SessionTurnMessagesRequestEvent>(
    SESSION_TURN_MESSAGES_EVENT,
    (event) => void respondSessionTurnMessages(audience(event.payload), bridge)
  )
  const offSessionMedia = await bridge.listen<SessionMediaRequestEvent>(
    SESSION_MEDIA_EVENT,
    (event) => void respondSessionMedia(audience(event.payload), bridge)
  )
  // ADR-0222: a live file share reading `/uploads` or `/artifacts` asks for
  // one slice at a time and is answered on this same media channel.
  const offFileSpaceAsset = await bridge.listen<FileSpaceAssetRequest>(
    FILESPACE_ASSET_EVENT,
    (event) => void answerFileSpaceAsset(event.payload, bridge)
  )
  // ...and pulls a conversation's mount table when it needs one fresh.
  const offFileSpaceMounts = await bridge.listen<FileSpaceMountsRequest>(
    FILESPACE_MOUNTS_EVENT,
    (event) => void respondFileSpaceMounts(event.payload, bridge)
  )

  return () => {
    safeUnlisten(offUpdate)
    safeUnlisten(offDelete)
    safeUnlisten(offList)
    safeUnlisten(offGetBySession)
    safeUnlisten(offSend)
    safeUnlisten(offTranscriptCapabilities)
    safeUnlisten(offSessionTimeline)
    safeUnlisten(offSessionTurnMessages)
    safeUnlisten(offSessionMedia)
    safeUnlisten(offFileSpaceAsset)
    safeUnlisten(offFileSpaceMounts)
  }
})

async function respondValue(
  requestId: string,
  result: unknown,
  bridge: RuntimeBridge
): Promise<void> {
  await bridge.invoke(RESPONSE_COMMAND, { requestId, result, error: null })
}

async function respondError(
  requestId: string,
  error: unknown,
  bridge: RuntimeBridge
): Promise<void> {
  await bridge.invoke(RESPONSE_COMMAND, {
    requestId,
    result: null,
    error: error instanceof Error ? error.message : String(error),
  })
}

async function respondFileSpaceMounts(
  request: FileSpaceMountsRequest,
  bridge: RuntimeBridge
): Promise<void> {
  try {
    await respondValue(request.requestId, await readFileSpaceMounts(request), bridge)
  } catch (error) {
    await respondError(request.requestId, error, bridge)
  }
}

async function respondSessionTimeline(
  request: SessionTimelineRequestEvent,
  bridge: RuntimeBridge
): Promise<void> {
  try {
    await respondValue(request.requestId, await readTranscriptTimeline(request), bridge)
  } catch (error) {
    await respondError(request.requestId, error, bridge)
  }
}

async function respondSessionTurnMessages(
  request: SessionTurnMessagesRequestEvent,
  bridge: RuntimeBridge
): Promise<void> {
  try {
    await respondValue(request.requestId, await readTranscriptTurnMessages(request), bridge)
  } catch (error) {
    await respondError(request.requestId, error, bridge)
  }
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer())
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error ?? new Error("Unable to read media bytes"))
    reader.readAsArrayBuffer(blob)
  })
}

async function blobDataUrl(blob: Blob, mediaType: string): Promise<string> {
  const bytes = await readBlobBytes(blob)
  let binary = ""
  const chunkSize = 32 * 1024
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return `data:${mediaType};base64,${btoa(binary)}`
}

async function expandLegacyMediaRefs(row: StoredMessage): Promise<StoredMessage> {
  const parts = await Promise.all(
    row.parts.map(async (part) => {
      const file = part as { type?: unknown; url?: unknown }
      const hash =
        file.type === "file" && typeof file.url === "string" ? parseMediaRef(file.url) : null
      if (!hash) return part
      const media = await getMessageMedia(hash)
      if (!media) return part
      try {
        return {
          ...part,
          url: await blobDataUrl(media.blob, media.mediaType),
        } as typeof part
      } catch {
        return part
      }
    })
  )
  return { ...row, parts }
}

async function respondSessionMedia(
  request: SessionMediaRequestEvent,
  bridge: RuntimeBridge
): Promise<void> {
  const fail = async (code: "INVALID_PARAMS" | "MEDIA_NOT_FOUND" | "MEDIA_TOO_LARGE") => {
    await bridge.respondMedia({
      requestId: request.requestId,
      bytes: new Uint8Array(),
      mediaType: "application/octet-stream",
      error: code,
    })
  }
  if (
    !/^[a-f0-9]{64}$/.test(request.hash) ||
    !["thumbnail", "canonical", "original"].includes(request.variant)
  ) {
    await fail("INVALID_PARAMS")
    return
  }
  // The bytes are read under a key the session (or Files, below) references:
  // an image by its hash, and a file's held original (`original:<hash>`, a
  // conversation upload or a Files upload) — whose stored blob IS the
  // original — by that key, for the original variant only.
  const keys =
    request.variant === "original" ? [request.hash, `original:${request.hash}`] : [request.hash]
  const referenced: string[] = []
  for (const key of keys) {
    if (await isMessageMediaReferencedBySession(request.sessionId, key)) referenced.push(key)
  }
  if (referenced.length === 0) {
    await fail("MEDIA_NOT_FOUND")
    return
  }
  // Files' own pins (ADR-0223 §9): the library's sentinel session is no
  // conversation, so there is no row to expose or share-check. A pin there is
  // this desktop keeping the item in Files — what a paired device's Files page
  // manages — and the reference above is the whole authorization, as it is
  // for a conversation once that conversation is exposed.
  if (request.sessionId !== LIBRARY_REF_SESSION_ID) {
    const session = await getDb().sessions.get(request.sessionId)
    if (!session || !isSessionExposed(session, "external-connector")) {
      await fail("MEDIA_NOT_FOUND")
      return
    }
    try {
      await assertSharedSessionRead(session)
      const rows = await getDb().messages.where("sessionId").equals(request.sessionId).toArray()
      if ((await preparePairedHistory(rows, request.pairedReader)).withheldMessageIds.length) {
        await fail("MEDIA_NOT_FOUND")
        return
      }
    } catch {
      await fail("MEDIA_NOT_FOUND")
      return
    }
  }
  let media: Awaited<ReturnType<typeof getMessageMedia>> = undefined
  let blob: Blob | undefined
  for (const key of referenced) {
    media = await getMessageMedia(key)
    blob =
      key !== request.hash
        ? media?.blob
        : request.variant === "thumbnail"
          ? (media?.thumbBlob ?? media?.blob)
          : request.variant === "original"
            ? media?.originalBlob
            : media?.blob
    if (media && blob) break
  }
  if (!media || !blob) {
    await fail("MEDIA_NOT_FOUND")
    return
  }
  const bytes = await readBlobBytes(blob)
  // Refuse an oversized blob by name. The Host caps media at the same size and
  // already has a 413 branch for it; without this check the frame is dropped
  // on arrival and the device waits out the full timeout for a retryable 503
  // that describes nothing.
  if (bytes.byteLength > MAX_MEDIA_RESPONSE_BYTES) {
    await fail("MEDIA_TOO_LARGE")
    return
  }
  await bridge.respondMedia({
    requestId: request.requestId,
    bytes,
    mediaType: blob.type || media.mediaType,
    etag: `"${request.hash}:${request.variant}"`,
  })
}

/** A projection is never canonical write input, even when the owner submits it. */
export async function assertPairedMessageMutation(
  message: StoredMessage,
  reader?: unknown,
  parts?: unknown
): Promise<void> {
  const projection = await preparePairedHistory([message], "member")
  if (!projection.withheldMessageIds.length) return
  const placeholder = projection.messages[0].parts
  const projectedParts = Array.isArray(placeholder) ? placeholder : []
  const incoming = JSON.stringify(parts)
  if (
    reader !== "owner" ||
    (incoming &&
      projectedParts.some((part) => {
        const text = (part as { text?: unknown }).text
        return typeof text === "string" && incoming.includes(JSON.stringify(text).slice(1, -1))
      }))
  ) {
    throw new PairedMessageConflictError()
  }
}

export class PairedMessageConflictError extends Error {
  readonly code = "personal_visibility_conflict"
  constructor() {
    super("personal_visibility_conflict")
  }
}

async function respondUpdate(req: UpdateRequestEvent, bridge: RuntimeBridge): Promise<void> {
  try {
    const [session, message] = await Promise.all([
      getDb().sessions.get(req.sessionId),
      getDb().messages.get(req.messageId),
    ])
    if (!session || !message || message.sessionId !== req.sessionId)
      throw new Error("SESSION_NOT_FOUND")
    await assertLocalMutationAllowed(session, "message.correctOwn")
    await assertPairedMessageMutation(
      message,
      req.pairedReader,
      req.updates.parts ?? (req.updates as { content?: unknown }).content
    )
    await messageRepository.update(req.messageId, req.updates as Partial<UIMessage>)
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: null,
      error: null,
    })
  } catch (err: unknown) {
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: null,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function respondDelete(req: DeleteRequestEvent, bridge: RuntimeBridge): Promise<void> {
  try {
    const [session, message] = await Promise.all([
      getDb().sessions.get(req.sessionId),
      getDb().messages.get(req.messageId),
    ])
    if (!session || !message || message.sessionId !== req.sessionId)
      throw new Error("SESSION_NOT_FOUND")
    await assertLocalMutationAllowed(session, "message.redactOwn")
    await assertPairedMessageMutation(message, req.pairedReader)
    await messageRepository.delete(req.messageId)
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: null,
      error: null,
    })
  } catch (err: unknown) {
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: null,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function respondList(req: SessionListRequestEvent, bridge: RuntimeBridge): Promise<void> {
  try {
    const page = await readSessionPage(req.limit, req.offset, req.before, req.pairedReader)
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: page,
      error: null,
    })
  } catch (err: unknown) {
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: null,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function respondGetMessages(
  req: GetMessagesRequestEvent,
  bridge: RuntimeBridge
): Promise<void> {
  try {
    const page = await readMessagesPage(req.sessionId, req.limit, req.offset, req.pairedReader)
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: page,
      error: null,
    })
  } catch (err: unknown) {
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: null,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function respondSendMessage(
  req: SendMessageRequestEvent,
  bridge: RuntimeBridge
): Promise<void> {
  try {
    const created = await persistIncomingMessage(req.sessionId, req.content, req.role)
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: created,
      error: null,
    })
  } catch (err: unknown) {
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: req.requestId,
      result: null,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

export type SessionListItem = Pick<
  ChatSession,
  | "id"
  | "title"
  | "kind"
  | "projectId"
  | "characterId"
  | "teamId"
  | "lastMessagePreview"
  | "lastMessageAt"
  | "createdAt"
  | "updatedAt"
>

export interface SessionListPage {
  rows: SessionListItem[]
  next_offset?: number
  has_more?: boolean
}

/** Exposed for tests — production callers use the listener installed above. */
export async function readSessionPage(
  limit: number,
  offset: number,
  before?: number,
  pairedReader?: unknown
): Promise<SessionListPage> {
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new Error("limit must be a positive number")
  }
  if (!Number.isFinite(offset) || offset < 0) {
    throw new Error("offset must be a non-negative number")
  }

  const pageSize = Math.min(limit, MAX_SESSION_LIST_PAGE_SIZE)
  const db = getDb()
  // Use the updatedAt index and stop after one extra visible row. The previous
  // `toArray → filter → sort → slice` path materialized every session,
  // including large system prompts and branch seeds, for a 50-row list.
  const ordered =
    typeof before === "number"
      ? db.sessions.where("updatedAt").below(before).reverse()
      : db.sessions.orderBy("updatedAt").reverse()
  const candidates = await ordered
    .filter((session) => isSessionExposed(session, "external-connector"))
    .offset(offset)
    .limit(pageSize + 1)
    .toArray()
  const accessible: ChatSession[] = []
  for (const session of candidates) {
    try {
      await assertSharedSessionRead(session)
      accessible.push(session)
    } catch {
      // Shared sessions are undiscoverable when current membership cannot be
      // revalidated. A paired device's client.read capability is not enough.
    }
  }
  const hasMore = candidates.length > pageSize
  const rows = (
    await projectPersonalSessionHistories(accessible.slice(0, pageSize), pairedReader)
  ).map(projectSessionListItem)
  const nextOffset = hasMore ? offset + rows.length : undefined

  return {
    rows,
    next_offset: nextOffset,
    has_more: hasMore,
  }
}

function projectSessionListItem(session: ChatSession): SessionListItem {
  return {
    id: session.id,
    title: session.title,
    ...(session.kind !== undefined ? { kind: session.kind } : {}),
    ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
    ...(session.characterId !== undefined ? { characterId: session.characterId } : {}),
    ...(session.teamId !== undefined ? { teamId: session.teamId } : {}),
    ...(session.lastMessagePreview !== undefined
      ? { lastMessagePreview: session.lastMessagePreview }
      : {}),
    ...(session.lastMessageAt !== undefined ? { lastMessageAt: session.lastMessageAt } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  }
}

export interface MessagesPage {
  rows: StoredMessage[]
  next_offset?: number
}

/**
 * Exposed for tests — production callers use the listener installed above.
 *
 * Reads a bounded page directly through the `[sessionId+createdAt]` index.
 * Returning raw `StoredMessage` rows lets the cloud client bulk-apply them
 * without a UIMessage conversion round-trip.
 */
export async function readMessagesPage(
  sessionId: string,
  limit?: number,
  offset?: number,
  pairedReader?: unknown
): Promise<MessagesPage> {
  const session = await getDb().sessions.get(sessionId)
  if (!session || !isSessionExposed(session, "external-connector")) {
    throw new Error("SESSION_NOT_FOUND")
  }
  await assertSharedSessionRead(session)
  const start = typeof offset === "number" && offset > 0 ? offset : 0
  const pageSize = Math.min(typeof limit === "number" && limit > 0 ? limit : 200, 500)
  const collection = getDb().messages.where("[sessionId+createdAt]")
  const candidates = await collection
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .offset(start)
    .limit(pageSize + 1)
    .toArray()
  const hasMore = candidates.length > pageSize
  // Compatibility path for clients predating transcript/media V1. Capable
  // clients never call this full-message API; legacy clients cannot resolve a
  // content-addressed ref, so expand only this bounded wire page.
  const filtered = await preparePairedHistory(candidates.slice(0, pageSize), pairedReader)
  const rows = await Promise.all(
    filtered.messages.map(async (row) => expandLegacyMediaRefs(toWireMessage(row)))
  )
  const end = start + rows.length
  return {
    rows,
    next_offset: hasMore ? end : undefined,
  }
}

/**
 * A stored row as the `StoredMessage` the wire carries, without this host's
 * sync clock. The message middleware (`lib/db/message-sync-revision.ts`)
 * stamps `syncRevision` on every row as the host's own pull cursor: it is not
 * part of `StoredMessage`, means nothing to a client's store, and the page's
 * row schema (`BridgeMessageRow`) is closed, so leaving it on made every page
 * a `contract_output_violation` on a headless host.
 */
function toWireMessage(row: StoredMessage): StoredMessage {
  const { syncRevision: _hostSyncClock, ...message } = row as StoredMessage & {
    syncRevision?: number
  }
  return projectRemoteDocumentData(message, true)
}

const TRANSCRIPT_SCAN_CHUNK = 200
const TRANSCRIPT_MAX_SCANNED_MESSAGES = 2_000

function transcriptError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

async function transcriptRevision(sessionId: string): Promise<{
  revision: number
  activeBranchByGroup?: Record<string, string>
}> {
  const session = await getDb().sessions.get(sessionId)
  // Absence and refusal are different answers. A browser paired to this host
  // owns the conversations it starts here, so a session this brain has never
  // seen is not a client bug: it is the client's own transcript, and saying
  // so is what lets it render its copy instead of an error card.
  if (!session) throw transcriptError("SESSION_NOT_FOUND")
  if (!isSessionExposed(session, "external-connector")) {
    throw transcriptError("INVALID_PARAMS")
  }
  await assertSharedSessionRead(session)
  return {
    revision: session.transcriptRevision ?? 0,
    ...(session.activeBranchByGroup ? { activeBranchByGroup: session.activeBranchByGroup } : {}),
  }
}

/**
 * Up to `limit` rows strictly older than `before`, newest first, read through
 * the `[sessionId+createdAt]` index. IndexedDB orders equal timestamps by
 * primary key, so `(createdAt, id)` is a total order and the keyset never
 * skips or repeats a row — unlike `offset`, which also shifted under every
 * row a streaming reply added at the newest edge.
 */
function readOlderRows(
  sessionId: string,
  before: { createdAt: number; id: string } | undefined,
  limit: number
): Promise<StoredMessage[]> {
  const index = getDb().messages.where("[sessionId+createdAt]")
  if (!before) {
    return index
      .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
      .reverse()
      .limit(limit)
      .toArray()
  }
  return index
    .between([sessionId, 0], [sessionId, before.createdAt], true, true)
    .reverse()
    .filter((row) => row.createdAt < before.createdAt || row.id < before.id)
    .limit(limit)
    .toArray()
}

function keyOf(row: StoredMessage): { createdAt: number; id: string } {
  return { createdAt: row.createdAt, id: row.id }
}

/**
 * Read the newest completed turns without materializing the full session.
 * The cursor names the oldest row the previous page consumed; scanning stops
 * at complete turn boundaries, including explicitly keyed multi-message turns.
 */
export async function readTranscriptTimeline(
  request: SessionTimelineRequest & { pairedReader?: unknown }
): Promise<SessionTimelinePage> {
  const direction = request.direction ?? "backward"
  if (direction !== "backward") throw transcriptError("INVALID_PARAMS")
  const limit = Math.min(
    Math.max(request.limit ?? TRANSCRIPT_TIMELINE_PAGE_DEFAULT, 1),
    TRANSCRIPT_TIMELINE_PAGE_MAX
  )
  const session = await transcriptRevision(request.sessionId)
  let before: { createdAt: number; id: string } | undefined
  if (request.cursor) {
    const validation = validateTimelineCursor(request.cursor, {
      sessionId: request.sessionId,
      direction,
    })
    if (!validation.ok) throw transcriptError(validation.code)
    before = validation.value.before
  }

  const rowsDescending: StoredMessage[] = []
  let completedTurns = 0
  let completeRowCount = 0
  let reachedLimit = false
  const oldestRead = () => {
    const oldest = rowsDescending.at(-1)
    return oldest ? keyOf(oldest) : before
  }

  while (!reachedLimit && rowsDescending.length < TRANSCRIPT_MAX_SCANNED_MESSAGES) {
    const chunk = await readOlderRows(request.sessionId, oldestRead(), TRANSCRIPT_SCAN_CHUNK)
    if (chunk.length === 0) break
    for (const row of chunk) {
      const newer = rowsDescending.at(-1)
      if (newer?.turnKey && newer.turnKey !== row.turnKey) {
        completedTurns += 1
        completeRowCount = rowsDescending.length
        if (completedTurns >= limit) {
          reachedLimit = true
          break
        }
      }
      rowsDescending.push(row)
      if (!row.turnKey && row.role === "user") {
        completedTurns += 1
        completeRowCount = rowsDescending.length
        if (completedTurns >= limit) {
          reachedLimit = true
          break
        }
      }
      if (rowsDescending.length >= TRANSCRIPT_MAX_SCANNED_MESSAGES) break
    }
    if (chunk.length < TRANSCRIPT_SCAN_CHUNK) break
  }

  let oversizedTurnBoundary: StoredMessage | undefined
  let truncatedAtCap = false
  const [following] = await readOlderRows(request.sessionId, oldestRead(), 1)
  if (!reachedLimit && following && rowsDescending.length >= TRANSCRIPT_MAX_SCANNED_MESSAGES) {
    const oldest = rowsDescending.at(-1)
    if (oldest?.turnKey && oldest.turnKey !== following.turnKey) {
      completeRowCount = rowsDescending.length
    }
    if (rowsDescending.every((row) => row.role === "system" && !row.turnKey)) {
      completeRowCount = rowsDescending.length
    }
    if (completeRowCount === 0 && oldest) {
      // Single oversized turn spanning > TRANSCRIPT_MAX_SCANNED_MESSAGES rows:
      // instead of throwing INVALID_PARAMS and stranding every older turn, walk
      // past the rest of this single turn in O(1) extra memory to locate its true
      // oldest row (and user prompt anchor) so we emit one complete turn summary
      // and return a valid continuation cursor for all older turns.
      let probeCursor = keyOf(oldest)
      let turnOldest: StoredMessage = oldest
      let turnAnchorUser: StoredMessage | undefined
      const sameTurn = (row: StoredMessage) =>
        oldest.turnKey ? row.turnKey === oldest.turnKey : !row.turnKey && row.role !== "user"
      for (;;) {
        const extra = await readOlderRows(request.sessionId, probeCursor, TRANSCRIPT_SCAN_CHUNK)
        if (extra.length === 0) break
        let crossedBoundary = false
        for (const row of extra) {
          if (sameTurn(row)) {
            turnOldest = row
            if (row.role === "user") turnAnchorUser = row
            probeCursor = keyOf(row)
          } else if (!oldest.turnKey && !row.turnKey && row.role === "user") {
            // An implicit turn begins at its user message; include it as anchor and stop.
            turnOldest = row
            turnAnchorUser = row
            probeCursor = keyOf(row)
            crossedBoundary = true
            break
          } else {
            crossedBoundary = true
            break
          }
        }
        if (crossedBoundary || extra.length < TRANSCRIPT_SCAN_CHUNK) break
      }
      if (turnAnchorUser && !rowsDescending.some((r) => r.id === turnAnchorUser!.id)) {
        rowsDescending.push(turnAnchorUser)
      }
      oversizedTurnBoundary = turnOldest
      completeRowCount = rowsDescending.length
    }
    if (completeRowCount < rowsDescending.length) {
      truncatedAtCap = true
    }
    rowsDescending.length = completeRowCount
  }
  const rows = rowsDescending.reverse()

  // Cross-page branch context: when any row carries edit/branch metadata or
  // the session tracks active branches, load all branch-tagged rows of the session
  // so `visibleThread` hides unselected cross-turn edit branches consistently even
  // when siblings straddle timeline page boundaries.
  const hasBranchMetadata =
    Boolean(session.activeBranchByGroup && Object.keys(session.activeBranchByGroup).length > 0) ||
    rows.some(
      (row) =>
        typeof row.metadata?.branchGroupId === "string" ||
        typeof row.metadata?.branchOwnerId === "string"
    )
  const branchContextMessages = hasBranchMetadata
    ? await getDb()
        .messages.where("[sessionId+createdAt]")
        .between([request.sessionId, 0], [request.sessionId, Number.MAX_SAFE_INTEGER])
        .filter(
          (row) =>
            typeof row.metadata?.branchGroupId === "string" ||
            typeof row.metadata?.branchOwnerId === "string"
        )
        .toArray()
    : undefined

  // One projection of the Host's own rows feeds the summary index and, when
  // the reader sees every row as stored, the page itself. A reader whose view
  // withholds or rewrites rows gets its own projection, carrying the turn
  // versions of the stored rows: the detail endpoint versions those, so a
  // version taken from the filtered view would never match.
  const hostItems = projectTranscriptTimeline({
    sessionId: request.sessionId,
    revision: session.revision,
    messages: rows,
    activeBranchByGroup: session.activeBranchByGroup,
    branchContextMessages,
  })
  const filtered = await preparePairedHistory(rows, request.pairedReader)
  const asStored =
    filtered.messages.length === rows.length &&
    filtered.messages.every((message, index) => message === rows[index])
  const projected = asStored
    ? hostItems
    : withStoredTurnVersions(
        projectTranscriptTimeline({
          sessionId: request.sessionId,
          revision: session.revision,
          messages: filtered.messages,
          activeBranchByGroup: session.activeBranchByGroup,
          branchContextMessages,
        }),
        hostItems
      )
  const items = projected.slice(-limit)
  // A leading system row is a timeline item too. If the page budget excludes
  // it, leave it for the next request instead of skipping it.
  const first = items[0]
  const firstRow = first
    ? rows.findIndex((row) =>
        first.kind === "system"
          ? row.id === first.message.id
          : row.turnKey === first.turnKey || `turn:${row.id}` === first.turnKey
      )
    : 0
  const consumedFrom = Math.max(0, firstRow)
  const consumedRows = rows.length - consumedFrom
  const boundaryCandidate =
    oversizedTurnBoundary && consumedFrom === 0 ? oversizedTurnBoundary : rows[consumedFrom]
  let hasMore: boolean
  if (consumedRows < rows.length || truncatedAtCap) {
    hasMore = true
  } else if (oversizedTurnBoundary && consumedFrom === 0) {
    const [afterBoundary] = await readOlderRows(request.sessionId, keyOf(oversizedTurnBoundary), 1)
    hasMore = Boolean(afterBoundary)
  } else {
    hasMore = Boolean(following)
  }
  const boundary = boundaryCandidate
  // The summary index is a resumable cache, never a prerequisite for showing
  // the bounded page that was already read successfully. Quota/private-mode
  // failures must not turn a valid transcript response into a server error.
  await commitTranscriptIndexPage({
    sessionId: request.sessionId,
    revision: session.revision,
    items: hostItems.slice(-limit),
    complete: !hasMore,
  }).catch(() => undefined)
  return {
    items,
    revision: session.revision,
    ...(hasMore && boundary
      ? {
          nextCursor: encodeTimelineCursor({
            sessionId: request.sessionId,
            direction,
            before: keyOf(boundary),
          }),
        }
      : {}),
    hasMore,
  }
}

/** Give each completed turn the version its stored rows carry. */
function withStoredTurnVersions(
  items: TranscriptTimelineItem[],
  stored: TranscriptTimelineItem[]
): TranscriptTimelineItem[] {
  const versions = new Map<string, number>()
  for (const item of stored) {
    if (item.kind === "completed-turn") versions.set(item.turnKey, item.detailRevision)
  }
  return items.map((item) => {
    if (item.kind !== "completed-turn") return item
    const version = versions.get(item.turnKey)
    return version === undefined || version === item.detailRevision
      ? item
      : { ...item, detailRevision: version }
  })
}

function toTranscriptMessage(message: StoredMessage): TranscriptMessage {
  return {
    id: message.id,
    sessionId: message.sessionId,
    ...(message.turnKey ? { turnKey: message.turnKey } : {}),
    role: message.role,
    parts: projectRemoteDocumentData(message.parts, true),
    ...(message.senderId ? { senderId: message.senderId } : {}),
    ...(message.senderKind ? { senderKind: message.senderKind } : {}),
    ...(message.collaboration ? { collaboration: message.collaboration } : {}),
    ...(message.metadata ? { metadata: projectRemoteDocumentData(message.metadata, true) } : {}),
    createdAt: message.createdAt,
  }
}

async function readImplicitTurn(sessionId: string, turnKey: string): Promise<StoredMessage[]> {
  const anchorId = turnKey.startsWith("turn:") ? turnKey.slice("turn:".length) : ""
  const anchor = anchorId ? await getDb().messages.get(anchorId) : undefined
  if (!anchor || anchor.sessionId !== sessionId) throw transcriptError("TURN_NOT_FOUND")
  return (
    getDb()
      .messages.where("[sessionId+createdAt]")
      .between([sessionId, anchor.createdAt], [sessionId, Number.MAX_SAFE_INTEGER])
      // IndexedDB orders equal index keys by primary key. A timestamp alone
      // includes earlier messages and can stop at the requested user as though
      // it were the next turn.
      .filter((row) => row.createdAt !== anchor.createdAt || row.id >= anchor.id)
      .until(
        (row) =>
          row.id !== anchor.id &&
          ((!row.turnKey && row.role === "user") || Boolean(row.turnKey && row.turnKey !== turnKey))
      )
      .toArray()
  )
}

/** Read one completed turn with both count and serialized-byte page budgets. */
export async function readTranscriptTurnMessages(
  request: SessionTurnMessagesRequest & { pairedReader?: unknown }
): Promise<SessionTurnMessagesPage> {
  const session = await transcriptRevision(request.sessionId)
  const allRows = request.turnKey.startsWith("turn:")
    ? await readImplicitTurn(request.sessionId, request.turnKey)
    : await getDb()
        .messages.where("[sessionId+turnKey]")
        .equals([request.sessionId, request.turnKey])
        .sortBy("createdAt")
  if (allRows.length === 0) throw transcriptError("TURN_NOT_FOUND")
  // The turn's own version, not the session's: a reply streaming into another
  // turn bumps the session revision on every checkpoint, and must not make
  // this turn's detail stale. `revision` in the request is not compared.
  const detailRevision = transcriptTurnVersion(allRows)
  if (request.detailRevision !== detailRevision) throw transcriptError("TRANSCRIPT_STALE")
  let position = 0
  if (request.cursor) {
    const validation = validateTurnDetailCursor(request.cursor, {
      sessionId: request.sessionId,
      turnKey: request.turnKey,
      detailRevision,
    })
    if (!validation.ok) throw transcriptError(validation.code)
    position = validation.value.position
  }

  const limit = Math.min(
    Math.max(request.limit ?? TRANSCRIPT_DETAIL_PAGE_DEFAULT, 1),
    TRANSCRIPT_DETAIL_PAGE_MAX
  )
  // The thread the Host shows, as in the turn's own summary: a reply that was
  // regenerated leaves its other versions in the turn's rows.
  const { visibleThread } = await import("@/lib/chat/branch-visibility")
  const shown = new Set(
    visibleThread(allRows, session.activeBranchByGroup ?? {}).map((row) => row.id)
  )
  const page: TranscriptMessage[] = []
  let approximateBytes = 2
  const rawSlice = allRows.slice(position, position + limit + 1)
  const filtered = await preparePairedHistory(rawSlice, request.pairedReader)
  const rawIndexById = new Map(rawSlice.map((row, index) => [row.id, index] as const))
  let rawConsumed = 0
  for (const row of filtered.messages) {
    if (page.length >= limit) break
    if (!shown.has(row.id)) {
      rawConsumed = Math.max(rawConsumed, (rawIndexById.get(row.id) ?? rawConsumed) + 1)
      continue
    }
    let message = toTranscriptMessage(row)
    let messageBytes = new TextEncoder().encode(JSON.stringify(message)).byteLength + 1
    if (page.length > 0 && approximateBytes + messageBytes > TRANSCRIPT_DETAIL_PAGE_BYTE_LIMIT)
      break
    if (page.length === 0 && messageBytes > TRANSCRIPT_DETAIL_PAGE_BYTE_LIMIT) {
      // Single row exceeds the 2 MiB per-page detail limit: return a
      // bounded omitted-message placeholder instead of failing with INVALID_PARAMS
      // so the client receives a continuation cursor and can read subsequent rows.
      message = {
        id: row.id,
        sessionId: row.sessionId,
        ...(row.turnKey ? { turnKey: row.turnKey } : {}),
        role: row.role,
        parts: [
          {
            type: "text",
            text: `[Message omitted: ${messageBytes.toLocaleString()} bytes exceeds ${TRANSCRIPT_DETAIL_PAGE_BYTE_LIMIT.toLocaleString()}-byte detail limit]`,
          },
        ],
        ...(row.senderId ? { senderId: row.senderId } : {}),
        ...(row.senderKind ? { senderKind: row.senderKind } : {}),
        ...(row.collaboration ? { collaboration: row.collaboration } : {}),
        metadata: {
          transcriptOmitted: {
            reason: "oversized",
            byteLength: messageBytes,
            byteLimit: TRANSCRIPT_DETAIL_PAGE_BYTE_LIMIT,
          },
        },
        createdAt: row.createdAt,
      }
      messageBytes = new TextEncoder().encode(JSON.stringify(message)).byteLength + 1
    }
    page.push(message)
    approximateBytes += messageBytes
    const rawIdx = rawIndexById.get(row.id)
    if (rawIdx !== undefined) rawConsumed = Math.max(rawConsumed, rawIdx + 1)
    else rawConsumed += 1
  }
  if (rawConsumed === 0 && rawSlice.length > 0 && filtered.messages.length === 0) {
    rawConsumed = rawSlice.length
  }
  const nextPosition = position + rawConsumed
  const hasMore = nextPosition < allRows.length
  return {
    messages: page,
    revision: session.revision,
    detailRevision,
    total: allRows.length,
    approximateBytes,
    ...(hasMore
      ? {
          nextCursor: encodeTurnDetailCursor({
            sessionId: request.sessionId,
            turnKey: request.turnKey,
            detailRevision,
            position: nextPosition,
          }),
        }
      : {}),
    hasMore,
  }
}

/**
 * Full-text history search from a paired device whose local Dexie only holds a
 * bounded recent window. The Host searches its whole history; a
 * shared conversation stays invisible unless the reader passes the same
 * shared-session read check every paired transcript read here applies.
 */
export async function searchSessionHistory(payload: unknown) {
  const { handleHostChatHistorySearch } = await import("@/lib/chat/search/host-history-search")
  return handleHostChatHistorySearch(payload, { assertSessionRead: assertSharedSessionRead })
}

export interface SessionMessageLocation {
  found: boolean
  revision: number
  itemKey?: string
  turnKey?: string
  detailRevision?: number
  positionInTurn?: number
  pageCursor?: string
}

/**
 * Locate a message inside a Host session's timeline projection.
 *
 * Returns the turn identity, turn `detailRevision`, position within that turn,
 * and an optional `pageCursor` positioned immediately after the turn so a paired
 * client can navigate straight to deep-linked or search-hit messages even when
 * they sit outside the local sync tail.
 */
export async function locateTranscriptMessage(payload: unknown): Promise<SessionMessageLocation> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw transcriptError("INVALID_PARAMS")
  }
  const record = payload as Record<string, unknown>
  const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : ""
  const messageId = typeof record.messageId === "string" ? record.messageId.trim() : ""
  if (!sessionId || !messageId || sessionId.length > 1000 || messageId.length > 1000) {
    throw transcriptError("INVALID_PARAMS")
  }
  const pairedReader = record.pairedReader
  const session = await transcriptRevision(sessionId)
  const target = await getDb().messages.get(messageId)
  if (!target || target.sessionId !== sessionId) {
    return { found: false, revision: session.revision }
  }
  const targetAccess = await preparePairedHistory([target], pairedReader)
  if (targetAccess.withheldMessageIds.includes(messageId)) {
    return { found: false, revision: session.revision }
  }

  const allRows = (await getDb()
    .messages.where("[sessionId+createdAt]")
    .between([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER])
    .toArray()) as StoredMessage[]
  allRows.sort((a, b) =>
    a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  )

  const { visibleThread } = await import("@/lib/chat/branch-visibility")
  const visibleIds = new Set(
    visibleThread(allRows, session.activeBranchByGroup ?? {}).map((row) => row.id)
  )

  // Partition using the exact turn-grouping rules of `projectTranscriptTimeline`.
  type Bucket =
    | { kind: "system"; itemKey: string; rows: [StoredMessage]; endIndex: number }
    | { kind: "turn"; itemKey: string; turnKey: string; rows: StoredMessage[]; endIndex: number }

  const buckets: Bucket[] = []
  let current: { turnKey: string; rows: StoredMessage[] } | null = null
  const flush = (endIndex: number) => {
    if (!current) return
    buckets.push({
      kind: "turn",
      itemKey: current.turnKey,
      turnKey: current.turnKey,
      rows: current.rows,
      endIndex,
    })
    current = null
  }

  for (let i = 0; i < allRows.length; i++) {
    const message = allRows[i]!
    if (isStandaloneSystemRow(message, current !== null)) {
      flush(i - 1)
      buckets.push({
        kind: "system",
        itemKey: `system:${message.id}`,
        rows: [message],
        endIndex: i,
      })
      continue
    }
    const explicitKey = message.turnKey
    const startsNewImplicitTurn = message.role === "user" && current !== null && !explicitKey
    const changesExplicitTurn =
      explicitKey !== undefined && current !== null && explicitKey !== current.turnKey
    if (startsNewImplicitTurn || changesExplicitTurn) flush(i - 1)
    if (!current) {
      const turnKey = explicitKey ?? `turn:${message.id}`
      current = { turnKey, rows: [] }
    }
    current.rows.push(message)
  }
  flush(allRows.length - 1)

  const match = buckets.find((bucket) => bucket.rows.some((row) => row.id === messageId))
  if (!match) {
    return { found: false, revision: session.revision }
  }
  const hasVisibleRow = match.rows.some((row) => visibleIds.has(row.id))
  if (!hasVisibleRow) {
    return { found: false, revision: session.revision }
  }

  const newerRow = allRows[match.endIndex + 1]
  const pageCursor = newerRow
    ? encodeTimelineCursor({
        sessionId,
        direction: "backward",
        before: keyOf(newerRow),
      })
    : undefined

  if (match.kind === "system") {
    return {
      found: true,
      revision: session.revision,
      itemKey: match.itemKey,
      ...(pageCursor ? { pageCursor } : {}),
    }
  }

  const positionInTurn = match.rows.findIndex((row) => row.id === messageId)
  return {
    found: true,
    revision: session.revision,
    itemKey: match.itemKey,
    turnKey: match.turnKey,
    detailRevision: transcriptTurnVersion(match.rows),
    ...(positionInTurn >= 0 ? { positionInTurn } : {}),
    ...(pageCursor ? { pageCursor } : {}),
  }
}

/**
 * Exposed for tests — production callers use the listener installed above.
 *
 * Persists a message that arrived from a remote client (mobile) into the
 * desktop's Dexie. The desktop's normal chat flow drives any AI reply: if
 * the session is currently open on the desktop, the sidecar pipeline will
 * pick up the new message and stream a reply; if the desktop has the
 * session closed, the user message sits until the session is resumed.
 *
 * Phase A2 deliberately leaves the auto-trigger-sidecar step out — that
 * needs a UX design pass for offline-session handling, streaming UI on
 * mobile, and concurrent-edit collision recovery. Captured for follow-up.
 */
export async function persistIncomingMessage(
  sessionId: string,
  content: string,
  role: string | undefined
): Promise<{ message_id: string }> {
  if (!sessionId || typeof sessionId !== "string") {
    throw new Error("sessionId must be a non-empty string")
  }
  if (typeof content !== "string" || content.length === 0) {
    throw new Error("content must be a non-empty string")
  }
  const session = await getDb().sessions.get(sessionId)
  if (!session || !isSessionExposed(session, "external-connector")) {
    throw new Error("SESSION_NOT_FOUND")
  }
  await assertLocalMutationAllowed(session, "session.post")
  const normalizedRole: "user" | "assistant" = role === "assistant" ? "assistant" : "user"
  const message: UIMessage = {
    id: generateMessageId(),
    role: normalizedRole,
    content,
    createdAt: new Date(),
  }
  const created = await messageRepository.create(sessionId, message)
  return { message_id: created.id }
}

function generateMessageId(): string {
  // 16 chars of base32-ish — enough for collision-free addressing without
  // pulling nanoid into this module (Dexie consumers already use nanoid
  // elsewhere; this helper avoids adding another import path here).
  const bytes = new Uint8Array(12)
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")
}

/** Test-only — forget the shared listener. */
export function __resetInstalledForTests(): void {
  installDesktopMessageSource.reset()
}
