import * as personalSinkHost from "@/lib/execution/personal-sink"
import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import type {
  AuthorRef,
  ChatSession,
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
import { pickReferenceMetadata } from "@/lib/chat/mentions/read"
import { pickChatContinuationMetadata } from "@/lib/chat/continuation"
import { initialRoomMemoryFields } from "@/lib/chat/room/settings"
import { CollabError, type CollabClient } from "./client"
import { sharedAttachmentId, sharedAttachmentUnavailablePart } from "./shared-attachment-part"
import { assertSharedChatClientEnabled } from "./shared-chat-feature"
import { personalMarkContextForSession } from "@/lib/execution/personal-marks"
import { readHostPersonContext, recordPersonalSinkReceipt } from "@/lib/execution/personal-sink"
import { effectivePersonalMarks } from "@cognia/plugin-contract/types/execution/personal-visibility"
import { resolveAuthoritativeSessionMessages } from "@/lib/export/resolve-session-messages"
import { createSharedAssistantProjector } from "./shared-assistant-projection"
import { projectSharedPersonalMessages } from "./shared-personal-projection"

type SharedChatConversionClient = { readonly baseUrl?: string } & Pick<
  CollabClient,
  "identity" | "createSharedSession" | "appendSessionEvent" | "updateSharedSession"
> &
  Partial<
    Pick<
      CollabClient,
      | "initializeSessionAttachment"
      | "uploadSessionAttachment"
      | "commitSessionAttachment"
      | "listSessionEvents"
    >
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

export interface SharedChatConversionInput {
  localSessionId: string
  orgId: string
  workspaceId: string
  /** Uploads local file parts and returns parts containing server-safe references. */
  prepareAttachmentParts?: (
    message: StoredMessage,
    sharedSession: SharedSession
  ) => Promise<StoredMessage["parts"]>
  readAttachment?: (part: StoredMessage["parts"][number]) => Promise<Uint8Array>
}

export interface SharedChatConversionResult {
  session: SharedSession
  importedMessageCount: number
  importedAttachmentCount: number
}

/**
 * A character-team room cannot be converted, yet.
 *
 * Conversion leaves `kind: "team"` and `teamId` on the local row and adds
 * `collaboration` beside them, which makes the session two things at once:
 * `desktop-chat-workspace` still routes its sends to `useTeamChat`, which
 * writes messages straight to Dexie, while `shared-chat-sync` pulls the
 * server's events into the same list. Nothing reconciles the two, so the local
 * members keep answering and no one else in the shared session ever sees it.
 *
 * Failing here is the honest outcome until a shared session can carry a team
 * (which needs `shared-run-coordinator` to accept that one turn produces N
 * agent messages rather than one). Silently half-working is worse than a
 * refusal that says what is missing.
 */
export class SharedChatTeamSessionUnsupportedError extends Error {
  constructor() {
    super("A team conversation cannot be shared yet")
    this.name = "SharedChatTeamSessionUnsupportedError"
  }
}

export class SharedChatAttachmentImportRequiredError extends Error {
  constructor(readonly attachmentCount: number) {
    super("Shared chat conversion requires an attachment importer")
    this.name = "SharedChatAttachmentImportRequiredError"
  }
}

function hasFilePart(message: StoredMessage): boolean {
  return message.parts.some((part) => part.type === "file")
}

function attachmentCount(messages: readonly StoredMessage[]): number {
  return messages.reduce(
    (count, message) => count + message.parts.filter((part) => part.type === "file").length,
    0
  )
}

function authorFor(message: StoredMessage, importerUserId: string): AuthorRef {
  if (message.collaboration?.author) return message.collaboration.author
  if (message.role === "assistant") {
    return { kind: "agent", id: message.senderId ?? "assistant", source: "local-import" }
  }
  if (message.role === "system") return { kind: "system", id: "system", source: "local-import" }
  return { kind: "human", id: message.senderId ?? importerUserId, source: "local-import" }
}

function operationPrefix(localSessionId: string): string {
  return `chat-import:${localSessionId}`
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
async function defaultReadAttachment(part: StoredMessage["parts"][number]): Promise<Uint8Array> {
  if (part.type !== "file") throw new Error("Only file parts can be uploaded")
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
  client: SharedChatConversionClient,
  input: SharedChatConversionInput,
  remote: SharedSession,
  message: StoredMessage
): Promise<{ parts: StoredMessage["parts"]; attachmentIds: string[] }> {
  const sourceDb = getDb()
  const assertCurrentAccount = () => {
    if (getDb() !== sourceDb)
      throw new DOMException("Shared attachment upload cancelled", "AbortError")
  }
  if (input.prepareAttachmentParts) {
    const parts = await input.prepareAttachmentParts(message, remote)
    assertCurrentAccount()
    return {
      parts: projectRemoteDocumentData(parts, true),
      attachmentIds: [],
    }
  }
  if (
    !client.initializeSessionAttachment ||
    !client.uploadSessionAttachment ||
    !client.commitSessionAttachment
  ) {
    throw new SharedChatAttachmentImportRequiredError(attachmentCount([message]))
  }
  const readAttachment = input.readAttachment ?? defaultReadAttachment
  const attachmentIds: string[] = []
  const parts: StoredMessage["parts"] = []
  for (const part of message.parts) {
    assertCurrentAccount()
    if (
      part.type !== "file" ||
      typeof (part as { text?: unknown }).text === "string" ||
      part.url?.startsWith("cognia://shared-attachment/")
    ) {
      parts.push(part)
      continue
    }
    const bytes = await readAttachment(part)
    assertCurrentAccount()
    const initialized = await client.initializeSessionAttachment(input.orgId, remote.id, {
      fileName: part.filename ?? "attachment",
      mediaType: part.mediaType,
      byteLength: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    })
    assertCurrentAccount()
    await client.uploadSessionAttachment(
      input.orgId,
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

async function readSource(localSessionId: string): Promise<{
  session: ChatSession
  messages: StoredMessage[]
}> {
  const db = getDb()
  const session = await db.sessions.get(localSessionId)
  if (!session) throw new Error(`Local session ${localSessionId} does not exist`)
  assertSessionWritable(session, "metadata")
  if (session.collaboration) throw new Error("Session is already shared")
  // On paired companion devices local Dexie only holds a bounded recent window;
  // pull complete authoritative history from the Host and fail explicitly if
  // unreachable rather than silently importing 0 or partial messages (#10).
  const resolved = await resolveAuthoritativeSessionMessages(session, { database: db })
  return { session: resolved.session, messages: resolved.messages }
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

export async function convertLocalSessionToShared(
  client: SharedChatConversionClient,
  input: SharedChatConversionInput
): Promise<SharedChatConversionResult> {
  assertSharedChatClientEnabled()
  const db = getDb()
  const { session: local, messages: sourceMessages } = await readSource(input.localSessionId)
  if (local.kind === "team") throw new SharedChatTeamSessionUnsupportedError()
  // Importing creates a session that can gain new readers. Withhold personal
  // source rows before even preparing attachment bytes or the initial title.
  const [host, markContext] = await Promise.all([
    readHostPersonContext(),
    personalMarkContextForSession(db, local),
  ])
  const initial = projectSharedPersonalMessages(sourceMessages, [], host, {
    session: local,
    ...markContext,
  })
  const files = attachmentCount(initial.messages)
  if (
    files > 0 &&
    !input.prepareAttachmentParts &&
    (!client.initializeSessionAttachment ||
      !client.uploadSessionAttachment ||
      !client.commitSessionAttachment)
  ) {
    throw new SharedChatAttachmentImportRequiredError(files)
  }

  const identity = await client.identity(input.orgId)
  if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
  const prefix = operationPrefix(local.id)
  const remoteDraft = await client.createSharedSession(input.orgId, input.workspaceId, {
    title: await (
      await import("./shared-personal-projection")
    ).projectSharedDerivedText(local.title, local.id, undefined, {
      kind: "shared-title",
      orgId: input.orgId,
      workspaceId: input.workspaceId,
    }),
    importing: true,
    operationId: `${prefix}:create`,
  })
  // Persistent events can be read by members who join after this import.
  // Even a sole current owner does not prove that eventual group audience.
  const projection = initial
  const messages = projection.messages
  for (const message of sourceMessages) {
    if (!projection.withheldMessageIds.includes(message.id)) continue
    await recordPersonalSinkReceipt(
      personalSinkHost.sessionPersonalSinkContext(local.id),
      effectivePersonalMarks(message, local, markContext).map((mark) => mark.person),
      "withhold",
      JSON.stringify(message.parts),
      { kind: "shared-session", orgId: input.orgId, sessionId: remoteDraft.id }
    )
  }

  // A prior attempt may have published messages or even activated the session
  // before losing its response. Reuse authoritative attachment references before
  // uploading, so retrying never creates different payloads for the same import.
  const existingImports = new Map<string, SessionEvent>()
  if (client.listSessionEvents) {
    let cursor = 0
    while (true) {
      const events = await client.listSessionEvents(input.orgId, remoteDraft.id, cursor)
      if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
      if (!events.length) break
      for (const event of events) {
        if (event.sessionId !== remoteDraft.id || event.sequence !== cursor + 1)
          throw new Error("Shared import history is incomplete")
        cursor = event.sequence
        if (
          event.kind === "message.created" &&
          event.actor.id === identity.userId &&
          event.operationId.startsWith(`${prefix}:message:`) &&
          event.payload.imported === true
        )
          existingImports.set(event.operationId, event)
      }
    }
  } else if (remoteDraft.status !== "importing") {
    throw new Error("Shared import recovery requires event history")
  }

  const roomToolDetail: SharedToolDetail =
    (remoteDraft as SharedSession & { toolDetail?: SharedToolDetail }).toolDetail ?? "summary"
  const assistantProjector = createSharedAssistantProjector({
    tier: roomToolDetail,
    workspaceRoot: local.workingDir,
  })

  const imported: Array<{
    source: StoredMessage
    event: SessionEvent
    parts: StoredMessage["parts"]
  }> = []
  for (const message of messages) {
    if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
    const wasWithheldPersonal = projection.withheldMessageIds.includes(message.id)
    const existing = existingImports.get(`${prefix}:message:${message.id}`)
    if (existing) {
      if (
        existing.payload.messageId !== message.id ||
        existing.payload.role !== message.role ||
        !Array.isArray(existing.payload.parts)
      )
        throw new Error("Shared import history does not match the local message")
      const parts = existing.payload.parts as StoredMessage["parts"]
      if (wasWithheldPersonal && JSON.stringify(parts) !== JSON.stringify(message.parts)) {
        // A correction cannot erase the original bytes in append-only history.
        // Never activate or adopt an old draft that already contains them.
        throw new Error("Shared import contains previously published personal content")
      }
      if (remoteDraft.status === "importing" && !input.prepareAttachmentParts) {
        // Projection may filter or reorder parts, so match newly-uploaded
        // shared attachment ids against ids already present on the source
        // message rather than zipping by array index (#12).
        const preExistingIds = new Set(
          message.parts
            .map((sourcePart) => sharedAttachmentId(sourcePart))
            .filter((id): id is string => id !== null)
        )
        const hasUploadableFileSource = message.parts.some(
          (sourcePart) =>
            sourcePart.type === "file" &&
            !sourcePart.url?.startsWith("cognia://shared-attachment/") &&
            typeof (sourcePart as { text?: unknown }).text !== "string"
        )
        if (hasUploadableFileSource) {
          for (const part of parts) {
            const attachmentId = sharedAttachmentId(part)
            if (attachmentId && !preExistingIds.has(attachmentId)) {
              await client.commitSessionAttachment!(
                input.orgId,
                remoteDraft.id,
                attachmentId,
                existing.id
              )
              if (getDb() !== db)
                throw new DOMException("Shared conversion cancelled", "AbortError")
            }
          }
        }
      }
      imported.push({
        source: sourceMessages.find((source) => source.id === message.id)!,
        event: existing,
        parts,
      })
      continue
    }
    const uploaded = hasFilePart(message)
      ? await uploadMessageAttachments(client, input, remoteDraft, message)
      : { parts: message.parts, attachmentIds: [] }
    const parts = projectImportedMessageParts(
      message,
      uploaded.parts,
      assistantProjector,
      roomToolDetail,
      wasWithheldPersonal
    )
    if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
    const author = authorFor(message, identity.userId)
    // Whitelist the reference subset of the row's metadata: imported messages
    // keep the citations their send recorded, so a converted transcript's
    // backlinks survive the move to shared storage.
    const references = pickReferenceMetadata(message.metadata)
    const continuation = pickChatContinuationMetadata(message.metadata)
    const referenceMetadata =
      references || continuation ? { ...references, ...continuation } : undefined
    const event = await client.appendSessionEvent(input.orgId, remoteDraft.id, {
      kind: "message.created",
      operationId: `${prefix}:message:${message.id}`,
      actorLabel: author.displayName,
      payload: {
        messageId: message.id,
        role: message.role,
        parts,
        createdAt: message.createdAt,
        author,
        imported: true,
        ...(referenceMetadata ? { metadata: referenceMetadata } : {}),
      },
    })
    if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
    await Promise.all(
      uploaded.attachmentIds.map((attachmentId) =>
        client.commitSessionAttachment!(input.orgId, remoteDraft.id, attachmentId, event.id)
      )
    )
    imported.push({
      source: sourceMessages.find((source) => source.id === message.id)!,
      event,
      parts,
    })
  }

  if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
  const active =
    remoteDraft.status === "active"
      ? remoteDraft
      : await client.updateSharedSession(input.orgId, remoteDraft.id, {
          status: "active",
          operationId: `${prefix}:activate`,
          baseRevision: remoteDraft.revision,
        })
  const cursor = imported.at(-1)?.event.sequence ?? 0

  if (getDb() !== db) throw new DOMException("Shared conversion cancelled", "AbortError")
  await db.transaction("rw", db.sessions, db.messages, db.collabChatEvents, async () => {
    const current = await db.sessions.get(local.id)
    if (!current) throw new Error(`Local session ${local.id} disappeared during conversion`)
    assertSessionWritable(current, "metadata")
    if (current.collaboration) throw new Error("Session became shared during conversion")

    for (const row of imported) {
      const collaboration = {
        remoteMessageId: row.source.id,
        author: authorFor(row.source, identity.userId),
        sourceEventId: row.event.id,
        eventSequence: row.event.sequence,
        version: 1,
      }
      const updated = await db.messages.update(row.source.id, {
        // Keep the importing device's verified local media references renderable.
        // Other participants resolve the server references when projecting events.
        parts: row.source.parts,
        collaboration,
      })
      if (updated === 0) {
        await db.messages.put({
          ...row.source,
          sessionId: local.id,
          collaboration,
        })
      }
    }
    await db.sessions.update(local.id, {
      collaboration: {
        ...(client.baseUrl ? { endpoint: client.baseUrl } : {}),
        orgId: active.orgId,
        workspaceId: active.workspaceId,
        sessionId: active.id,
        policyRevision: active.policyRevision,
        syncCursor: cursor,
      },
      // The chat becomes a room several people read: memory turns off unless
      // its room settings already said otherwise (ADR-0177, ADR-0252 §6).
      ...(typeof current.roomSettings?.memory === "boolean"
        ? {}
        : initialRoomMemoryFields("shared")),
      updatedAt: Date.now(),
    })
    const cacheKey = sharedChatCacheKey(input.orgId, active.id, client.baseUrl)
    await appendCollabChatEvents(
      imported.map(({ event }) => ({
        ...event,
        id: `${cacheKey}:event:${event.id}`,
        sessionId: cacheKey,
        orgId: input.orgId,
        fetchedAt: Date.now(),
      }))
    )
  })

  return {
    session: active,
    importedMessageCount: imported.length,
    importedAttachmentCount: files,
  }
}
