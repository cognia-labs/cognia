/**
 * Attachment packaging, integrity verification, and transfer helpers for thread handoffs.
 *
 * Builds content-addressed manifests from canonical media bytes, verifies received
 * copies locally, and stages uploads onto remote targets.
 */

import type { CanonicalTurn } from "@cognia/agent-config-types/canonical-session"
import type {
  ThreadHandoffAttachment,
  ThreadHandoffTicket,
} from "@cognia/agent-config-types/thread-handoff"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"
import { sha256Bytes } from "@/lib/utils/hash"
import { getMessageMedia, parseMediaRef, putMessageMedia } from "@/lib/db/message-media"
import {
  findCanonicalVersion,
  placeCanonicalVersion,
  resolveCanonicalRefs,
  type CanonicalExpectation,
} from "@/lib/db/message-media-versions"
import { resolveAttachmentRef } from "@/lib/db/session-attachment-uploads"
import { getDb } from "@/lib/db/schema"
import { uploadSessionAttachment } from "@/lib/companion/attachment-upload-client"
import type { Transport } from "@/lib/tauri/transport-types"

async function readAttachment(
  ref: string,
  sessionId: string
): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  const hash = parseMediaRef(ref)
  if (hash) {
    const row = await getMessageMedia(hash)
    if (!row || row.canonicalAvailable === false) return null
    return {
      bytes: new Uint8Array(await readBlobAsArrayBuffer(row.blob)),
      mediaType: row.mediaType,
    }
  }
  const upload = await resolveAttachmentRef(ref, { sessionId })
  return upload?.bytes ? { bytes: upload.bytes, mediaType: upload.mediaType } : null
}

/** Derive the manifest from actual canonical bytes, never from unverified metadata. */
export async function buildThreadHandoffAttachments(
  turns: readonly CanonicalTurn[],
  sessionId: string
): Promise<ThreadHandoffAttachment[]> {
  const manifest = new Map<string, ThreadHandoffAttachment>()
  for (const turn of turns) {
    for (const part of [
      ...(turn.parts ?? []),
      ...(turn.toolCalls ?? []).flatMap((call) => call.attachments ?? []),
    ]) {
      if (part.type !== "file") continue
      let attachment = manifest.get(part.uri)
      if (!attachment) {
        const data = await readAttachment(part.uri, sessionId)
        if (!data) throw new Error("thread_handoff_attachment_unresolvable")
        const digest = await sha256Bytes(data.bytes)
        let canonicalRef = part.uri
        if (!parseMediaRef(canonicalRef)) {
          const now = Date.now()
          canonicalRef = await putMessageMedia({
            hash: digest,
            blob: new Blob([data.bytes as BlobPart], { type: data.mediaType }),
            mediaType: data.mediaType,
            byteSize: data.bytes.byteLength,
            width: 0,
            height: 0,
            canonicalAvailable: true,
            createdAt: now,
            lastUsedAt: now,
          })
        }
        attachment = {
          attachmentId: canonicalRef,
          ref: canonicalRef,
          filename: part.name,
          mediaType: data.mediaType,
          byteLength: data.bytes.byteLength,
          digest,
          carriage: "by-ref",
        }
        manifest.set(part.uri, attachment)
      }
      part.uri = attachment.attachmentId
      const hash = parseMediaRef(part.uri)
      if (hash) {
        // The paired-device binary route authorizes reads through this source
        // session index, including temporary uploads promoted during export.
        await getDb().messageMediaRefs.put({ messageId: turn.turnId, sessionId, hash })
      }
      part.digest = attachment.digest
      part.size = attachment.byteLength
      part.mediaType = attachment.mediaType
    }
  }
  return [...manifest.values()]
}

function handoffAttachmentScope(
  ticket: ThreadHandoffTicket,
  attachment: ThreadHandoffAttachment
): string {
  return `thread-handoff:${ticket.ticketId}:${attachment.digest}`
}

function expectationOf(attachment: ThreadHandoffAttachment): CanonicalExpectation {
  return {
    mediaType: attachment.mediaType,
    byteLength: attachment.byteLength,
    digest: attachment.digest,
  }
}

/**
 * The local media hash that stands for `attachment`, placing a verified copy
 * of its staged bytes when nothing local matches yet; null when no candidate
 * verifies. Every candidate is tried in turn (the source's key, the version
 * key, the staged upload in the target's scope, then in the ticket's staging
 * scope): one that exists but does not match never hides the next.
 */
