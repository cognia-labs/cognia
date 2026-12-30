/**
 * Matrix inbound media resolver.
 *
 * Parser output keeps Matrix `mxc://` references in `rawUrl` and exposes an
 * authenticated download URL in `url`. This pass fetches the media through the
 * shared encrypted attachment cache and, for small images, attaches inline
 * base64 so the existing OCR / vision path can consume the image bytes.
 *
 * Inlining reads the bytes back through the `connectors_attachment_read`
 * Tauri command (decrypt-on-read, size-capped) — NOT through `node:fs`, which
 * `next.config.ts` stubs out of every production bundle.
 */

import { fetchAttachment } from "@/lib/connectors/attachment-fetcher"
import { captureDatabaseScope } from "@/lib/db/schema"
import { connectorsAttachmentRead } from "@/lib/connectors/tauri/commands"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"

const INLINE_IMAGE_LIMIT_BYTES = 6 * 1024 * 1024

export interface ResolveInboundMatrixMediaOptions {
  accessToken: string
}

export async function resolveInboundMatrixMedia(
  event: NormalizedInboundEvent,
  options: ResolveInboundMatrixMediaOptions
): Promise<void> {
  const scope = captureDatabaseScope()
  const headers = { Authorization: `Bearer ${options.accessToken}` }
  for (const seg of event.segments) {
    if (!scope.isActive()) return
    if (!isMatrixMediaSegment(seg)) continue
    try {
      const rawUrl = seg.rawUrl
      await fetchAttachment({
        adapterId: event.adapterId,
        remoteRef: rawUrl,
        sourceUrl: seg.url,
        mimeType: seg.mimeType,
        headers,
        file: seg.matrixEncryptedFile,
      })
      if (!scope.isActive()) return
      if (seg.type === "video" && seg.thumbnailUrl && seg.matrixEncryptedThumbnailFile?.url) {
        await fetchAttachment({
          adapterId: event.adapterId,
          remoteRef: seg.matrixEncryptedThumbnailFile.url,
          sourceUrl: seg.thumbnailUrl,
          headers,
          file: seg.matrixEncryptedThumbnailFile,
        })
      }
      if (seg.type === "image") {
        const base64 = await connectorsAttachmentRead(
          event.adapterId,
          rawUrl,
          INLINE_IMAGE_LIMIT_BYTES
        )
        if (scope.isActive() && base64) seg.dataBase64 = base64
      }
    } catch {
      // Best-effort: media fetch failure must not block message delivery.
    }
  }
}

function isMatrixMediaSegment(seg: MessageSegment): seg is Extract<
  MessageSegment,
  { type: "image" | "video" | "voice" | "file" }
> & {
  rawUrl: string
} {
  return (
    (seg.type === "image" || seg.type === "video" || seg.type === "voice" || seg.type === "file") &&
    typeof seg.rawUrl === "string" &&
    seg.rawUrl.startsWith("mxc://")
  )
}
