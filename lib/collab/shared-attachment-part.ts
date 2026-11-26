/**
 * Shared-chat attachments in message parts (ADR-0262 §4, audit F06).
 *
 * A published message names each attachment by a `cognia://shared-attachment/`
 * URL; readers swap it for the bytes after a ticketed download. When the
 * server answers that an attachment is gone (its bytes never arrived, or it
 * was deleted), the reader keeps this placeholder instead: members see an
 * inert "attachment unavailable" row, the model gets a one-line note, and
 * the conversation keeps syncing past the message. The placeholder keeps the
 * attachment id, so a later projection can still try it again.
 */

export const SHARED_ATTACHMENT_URL_PREFIX = "cognia://shared-attachment/"

export const SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE = "data-shared-attachment-unavailable"

export interface SharedAttachmentUnavailablePart {
  type: typeof SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE
  data: { attachmentId: string; filename?: string; mediaType?: string }
}

/** The attachment id a file part names, or null for any other part. */
export function sharedAttachmentId(part: unknown): string | null {
  if (!part || typeof part !== "object") return null
  const candidate = part as { type?: unknown; url?: unknown }
  if (candidate.type !== "file" || typeof candidate.url !== "string") return null
  if (!candidate.url.startsWith(SHARED_ATTACHMENT_URL_PREFIX)) return null
  const id = candidate.url.slice(SHARED_ATTACHMENT_URL_PREFIX.length)
  return id.length > 0 ? id : null
}

/** The placeholder for a file part whose attachment the server says is gone. */
export function sharedAttachmentUnavailablePart(
  attachmentId: string,
  part: { filename?: unknown; mediaType?: unknown }
): SharedAttachmentUnavailablePart {
  return {
    type: SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE,
    data: {
      attachmentId,
      ...(typeof part.filename === "string" && part.filename ? { filename: part.filename } : {}),
      ...(typeof part.mediaType === "string" && part.mediaType
        ? { mediaType: part.mediaType }
        : {}),
    },
  }
}

export function isSharedAttachmentUnavailablePart(
  part: unknown
): part is SharedAttachmentUnavailablePart {
  if (!part || typeof part !== "object") return false
  const candidate = part as { type?: unknown; data?: { attachmentId?: unknown } }
  return (
    candidate.type === SHARED_ATTACHMENT_UNAVAILABLE_PART_TYPE &&
    typeof candidate.data?.attachmentId === "string" &&
    candidate.data.attachmentId.length > 0
  )
}