async function resolveThreadHandoffAttachment(
  ticket: ThreadHandoffTicket,
  attachment: ThreadHandoffAttachment
): Promise<string | null> {
  const expected = expectationOf(attachment)
  const sourceHash = parseMediaRef(attachment.attachmentId)
  const local = await findCanonicalVersion(sourceHash, expected)
  if (local) return local
  if (!attachment.ref || attachment.ref === attachment.attachmentId) return null
  const scopes = parseMediaRef(attachment.ref)
    ? [ticket.source.sessionId]
    : [
        ticket.target.sessionId ?? ticket.source.sessionId,
        handoffAttachmentScope(ticket, attachment),
      ]
  for (const scope of scopes) {
    const data = await readAttachment(attachment.ref, scope)
    if (!data) continue
    const placed = await placeCanonicalVersion(sourceHash, data.bytes, data.mediaType, expected)
    if (placed) return placed
  }
  return null
}

/** Return attachment refs from `ticket` that have a verified local canonical copy. */
export async function verifiedThreadHandoffAttachmentRefs(
  ticket: ThreadHandoffTicket
): Promise<string[]> {
  const verified: string[] = []
  for (const attachment of ticket.attachments) {
    if (!attachment.ref) continue
    if (await resolveThreadHandoffAttachment(ticket, attachment)) verified.push(attachment.ref)
  }
  return verified
}

/**
 * The local ref each attachment's imported file parts must point at, keyed by
 * `attachmentId`. Throws when an attachment has no verified local copy: the
 * import would otherwise reference bytes the handoff never checked.
 */
export async function localThreadHandoffAttachmentRefs(
  ticket: ThreadHandoffTicket
): Promise<Map<string, string>> {
  const refs = await resolveCanonicalRefs(ticket.attachments)
  if (!refs) throw new Error("thread_handoff_attachment_unresolvable")
  return refs
}

/** The existing authenticated, session-scoped binary transport carries canonical media. */
export async function receiveThreadHandoffAttachments(
  ticket: ThreadHandoffTicket,
  transport: Transport
): Promise<void> {
  for (const attachment of ticket.attachments) {
    if (await resolveThreadHandoffAttachment(ticket, attachment)) continue
    const hash = parseMediaRef(attachment.ref)
    if (!hash || !transport.readBinary) throw new Error("thread_handoff_attachment_unresolvable")
    const data = await transport.readBinary({
      kind: "session-media",
      sessionId: ticket.source.sessionId,
      hash,
      variant: "canonical",
    })
    const placed = await placeCanonicalVersion(
      parseMediaRef(attachment.attachmentId),
      data.bytes,
      data.mediaType,
      expectationOf(attachment)
    )
    if (!placed) throw new Error("thread_handoff_attachment_integrity_failed")
  }
}

/** Stage through the target's resumable upload protocol; source URIs and sequence digest stay stable. */
export async function stageRemoteThreadHandoffAttachments(
  ticket: ThreadHandoffTicket,
  transport: Transport
): Promise<ThreadHandoffAttachment[]> {
  const staged: ThreadHandoffAttachment[] = []
  for (const attachment of ticket.attachments) {
    const data = await readAttachment(attachment.attachmentId, ticket.source.sessionId)
    if (
      !data ||
      data.bytes.byteLength !== attachment.byteLength ||
      (await sha256Bytes(data.bytes)) !== attachment.digest
    ) {
      throw new Error("thread_handoff_attachment_integrity_failed")
    }
    // Each historical artifact has a stable staging scope. A conversation can
    // contain more than the composer's six concurrently staged attachments.
    const uploaded = await uploadSessionAttachment(
      handoffAttachmentScope(ticket, attachment),
      { name: attachment.filename, mediaType: data.mediaType, bytes: data.bytes },
      {
        hash: attachment.digest,
        call: (name, args) => transport.call(name, args),
      }
    )
    if (
      uploaded.hash !== attachment.digest ||
      uploaded.size !== attachment.byteLength ||
      uploaded.mediaType !== attachment.mediaType
    ) {
      throw new Error("thread_handoff_attachment_integrity_failed")
    }
    staged.push({ ...attachment, ref: uploaded.ref })
  }
  return staged
}
