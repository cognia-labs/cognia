import type { UIMessage } from "ai"
import type { StoredMessage } from "@cognia/agent-config-types"
import { isMediaRef, parseMediaRef, getMessageMedia } from "@/lib/db/message-media"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"
import { bytesToBase64 } from "@/lib/utils/image-bytes"
import {
  MediaPersistenceLimitError,
  ingestBinaryMediaDataUrl,
  ingestImageDataUrl,
} from "./ingest-media"

interface FileLikePart {
  type?: unknown
  url?: unknown
  mediaType?: unknown
  width?: unknown
  height?: unknown
  byteSize?: unknown
}

/** Export actual cached bytes; a private media-store key is not portable. */
export async function materializeMessageMedia(message: UIMessage): Promise<UIMessage> {
  let changed = false
  const parts = await Promise.all(
    message.parts.map(async (part) => {
      const file = part as FileLikePart
      if ((file.type !== "file" && file.type !== "image") || typeof file.url !== "string")
        return part
      const hash = parseMediaRef(file.url)
      if (!hash) return part
      const media = await getMessageMedia(hash)
      if (!media || media.canonicalAvailable === false)
        throw new Error("handoff_attachment_unavailable")
      const bytes = new Uint8Array(await readBlobAsArrayBuffer(media.blob))
      changed = true
      return {
        ...part,
        url: `data:${media.mediaType};base64,${bytesToBase64(bytes)}`,
        mediaType: media.mediaType,
      } as typeof part
    })
  )
  return changed ? { ...message, parts } : message
}

function isImageDataUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("data:image/")
}

function isBinaryMediaDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value.startsWith("data:audio/") || value.startsWith("data:video/"))
  )
}

/**
 * Move inline media bytes (images, audio, video) out of a message before it
 * reaches IndexedDB or Thread Handoff canonicalization (F05).
 *
 * The adapter, composer and import paths all project visible media to AI SDK
 * `file` parts. Keeping the normalization at the persistence boundary makes
 * those producers safe even when they are called outside the main composer.
 * Text data URLs, remote/blob URLs and existing content-addressed references
 * retain their original object identity.
 */
export async function normalizeMessageMedia(message: UIMessage): Promise<UIMessage> {
  let changed = false
  const parts = await Promise.all(
    message.parts.map(async (part) => {
      const file = part as FileLikePart
      if (file.type !== "file") return part
      if (typeof file.url !== "string" || isMediaRef(file.url)) return part

      if (isImageDataUrl(file.url)) {
        const ingested = await ingestImageDataUrl(file.url, {
          keepOriginal: message.role === "user",
        })
        if (!ingested) return part
        changed = true
        return {
          ...part,
          url: ingested.ref,
          mediaType: ingested.mediaType,
          width: ingested.width,
          height: ingested.height,
          byteSize: ingested.byteSize,
        } as unknown as typeof part
      }

      if (isBinaryMediaDataUrl(file.url)) {
        try {
          const ingested = await ingestBinaryMediaDataUrl(file.url)
          if (!ingested) return part
          changed = true
          return {
            ...part,
            url: ingested.ref,
            mediaType: ingested.mediaType,
            byteSize: ingested.byteSize,
          } as unknown as typeof part
        } catch (error) {
          // Only handle explicit persistence-size refusals by omitting the
          // oversized data URL (never writing >25 MiB base64 into `db.messages`).
          // Scope changes (`media_ingest_scope_changed`) and storage errors must propagate.
          if (error instanceof MediaPersistenceLimitError) {
            changed = true
            const label =
              typeof (part as { filename?: unknown }).filename === "string" &&
              (part as { filename: string }).filename.trim()
                ? (part as { filename: string }).filename
                : typeof file.mediaType === "string"
                  ? file.mediaType
                  : "media"
            return {
              type: "text",
              text: `[Media attachment omitted: ${label} exceeds 25 MiB persistence limit]`,
              state: "done",
            } as unknown as typeof part
          }
          throw error
        }
      }

      return part
    })
  )

  return changed ? { ...message, parts } : message
}

/**
 * Stored-message counterpart used by import/sync producers that already own
 * database-shaped rows. Keeping this beside `normalizeMessageMedia` prevents
 * those paths from bypassing the content-addressed media boundary merely to
 * preserve StoredMessage-only columns such as `platformMessageId`.
 */
export async function normalizeStoredMessageMedia(message: StoredMessage): Promise<StoredMessage> {
  const normalized = await normalizeMessageMedia({
    id: message.id,
    role: message.role,
    parts: message.parts,
  } as UIMessage)
  return normalized.parts === message.parts ? message : { ...message, parts: normalized.parts }
}
