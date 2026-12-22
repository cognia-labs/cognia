/**
 * One whole file → what a send needs of it, for a surface that hands files
 * over without the composer's staging store (the pet card, whose files arrive
 * in the main window over a bridge).
 *
 * The same steps the chat composer runs on a staged file, with the same
 * ceilings and refusals: the intake gate, then sampling for a video or an
 * animated GIF, or extraction for everything else, in the composer's own
 * processing queue. The result goes into `buildSendContent` through
 * `DispatchOptions.precomputed`, so nothing is parsed again at send time.
 *
 * A recording is refused as `audio-unprocessed`, as it is in the composer
 * until the person picks a (metered) transcription model for it there.
 */

import { hashSessionAssetSource } from "@/lib/db/session-assets"
import { bytesToDataUrl } from "@/lib/utils/image-bytes"
import { loggers } from "@cognia/logging"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"

import type { ExtractedAttachment, RejectReason, SubmittedFile } from "./dispatch"
import {
  audioMediaTypeOf,
  COMPOSER_MAX_ATTACHMENT_BYTES,
  COMPOSER_VIDEO_SOURCE_MAX_BYTES,
  getOriginalComposerAttachment,
  prepareComposerAttachments,
} from "./prepare"
import { runAttachmentProcessing } from "./processing-queue"
import { isMotionDescriptor } from "./video/classify"
import { VideoPreprocessError } from "./video/frame-source"
import { DEFAULT_VIDEO_SETTINGS } from "./video/settings"

/** Why a file cannot go out: a composer rejection, or over the size ceiling. */
export type OutboundAttachmentRefusal = RejectReason | "file-too-large"

export interface PreparedOutboundAttachment {
  submitted: SubmittedFile & { id: string }
  extracted: ExtractedAttachment
}

export type OutboundAttachmentResult =
  { ok: true; value: PreparedOutboundAttachment } | { ok: false; reason: OutboundAttachmentRefusal }

/** Map a failed motion run to the machine-readable rejection a chip shows. */
export function videoRejectReason(error: VideoPreprocessError): RejectReason {
  if (error.reason === "too-large") return "video-too-large"
  if (error.reason === "undecodable") return "video-undecodable"
  return "parse-failed"
}

const refuse = (reason: OutboundAttachmentRefusal): OutboundAttachmentResult => ({
  ok: false,
  reason,
})

export async function prepareOutboundAttachment(input: {
  /** Names the attachment everywhere downstream: the asset id and the manifest. */
  id: string
  file: File
  signal: AbortSignal
  /** 0..1, while a video is sampled. */
  onProgress?: (fraction: number) => void
}): Promise<OutboundAttachmentResult> {
  const { id, signal, onProgress } = input
  const declared = { name: input.file.name, mediaType: input.file.type }
  if (audioMediaTypeOf(declared)) return refuse("audio-unprocessed")

  const gate = await prepareComposerAttachments([input.file], {
    maxFileSize: COMPOSER_MAX_ATTACHMENT_BYTES,
    motion: { maxSourceBytes: COMPOSER_VIDEO_SOURCE_MAX_BYTES },
  })
  signal.throwIfAborted()
  if (gate.motionTooLargeCount > 0) return refuse("video-too-large")
  if (gate.tooLargeCount > 0) return refuse("file-too-large")
  const file = gate.files[0]
  if (!file) return refuse("unsupported-type")
  const original = getOriginalComposerAttachment(file)
  const filename = file.name

  return runAttachmentProcessing(async () => {
    if (isMotionDescriptor({ name: filename, mediaType: file.type })) {
      const { preprocessMotionAttachment } = await import("./video/preprocess")
      try {
        const outcome = await preprocessMotionAttachment({
          blob: original,
          filename,
          mediaType: file.type,
          settings: DEFAULT_VIDEO_SETTINGS,
          signal,
          ...(onProgress ? { onProgress } : {}),
        })
        // A GIF with one frame is a picture: it takes the image path below.
        if (outcome.kind === "motion") {
          const [contentHash, { extractedFromVideoResult }] = await Promise.all([
            hashSessionAssetSource(original),
            import("./dispatch"),
          ])
          const extracted = extractedFromVideoResult(outcome.result, { filename, groupId: id })
          return {
            ok: true,
            value: {
              // Never read: the sampled frames stand in for the file.
              submitted: { id, url: "", mediaType: file.type, filename },
              extracted: {
                ...extracted,
                original,
                extractedContent: {
                  attachmentId: id,
                  contentHash,
                  status: "partial",
                  segments: [],
                  processor: { id: "cognia-video", version: "2" },
                  issues: ["video-visual-sampling", "audio-not-transcribed"],
                },
              },
            },
          }
        }
      } catch (error) {
        signal.throwIfAborted()
        loggers.chat.warn("video preprocessing failed", {
          err: error instanceof Error ? error.message : String(error),
        })
        return refuse(
          error instanceof VideoPreprocessError ? videoRejectReason(error) : "parse-failed"
        )
      }
    }

    const bytes = new Uint8Array(await readBlobAsArrayBuffer(file))
    signal.throwIfAborted()
    const submitted = {
      id,
      url: bytesToDataUrl(bytes, file.type || "application/octet-stream"),
      mediaType: file.type,
      filename,
    }
    const { extractAttachment } = await import("./dispatch")
    let extracted = await extractAttachment(submitted, { signal })
    if (!extracted.block) return refuse(extracted.rejectReason ?? "parse-failed")
    // The gate may have shrunk a large image for the model: what is kept with
    // the conversation is the file the person picked.
    if (original !== file && extracted.extractedContent) {
      extracted = {
        ...extracted,
        original,
        extractedContent: {
          ...extracted.extractedContent,
          contentHash: await hashSessionAssetSource(original),
        },
      }
    }
    return { ok: true, value: { submitted, extracted } }
  }, signal)
}
