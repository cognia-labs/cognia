/**
 * Turn a private conversation into a shared one (ADR-0177).
 *
 * What is sent is one confirmed batch (`shared-import-batch.ts`): the room is
 * filled while it is still closed, opened only if the conversation is still the
 * one confirmed, and bound to the local conversation only once both hold the
 * same messages.
 */

import * as personalSinkHost from "@/lib/execution/personal-sink"
import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import type {
  AuthorRef,
  ChatSharingAttempt,
  SessionEvent,
  SharedSession,
  SharedToolDetail,
  StoredMessage,
} from "@cognia/agent-config-types"
import { assertSessionWritable } from "@/lib/chat/session-write-guard"
import { appendCollabChatEvents, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { getDb } from "@/lib/db/schema"
import { assertFetchTargetAllowed } from "@/lib/web/fetch-guard"
import { bytesToBase64 } from "@/lib/utils/image-bytes"
import { getMessageMedia, parseMediaRef } from "@/lib/db/message-media"
import { initialRoomMemoryFields } from "@/lib/chat/room/settings"
import {
  CollabError,
  SESSION_IMPORT_BATCH_LIMIT,
  type CollabClient,
  type SessionImportEvent,
} from "./client"
import { sharedAttachmentId, sharedAttachmentUnavailablePart } from "./shared-attachment-part"
import { assertSharedChatClientEnabled } from "./shared-chat-feature"
import { personalMarkContextForSession } from "@/lib/execution/personal-marks"
import { recordPersonalSinkReceipt } from "@/lib/execution/personal-sink"
import { effectivePersonalMarks } from "@cognia/plugin-contract/types/execution/personal-visibility"
import { resolveAuthoritativeSessionMessages } from "@/lib/export/resolve-session-messages"
import { createSharedAssistantProjector } from "./shared-assistant-projection"
import {
  assertNoTurnRunning,
  isRecalledMessage,
  prepareSharedImportBatch,
  sharedImportMetadata,
  withholdForSharedImport,
  type SharedImportBatch,
  type SharedImportTarget,
} from "./shared-import-batch"
import { projectSharedDerivedText } from "./shared-personal-projection"
import { discardSharingAttempt, writeSharingAttempt } from "./shared-sharing-attempt"

type SharedChatConversionClient = { readonly baseUrl?: string } & Pick<
  CollabClient,
  | "identity"
  | "createSharedSession"
  | "getSharedSession"
  | "listSessionMembers"
  | "deleteSharedSession"
  | "importSessionEvents"
  | "appendSessionEvent"
  | "listSessionEvents"
  | "updateSharedSession"
  | "initializeSessionAttachment"
  | "uploadSessionAttachment"
  | "commitSessionAttachment"
>

export async function resolveSharedAttachmentParts(
  client: Pick<CollabClient, "createSessionAttachmentDownloadTicket" | "downloadSessionAttachment">,
  orgId: string,
  sessionId: string,
  parts: StoredMessage["parts"]
): Promise<StoredMessage["parts"]> {
  return Promise.all(
    parts.map(async (part): Promise<StoredMessage["parts"][number]> => {
      const id = sharedAttachmentId(part)
      if (!id) return part
      // The server answers 410 once it knows the bytes will not come: they
      // never arrived, or the attachment was deleted. A placeholder lets the
      // reader move past the message; anything else (offline, a storage
      // fault) is worth retrying, so it still fails the pull.
      const unavailable = () =>
        sharedAttachmentUnavailablePart(
          id,
          part as { filename?: unknown; mediaType?: unknown }
        ) as unknown as StoredMessage["parts"][number]
      let grant: Awaited<ReturnType<CollabClient["createSessionAttachmentDownloadTicket"]>>
      try {
        grant = await client.createSessionAttachmentDownloadTicket(orgId, sessionId, id)
      } catch (error) {
        if (error instanceof CollabError && error.status === 410) return unavailable()
        throw error
      }
      const attachment = grant.attachment
      if (
        attachment.id !== id ||
        attachment.sessionId !== sessionId ||
        ("orgId" in attachment && attachment.orgId !== orgId) ||
        attachment.status !== "available"
      ) {
        throw new Error("Shared attachment scope mismatch")
      }
      let blob: Blob
      try {
        blob = await client.downloadSessionAttachment(orgId, id, grant.ticket)
      } catch (error) {
        // The ticket proved the session readable a moment ago; the object
        // route hides an attachment deleted since then.
        if (error instanceof CollabError && (error.status === 410 || error.status === 404))
          return unavailable()
        throw error
      }
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (
        bytes.byteLength !== attachment.byteLength ||
        (await sha256Hex(bytes)) !== attachment.sha256
      ) {
        throw new Error("Shared attachment integrity mismatch")
      }
      return {
        ...part,
        mediaType: attachment.mediaType,
        url: `data:${attachment.mediaType};base64,${bytesToBase64(bytes)}`,
      } as StoredMessage["parts"][number]
    })
  )
}

export interface SharedChatConversionInput extends SharedImportTarget {
  /** Digest of the batch the owner confirmed (`prepareSharedImportBatch`). */
  batchDigest: string
}

export interface SharedChatConversionResult {
  session: SharedSession
  importedMessageCount: number
  importedAttachmentCount: number
  /**
   * Messages edited here while the room was opening whose new text the room
   * refused: it takes a correction only from a message's author, and an
   * assistant's reply has none. This device keeps the edit, the room does not.
   */
  refusedEditCount: number
}

/** The conversation is no longer what its owner confirmed. Nothing was opened. */
export class SharedImportChangedError extends Error {
  constructor() {
    super("The conversation changed since it was reviewed")
    this.name = "SharedImportChangedError"
  }
}

/** One message alone is more than the service takes. */
export class SharedImportMessageTooLargeError extends Error {
  constructor(readonly messageId: string) {
    super("A message is too large to share")
    this.name = "SharedImportMessageTooLargeError"
  }
}

function hasFilePart(message: StoredMessage): boolean {
  return message.parts.some((part) => part.type === "file")
}

function authorFor(message: StoredMessage, importerUserId: string): AuthorRef {
  if (message.collaboration?.author) return message.collaboration.author
  if (message.role === "assistant") {
    return { kind: "agent", id: message.senderId ?? "assistant", source: "local-import" }
  }
  if (message.role === "system") return { kind: "system", id: "system", source: "local-import" }
  return { kind: "human", id: message.senderId ?? importerUserId, source: "local-import" }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * In-process attachment references: the bytes are already on this machine, so
 * resolving one reaches no network and needs no guard.
 */
const LOCAL_ATTACHMENT_SCHEMES = ["data:", "blob:"]

/**
 * Read one local attachment's bytes for upload.
 *
 * `part.url` is NOT trustworthy. Session rows reach Dexie from the external
 * agent importers (`lib/session-import/adapters/*`), where the url is whatever
 * the foreign transcript carried — OpenCode alone can produce a remote
 * `source.url` or a bare filesystem path. Converting such a session to shared
 * would otherwise make the authenticated webview fetch an attacker-chosen
 * origin and upload the response to the collab server.
 *
 * `data:`/`blob:` resolve locally and pass. Everything else goes through the
 * shared SSRF floor (`@cognia/network-guard` via `lib/web/fetch-guard`), which
 * permits only public http(s) — no loopback, LAN, or cloud metadata.
 */
async function readLocalAttachment(part: FilePart): Promise<Uint8Array> {
  if (parseMediaRef(part.url)) {
    const media = await getMessageMedia(part.url)
    if (!media) throw new Error("Local attachment could not be read")
    return new Uint8Array(await media.blob.arrayBuffer())
  }
  if (!LOCAL_ATTACHMENT_SCHEMES.some((scheme) => part.url.startsWith(scheme))) {
    assertFetchTargetAllowed(part.url)
  }
  const response = await fetch(part.url)
  if (!response.ok) throw new Error("Local attachment could not be read")
  return new Uint8Array(await response.arrayBuffer())
}

export async function uploadMessageAttachments(
  client: Pick<
    CollabClient,
    "initializeSessionAttachment" | "uploadSessionAttachment" | "commitSessionAttachment"
  >,
  orgId: string,
  sharedSessionId: string,
  message: StoredMessage
): Promise<{ parts: StoredMessage["parts"]; attachmentIds: string[] }> {
  const sourceDb = getDb()
  const assertCurrentAccount = () => {
    if (getDb() !== sourceDb)
      throw new DOMException("Shared attachment upload cancelled", "AbortError")
  }
  const attachmentIds: string[] = []
  const parts: StoredMessage["parts"] = []
  for (const part of message.parts) {
    assertCurrentAccount()
    if (!isUploadable(part)) {
      parts.push(part)
      continue
    }
    const bytes = await readLocalAttachment(part)
    assertCurrentAccount()
    const initialized = await client.initializeSessionAttachment(orgId, sharedSessionId, {
      fileName: part.filename ?? "attachment",
      mediaType: part.mediaType,
      byteLength: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    })
    assertCurrentAccount()
    await client.uploadSessionAttachment(
      orgId,
      initialized.attachment.id,
      initialized.ticket,
      bytes
    )
    assertCurrentAccount()
    attachmentIds.push(initialized.attachment.id)
    parts.push({ ...part, url: `cognia://shared-attachment/${initialized.attachment.id}` })
  }
  return { parts: projectRemoteDocumentData(parts, true), attachmentIds }
}

type FilePart = Extract<StoredMessage["parts"][number], { type: "file" }>

/** A file whose bytes are still only here. A document sent as text has none. */
function isUploadable(part: StoredMessage["parts"][number]): part is FilePart {
  return (
    part.type === "file" &&
    typeof (part as { text?: unknown }).text !== "string" &&
    sharedAttachmentId(part) === null
  )
}

function isToolLikePart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false
  const type = (part as { type?: unknown }).type
  return typeof type === "string" && (type.startsWith("tool-") || type === "dynamic-tool")
}

function stripImportedToolOutputForSummary(part: unknown, tier: SharedToolDetail): unknown {
  if (tier !== "summary" || !isToolLikePart(part)) return part
  const record = part as Record<string, unknown>
  if (!("output" in record) && !("result" in record)) return part
  const { output: _output, result: _result, ...rest } = record
  return rest
}

function stripProviderFields(part: StoredMessage["parts"][number]): StoredMessage["parts"][number] {
  if (!part || typeof part !== "object") return part
  const record = part as Record<string, unknown>
  if (
    !("providerMetadata" in record) &&
    !("callProviderMetadata" in record) &&
    !("rawInput" in record) &&
    !("rawOutput" in record)
  ) {
    return part
  }
  const {
    providerMetadata: _pm,
    callProviderMetadata: _cpm,
    rawInput: _ri,
    rawOutput: _ro,
    ...rest
  } = record
  return rest as StoredMessage["parts"][number]
}

/**
 * Apply the same room tool-detail and PII projection used by live shared runs
 * to imported historical messages (#12). Verified uploaded shared attachments
 * (`cognia://shared-attachment/...`) are preserved on assistant messages while
 * reasoning, raw tool args/outputs (at `summary` tier), and PII are projected.
 */
function projectImportedMessageParts(
  message: StoredMessage,
  uploadedParts: StoredMessage["parts"],
  projector: ReturnType<typeof createSharedAssistantProjector>,
  tier: SharedToolDetail,
  wasWithheldPersonal: boolean
): StoredMessage["parts"] {
  const remoteClean = projectRemoteDocumentData(uploadedParts, true)
  if (wasWithheldPersonal) return remoteClean

  if (message.role === "assistant") {
    const projected = projector
      .project(message.id, remoteClean, "settled")
      .map((part) => stripImportedToolOutputForSummary(part, tier)) as StoredMessage["parts"]
    const sharedAttachments = remoteClean
      .filter((part) => sharedAttachmentId(part) !== null)
      .map(stripProviderFields)
    return [...projected, ...sharedAttachments]
  }

  return remoteClean
    .filter((part) => {
      if (!part || typeof part !== "object") return true
      const type = (part as { type?: unknown }).type
      return type !== "reasoning" && !isToolLikePart(part)
    })
    .map(stripProviderFields)
}

/** One conversion under way: what is shared, and the room it goes into. */
interface ImportRun {
  client: SharedChatConversionClient
  db: ReturnType<typeof getDb>
  batch: SharedImportBatch
  attempt: ChatSharingAttempt
  room: SharedSession
  importerUserId: string
}

/** What the room holds for one message of the batch. */
interface RoomMessage {
  source: StoredMessage
  /** The event that last shaped it. */
  event: SessionEvent
  version: number
  /** The local content the room was last told of; null once it was redacted. */
  content: string | null
}

const EVENT_PAGE_SIZE = 200
/** Rounds of edits followed while landing. More means the conversation is in use. */
const LANDING_ROUNDS = 10

function assertSameAccount(db: ReturnType<typeof getDb>): void {
  if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
}

function contentOf(message: StoredMessage): string {
  return JSON.stringify([message.role, message.parts])
}

/**
 * Share the whole history of a private conversation.
 *
 * Until the room opens nothing is shared: a conversation that changed since it
 * was confirmed stops here with {@link SharedImportChangedError}, and the next
 * try replaces the unfinished room. Once it is open the room follows this
 * device: what was edited or deleted meanwhile is corrected or redacted there
 * before the conversation is bound to it.
 */
export async function convertLocalSessionToShared(
  client: SharedChatConversionClient,
  input: SharedChatConversionInput
): Promise<SharedChatConversionResult> {
  assertSharedChatClientEnabled()
  const db = getDb()
  const batch = await prepareSharedImportBatch(client, input)
  if (batch.digest !== input.batchDigest) throw new SharedImportChangedError()
  const identity = await client.identity(batch.orgId)
  assertSameAccount(db)

  const base = { client, db, batch, importerUserId: identity.userId }
  const resumed = await resumeImport(base)
  const run = resumed?.run ?? (await startImport(base))
  await recordWithheldContent(run)
  const events = await importMessages(run, resumed?.events ?? new Map())

  let room = run.room
  if (
    room.status === "importing" &&
    (await prepareSharedImportBatch(client, input)).digest !== batch.digest
  )
    throw new SharedImportChangedError()
  // A paired device may hold only part of the history. What it held when the
  // room opened tells a row it never cached from one deleted since.
  const heldBefore = batch.origin === "host" ? await readHeldContent(run) : null
  if (room.status === "importing") {
    room = await client.updateSharedSession(batch.orgId, room.id, {
      status: "active",
      operationId: `${run.attempt.operation}:activate`,
      baseRevision: room.revision,
    })
    assertSameAccount(db)
  }

  const refusedEditCount = await landImport({ ...run, room }, events, heldBefore)
  return {
    session: room,
    importedMessageCount: batch.messages.length,
    importedAttachmentCount: batch.attachmentCount,
    refusedEditCount,
  }
}

type ImportBase = Omit<ImportRun, "attempt" | "room">

/**
 * Go on with the room an earlier try of this same batch left. Any other
 * unfinished share of the conversation is given up, and its room with it.
 */
async function resumeImport(
  base: ImportBase
): Promise<{ run: ImportRun; events: Map<string, SessionEvent> } | null> {
  const { client, db, batch } = base
  const attempt = (await db.sessions.get(batch.localSessionId))?.sharingAttempt
  if (!attempt) return null
  if (attempt.kind === "history" && attempt.digest === batch.digest) {
    const run = { ...base, attempt, room: await openRoom(base, attempt) }
    if (run.room.status === "importing" || run.room.status === "active") {
      const events = await readImportedEvents(run)
      if (events) return { run, events }
    }
  }
  await discardSharingAttempt(client, batch.localSessionId, attempt)
  assertSameAccount(db)
  return null
}

async function startImport(base: ImportBase): Promise<ImportRun> {
  const { batch } = base
  const attempt: ChatSharingAttempt = {
    kind: "history",
    // The digest ties the room to the confirmed batch; the random part keeps a
    // batch shared again after its room was deleted from naming the deleted one.
    operation: `chat-import:${batch.localSessionId}:${batch.digest.slice(0, 32)}:${crypto.randomUUID()}`,
    ...(batch.endpoint ? { endpoint: batch.endpoint } : {}),
    orgId: batch.orgId,
    workspaceId: batch.workspaceId,
    digest: batch.digest,
  }
  await writeSharingAttempt(batch.localSessionId, attempt)
  return { ...base, attempt, room: await openRoom(base, attempt) }
}

/** Create the attempt's room, or have the server name the one it made before. */
async function openRoom(
  { client, db, batch }: ImportBase,
  attempt: ChatSharingAttempt
): Promise<SharedSession> {
  const { orgId, workspaceId } = batch
  const room = await client.createSharedSession(orgId, workspaceId, {
    title: await projectSharedDerivedText(batch.session.title, batch.localSessionId, undefined, {
      kind: "shared-title",
      orgId,
      workspaceId,
    }),
    importing: true,
    operationId: `${attempt.operation}:create`,
  })
  assertSameAccount(db)
  if (room.orgId !== orgId || room.workspaceId !== workspaceId)
    throw new Error("The server answered with a conversation of another workspace")
  if (attempt.sharedSessionId !== room.id)
    await writeSharingAttempt(batch.localSessionId, { ...attempt, sharedSessionId: room.id })
  return room
}

const messageOperation = ({ attempt }: ImportRun, messageId: string) =>
  `${attempt.operation}:message:${messageId}`

/**
 * The messages the room already holds, by operation id. Null when it was also
 * told of later edits: then it no longer holds the batch as confirmed.
 */
async function readImportedEvents(run: ImportRun): Promise<Map<string, SessionEvent> | null> {
  const { client, db, batch, attempt, room } = run
  const events = new Map<string, SessionEvent>()
  const messages = new Map(
    batch.messages.map((message) => [messageOperation(run, message.id), message])
  )
  let edited = false
  let cursor = 0
  for (;;) {
    const page = await client.listSessionEvents(batch.orgId, room.id, cursor)
    assertSameAccount(db)
    for (const event of page) {
      if (event.sessionId !== room.id || event.sequence !== cursor + 1)
        throw new Error("Shared import history is incomplete")
      cursor = event.sequence
      if (!event.operationId.startsWith(`${attempt.operation}:`)) continue
      const message = messages.get(event.operationId)
      if (!message) {
        edited ||= event.kind === "message.corrected" || event.kind === "message.redacted"
        continue
      }
      if (
        event.payload.messageId !== message.id ||
        event.payload.role !== message.role ||
        !Array.isArray(event.payload.parts)
      )
        throw new Error("Shared import history does not match the local message")
      events.set(event.operationId, event)
    }
    if (page.length < EVENT_PAGE_SIZE) return edited ? null : events
  }
}

/** Later readers of the room are not known, so personal content never goes in. */
async function recordWithheldContent({ db, batch, room }: ImportRun): Promise<void> {
  if (!batch.withheldMessageIds.length) return
  const withheld = new Set(batch.withheldMessageIds)
  const markContext = await personalMarkContextForSession(db, batch.session)
  for (const message of batch.source) {
    if (!withheld.has(message.id)) continue
    await recordPersonalSinkReceipt(
      personalSinkHost.sessionPersonalSinkContext(batch.localSessionId),
      effectivePersonalMarks(message, batch.session, markContext).map((mark) => mark.person),
      "withhold",
      JSON.stringify(message.parts),
      { kind: "shared-session", orgId: batch.orgId, sessionId: room.id }
    )
  }
}

function roomProjector({ batch, room }: ImportRun) {
  const tier: SharedToolDetail = room.toolDetail ?? "summary"
  const projector = createSharedAssistantProjector({
    tier,
    workspaceRoot: batch.session.workingDir,
  })
  return (message: StoredMessage, parts: StoredMessage["parts"], withheld: boolean) =>
    projectImportedMessageParts(message, parts, projector, tier, withheld)
}

/** Put the whole batch into the room, and answer its events by operation id. */
async function importMessages(
  run: ImportRun,
  held: ReadonlyMap<string, SessionEvent>
): Promise<Map<string, SessionEvent>> {
  const { client, db, batch, room } = run
  const withheld = new Set(batch.withheldMessageIds)
  const project = roomProjector(run)
  const events = new Map(held)
  let waiting: SessionImportEvent[] = []
  const flush = async () => {
    const next = waiting
    waiting = []
    for (const event of await importEvents(run, next)) events.set(event.operationId, event)
  }
  for (const message of batch.messages) {
    assertSameAccount(db)
    const operationId = messageOperation(run, message.id)
    const stored = held.get(operationId)
    if (stored) {
      // The answer to this message arrived nowhere: its files may still be unbound.
      if (room.status === "importing") await bindImportedAttachments(run, message, stored)
      continue
    }
    const uploaded = hasFilePart(message)
      ? await uploadMessageAttachments(client, batch.orgId, room.id, message)
      : { parts: message.parts, attachmentIds: [] }
    const author = authorFor(message, run.importerUserId)
    const metadata = sharedImportMetadata(message)
    waiting.push({
      kind: "message.created",
      operationId,
      actorLabel: author.displayName,
      payload: {
        messageId: message.id,
        role: message.role,
        parts: project(message, uploaded.parts, withheld.has(message.id)),
        createdAt: message.createdAt,
        author,
        imported: true,
        ...(metadata ? { metadata } : {}),
      },
    })
    if (uploaded.attachmentIds.length) {
      // Stored at once, so an interrupted import finds these files again
      // instead of uploading them a second time.
      await flush()
      await bindAttachments(run, uploaded.attachmentIds, events.get(operationId)!)
    } else if (waiting.length >= SESSION_IMPORT_BATCH_LIMIT) await flush()
  }
  await flush()
  return events
}

/** Import events in order, in halves when they are too much for one request. */
async function importEvents(
  run: ImportRun,
  events: readonly SessionImportEvent[]
): Promise<SessionEvent[]> {
  if (!events.length) return []
  let stored: SessionEvent[]
  try {
    stored = await run.client.importSessionEvents(run.batch.orgId, run.room.id, events)
  } catch (error) {
    if (!(error instanceof CollabError) || error.status !== 413) throw error
    if (events.length === 1)
      throw new SharedImportMessageTooLargeError(String(events[0].payload.messageId))
    const half = Math.ceil(events.length / 2)
    return [
      ...(await importEvents(run, events.slice(0, half))),
      ...(await importEvents(run, events.slice(half))),
    ]
  }
  assertSameAccount(run.db)
  if (
    stored.length !== events.length ||
    stored.some((event, index) => event.operationId !== events[index].operationId)
  )
    throw new Error("The server did not store the import as it was sent")
  return stored
}

async function bindAttachments(
  { client, db, batch, room }: ImportRun,
  attachmentIds: readonly string[],
  event: SessionEvent
): Promise<void> {
  await Promise.all(
    attachmentIds.map((attachmentId) =>
      client.commitSessionAttachment(batch.orgId, room.id, attachmentId, event.id)
    )
  )
  assertSameAccount(db)
}

async function bindImportedAttachments(
  run: ImportRun,
  message: StoredMessage,
  stored: SessionEvent
): Promise<void> {
  if (!message.parts.some(isUploadable)) return
  // The projection may reorder parts, so ids tell which ones this import made.
  const named = new Set(message.parts.map(sharedAttachmentId))
  const uploaded = (stored.payload.parts as unknown[])
    .map(sharedAttachmentId)
    .filter((id): id is string => id !== null && !named.has(id))
  await bindAttachments(run, uploaded, stored)
}

/** The content of the batch's messages as this device holds them, by id. */
async function readHeldContent({ db, batch }: ImportRun): Promise<Map<string, string>> {
  const rows = await db.messages.bulkGet(batch.source.map((message) => message.id))
  return new Map(
    rows.filter((row): row is StoredMessage => !!row).map((row) => [row.id, contentOf(row)])
  )
}

/**
 * Bind the local conversation to its open room, once both hold the same
 * messages. Answers how many local edits the room refused.
 */
async function landImport(
  run: ImportRun,
  events: ReadonlyMap<string, SessionEvent>,
  heldBefore: ReadonlyMap<string, string> | null
): Promise<number> {
  const messages = run.batch.source.map((source): RoomMessage => {
    const event = events.get(messageOperation(run, source.id))
    if (!event) throw new Error("The shared conversation does not hold every message")
    return { source, event, version: 1, content: contentOf(source) }
  })
  const syncCursor = Math.max(0, ...messages.map(({ event }) => event.sequence))
  const imported = messages.map(({ event }) => event)
  const refused = new Set<string>()
  for (let round = 0; round < LANDING_ROUNDS; round++) {
    const host = heldBefore && { heldBefore, messages: await readHostMessages(run) }
    const changed = await bindLocalSession(run, messages, syncCursor, imported, host)
    if (!changed.length) return refused.size
    for (const { message, latest } of changed) {
      if (await tellRoom(run, message, latest)) refused.delete(message.source.id)
      else refused.add(message.source.id)
    }
  }
  throw new SharedImportChangedError()
}

async function readHostMessages({ db, batch }: ImportRun): Promise<Map<string, StoredMessage>> {
  const row = await db.sessions.get(batch.localSessionId)
  if (!row) throw new Error(`Local session ${batch.localSessionId} disappeared during conversion`)
  const { messages } = await resolveAuthoritativeSessionMessages(row, { database: db })
  assertSameAccount(db)
  return new Map(messages.map((message) => [message.id, message]))
}

interface ChangedMessage {
  message: RoomMessage
  /** As it is now; absent when it was deleted or recalled. */
  latest: StoredMessage | undefined
}

/**
 * Compare every message with what the room was told, and bind the conversation
 * in the same transaction if nothing differs. Otherwise write nothing and
 * answer what the room still has to hear.
 *
 * A message added since, or a turn that will still add one, stops the share:
 * an open room takes no assistant's reply from a person, so it could not be
 * told. Nobody else is in the room yet, and the next try replaces it.
 */
async function bindLocalSession(
  { client, db, batch, room, importerUserId }: ImportRun,
  messages: readonly RoomMessage[],
  syncCursor: number,
  imported: readonly SessionEvent[],
  host: {
    heldBefore: ReadonlyMap<string, string>
    messages: ReadonlyMap<string, StoredMessage>
  } | null
): Promise<ChangedMessage[]> {
  assertSameAccount(db)
  const localSessionId = batch.localSessionId
  return db.transaction("rw", db.sessions, db.messages, db.collabChatEvents, async () => {
    const current = await db.sessions.get(localSessionId)
    if (!current) throw new Error(`Local session ${localSessionId} disappeared during conversion`)
    assertSessionWritable(current, "metadata")
    if (current.collaboration) throw new Error("Session became shared during conversion")

    assertNoTurnRunning(localSessionId)

    const rows = new Map(
      (await db.messages.where("sessionId").equals(localSessionId).toArray()).map((row) => [
        row.id,
        row,
      ])
    )
    const told = new Set(messages.map(({ source }) => source.id))
    for (const row of (host?.messages ?? rows).values())
      if (!told.has(row.id) && !isRecalledMessage(row)) throw new SharedImportChangedError()

    const latestOf = (id: string): StoredMessage | undefined => {
      const row = rows.get(id)
      if (!host) return row
      const before = host.heldBefore.get(id)
      const changedHere = before !== undefined && (!row || contentOf(row) !== before)
      return changedHere ? row : host.messages.get(id)
    }
    const compared = messages.map((message) => {
      const row = latestOf(message.source.id)
      const latest = row && !isRecalledMessage(row) ? row : undefined
      return { message, latest, row: rows.get(message.source.id) }
    })
    const changed = compared.filter(
      ({ message, latest }) => message.content !== (latest ? contentOf(latest) : null)
    )
    if (changed.length) return changed

    for (const { message, latest, row } of compared) {
      if (!latest) continue
      const collaboration = {
        remoteMessageId: message.source.id,
        author: authorFor(message.source, importerUserId),
        sourceEventId: message.event.id,
        eventSequence: message.event.sequence,
        version: message.version,
      }
      // This device keeps its own media references, which stay readable here;
      // other members resolve the room's when they project its events.
      if (row) await db.messages.update(row.id, { parts: latest.parts, collaboration })
      else await db.messages.put({ ...latest, sessionId: localSessionId, collaboration })
    }
    await db.sessions.update(localSessionId, {
      collaboration: {
        ...(client.baseUrl ? { endpoint: client.baseUrl } : {}),
        orgId: room.orgId,
        workspaceId: room.workspaceId,
        sessionId: room.id,
        policyRevision: room.policyRevision,
        syncCursor,
      },
      sharingAttempt: undefined,
      // The chat becomes a room several people read: memory turns off unless
      // its room settings already said otherwise (ADR-0177, ADR-0252 §6).
      ...(typeof current.roomSettings?.memory === "boolean"
        ? {}
        : initialRoomMemoryFields("shared")),
      updatedAt: Date.now(),
    })
    const cacheKey = sharedChatCacheKey(batch.orgId, room.id, client.baseUrl)
    await appendCollabChatEvents(
      imported.map((event) => ({
        ...event,
        id: `${cacheKey}:event:${event.id}`,
        sessionId: cacheKey,
        orgId: batch.orgId,
        fetchedAt: Date.now(),
      }))
    )
    return []
  })
}

/** Correct or redact one message in the open room. False when it refused the edit. */
async function tellRoom(
  run: ImportRun,
  message: RoomMessage,
  latest: StoredMessage | undefined
): Promise<boolean> {
  const { client, db, batch, attempt, room } = run
  const targetMessageId = message.source.id
  const append = async (
    kind: "message.corrected" | "message.redacted",
    payload: Record<string, unknown>
  ) => {
    message.event = await client.appendSessionEvent(batch.orgId, room.id, {
      kind,
      operationId: `${attempt.operation}:change:${targetMessageId}:${message.version + 1}`,
      payload: { targetMessageId, ...payload },
    })
    assertSameAccount(db)
    message.version += 1
  }
  if (!latest) {
    await append("message.redacted", {})
    message.content = null
    return true
  }
  const withheld = await withholdForSharedImport(batch.session, [latest])
  const [shared] = withheld.messages
  const uploaded = hasFilePart(shared)
    ? await uploadMessageAttachments(client, batch.orgId, room.id, shared)
    : { parts: shared.parts, attachmentIds: [] }
  const metadata = sharedImportMetadata(shared)
  message.content = contentOf(latest)
  try {
    await append("message.corrected", {
      parts: roomProjector(run)(shared, uploaded.parts, withheld.withheldMessageIds.length > 0),
      ...(metadata ? { metadata } : {}),
    })
  } catch (error) {
    // Only a message's author may correct it, and nobody a redacted one.
    if (error instanceof CollabError && (error.status === 403 || error.status === 409)) return false
    throw error
  }
  await bindAttachments({ ...run, room }, uploaded.attachmentIds, message.event)
  return true
}
