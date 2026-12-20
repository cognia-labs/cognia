/**
 * Outbound deliverable segment builders and pre-wire asset resolution (Gap 5).
 *
 * Deliverables registered via `deliver_file` are frozen as immutable
 * `SessionAsset` rows and placed in `outboundQueue` as compact
 * `cognia-session-asset://<sessionId>/<assetId>?sha256=<hex>` references:
 *
 *   - `outboundQueue` rows never embed multi-megabyte `data:` URLs or volatile
 *     workspace paths that disappear when a workspace bundle turn settles.
 *   - Each deliverable enqueues as its own atomic job (via `enqueueGovernedMany`)
 *     with a distinct idempotency key so non-idempotent platforms (Telegram,
 *     Slack, etc.) never mix multiple HTTP POSTs inside one retryable job.
 *   - Right before `adapter.send()`, `resolveOutboundAssetSegments` hydrates
 *     the frozen bytes from `SessionAsset`, verifies exact SHA-256 integrity,
 *     and materializes a `data:<mime>;base64,...` source for Rust
 *     `connectorsMediaUpload` (without mutating the persisted queue row).
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"

import { getSessionAsset } from "@/lib/db/session-assets"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import {
  buildSessionAssetUri,
  isSessionAssetUri,
  parseSessionAssetUri,
  type FileHandoffItem,
} from "@/types/execution/file-handoff"

export const MAX_OUTBOUND_ASSET_BYTES = 50 * 1024 * 1024

export function deliverableToFileSegment(
  item: FileHandoffItem
): Extract<MessageSegment, { type: "file" }> {
  return {
    type: "file",
    url: buildSessionAssetUri(item.sessionId, item.assetId, item.sha256),
    name: item.filename,
    mimeType: item.mediaType,
    sizeBytes: item.byteSize,
  }
}

export function deliverableJobIdempotencyKey(
  baseIdempotencyKey: string,
  index: number,
  sha256Hex: string
): string {
  return `${baseIdempotencyKey}:file:${index}:${sha256Hex.slice(0, 12).toLowerCase()}`
}

export interface OutboundDeliverableGroup {
  segments: MessageSegment[]
  idempotencyKey: string
  /** True for file-delivery jobs so callers can distinguish them from text/card groups. */
  isDeliverable: boolean
}

function hasVisibleNonEmptyContent(segments: readonly MessageSegment[]): boolean {
  return segments.some((seg) => {
    if (seg.type === "text") return seg.text.trim().length > 0
    if (seg.type === "markdown") return seg.md.trim().length > 0
    return true
  })
}

/**
 * Partition an AI turn's text/A2UI segments and frozen deliverables into
 * atomic outbound jobs (one job per deliverable file, plus the text/A2UI
 * message when non-empty).
 */
export function buildOutboundDeliverableGroups(input: {
  baseIdempotencyKey: string
  replyGroups: readonly MessageSegment[][]
  deliverables: readonly FileHandoffItem[]
}): OutboundDeliverableGroup[] {
  const groups: OutboundDeliverableGroup[] = []
  const nonEmptyReplyGroups = input.replyGroups.filter(hasVisibleNonEmptyContent)
  const multi = nonEmptyReplyGroups.length + input.deliverables.length > 1

  nonEmptyReplyGroups.forEach((segments, index) => {
    groups.push({
      segments,
      idempotencyKey: multi
        ? `${input.baseIdempotencyKey}:part:${index}`
        : input.baseIdempotencyKey,
      isDeliverable: false,
    })
  })

  input.deliverables.forEach((item, index) => {
    groups.push({
      segments: [deliverableToFileSegment(item)],
      idempotencyKey: deliverableJobIdempotencyKey(input.baseIdempotencyKey, index, item.sha256),
      isDeliverable: true,
    })
  })

  return groups
}

export interface ResolveOutboundAssetsDeps {
  getAsset?: typeof getSessionAsset
  maxBytes?: number
}

export type ResolveOutboundAssetsResult =
  { ok: true; request: OutboundRequest } | { ok: false; message: string }

function hasAnySessionAssetUri(segments: readonly MessageSegment[]): boolean {
  return segments.some(
    (seg) =>
      (seg.type === "file" ||
        seg.type === "image" ||
        seg.type === "voice" ||
        seg.type === "video") &&
      isSessionAssetUri(seg.url)
  )
}

/**
 * Resolve any `cognia-session-asset://` segment URIs on `request` into verified
 * `data:<mime>;base64,...` inline URLs for wire dispatch. Returns `{ ok: false }`
 * for missing, corrupt, or oversized assets so the runner records a clean
 * pre-send `validation` failure instead of `delivery_unknown`.
 */
export async function resolveOutboundAssetSegments(
  request: OutboundRequest,
  deps: ResolveOutboundAssetsDeps = {}
): Promise<ResolveOutboundAssetsResult> {
  if (!hasAnySessionAssetUri(request.segments)) {
    return { ok: true, request }
  }
  const getAsset = deps.getAsset ?? getSessionAsset
  const maxBytes = deps.maxBytes ?? MAX_OUTBOUND_ASSET_BYTES
  const nextSegments: MessageSegment[] = []

  for (const seg of request.segments) {
    if (
      (seg.type !== "file" &&
        seg.type !== "image" &&
        seg.type !== "voice" &&
        seg.type !== "video") ||
      !isSessionAssetUri(seg.url)
    ) {
      nextSegments.push(seg)
      continue
    }
    const parsed = parseSessionAssetUri(seg.url)
    if (!parsed) {
      return { ok: false, message: `Invalid deliverable asset URI: ${seg.url}` }
    }
    const stored = await getAsset(parsed.sessionId, parsed.assetId)
    if (!stored) {
      return {
        ok: false,
        message: `Frozen deliverable asset "${parsed.assetId}" is unavailable`,
      }
    }
    const bytes = new Uint8Array(await stored.blob.arrayBuffer())
    if (bytes.byteLength === 0) {
      return { ok: false, message: `Frozen deliverable asset "${parsed.assetId}" is empty` }
    }
    if (bytes.byteLength > maxBytes) {
      return {
        ok: false,
        message: `Frozen deliverable "${stored.filename}" (${bytes.byteLength} B) exceeds ${maxBytes} B limit`,
      }
    }
    const actualSha256 = bytesToHex(sha256(bytes))
    if (actualSha256.toLowerCase() !== stored.contentHash.toLowerCase()) {
      return {
        ok: false,
        message: `Frozen deliverable "${stored.filename}" failed stored SHA-256 verification`,
      }
    }
    if (
      parsed.expectedSha256 &&
      actualSha256.toLowerCase() !== parsed.expectedSha256.toLowerCase()
    ) {
      return {
        ok: false,
        message: `Frozen deliverable "${stored.filename}" digest does not match queued SHA-256`,
      }
    }
    const mimeType =
      (seg.type === "file" ? seg.mimeType : seg.mimeType) ||
      stored.mediaType ||
      "application/octet-stream"
    const dataUrl = `data:${mimeType};base64,${encodeBase64(bytes)}`
    nextSegments.push({
      ...seg,
      url: dataUrl,
      ...(seg.type === "file" ? { sizeBytes: bytes.byteLength, mimeType } : { mimeType }),
    })
  }

  return {
    ok: true,
    request: {
      ...request,
      segments: nextSegments,
    },
  }
}
