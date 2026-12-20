/**
 * Serializable tracking of inbound connector original file references inside
 * `NormalizedInboundEvent.channelData.inboundOriginals`.
 *
 * Stored on `channelData` (rather than a process-local WeakMap or a schema
 * change to frozen `MessageSegment`) so references survive Dexie persistence
 * in `connectorInboundJobs` and crash-recovery replays.
 */

import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import type { InboundOriginalRef } from "@/types/execution/file-handoff"

export const INBOUND_ORIGINALS_CHANNEL_KEY = "inboundOriginals"

export function inboundSegmentOriginalKey(seg: MessageSegment, index: number): string {
  if ((seg.type === "file" || seg.type === "image" || seg.type === "voice") && seg.url) {
    return `${seg.type}:${index}:${seg.url}`
  }
  return `${seg.type}:${index}`
}

function isInboundOriginalRef(value: unknown): value is InboundOriginalRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.segmentKey === "string" &&
    row.segmentKey.length > 0 &&
    typeof row.adapterId === "string" &&
    row.adapterId.length > 0 &&
    typeof row.remoteRef === "string" &&
    row.remoteRef.length > 0 &&
    typeof row.cacheKey === "string" &&
    row.cacheKey.length > 0 &&
    typeof row.name === "string" &&
    row.name.length > 0 &&
    typeof row.mimeType === "string" &&
    row.mimeType.length > 0 &&
    typeof row.sizeBytes === "number" &&
    Number.isFinite(row.sizeBytes) &&
    row.sizeBytes >= 0
  )
}

export function listInboundOriginalRefs(
  event: Pick<NormalizedInboundEvent, "channelData">
): InboundOriginalRef[] {
  const raw = event.channelData?.[INBOUND_ORIGINALS_CHANNEL_KEY]
  if (!Array.isArray(raw)) return []
  return raw.filter(isInboundOriginalRef)
}

export function recordInboundOriginalRef(
  event: NormalizedInboundEvent,
  ref: InboundOriginalRef
): void {
  const existing = listInboundOriginalRefs(event).filter(
    (entry) => entry.segmentKey !== ref.segmentKey
  )
  existing.push(ref)
  event.channelData = {
    ...(event.channelData ?? {}),
    [INBOUND_ORIGINALS_CHANNEL_KEY]: existing,
  }
}

export function findInboundOriginalRef(
  event: Pick<NormalizedInboundEvent, "channelData">,
  seg: MessageSegment,
  index: number
): InboundOriginalRef | undefined {
  const key = inboundSegmentOriginalKey(seg, index)
  return listInboundOriginalRefs(event).find((entry) => entry.segmentKey === key)
}
