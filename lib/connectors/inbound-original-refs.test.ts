import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import {
  findInboundOriginalRef,
  inboundSegmentOriginalKey,
  listInboundOriginalRefs,
  recordInboundOriginalRef,
} from "./inbound-original-refs"

function makeEvent(segments: MessageSegment[]): NormalizedInboundEvent {
  return {
    platform: "telegram",
    adapterId: "tg-1",
    selfId: "bot-1",
    messageId: "m-1",
    conversationKey: "telegram:tg-1:42",
    conversationRef: { platform: "telegram", adapterId: "tg-1", chatId: "42" },
    channel: { id: "42", kind: "private" },
    sender: { id: "u-1", platform: "telegram", adapterId: "tg-1", remoteUserId: "99" },
    timestamp: 1_700_000_000_000,
    segments,
    plainText: "",
    mentions: { selfMentioned: false, users: [] },
    raw: {},
  }
}

describe("lib/connectors/inbound-original-refs", () => {
  it("records, deduplicates, and looks up inbound original references on channelData", () => {
    const fileSeg: MessageSegment = {
      type: "file",
      url: "tg://file/doc-1",
      name: "budget.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 4096,
    }
    const event = makeEvent([fileSeg])
    const segmentKey = inboundSegmentOriginalKey(fileSeg, 0)

    recordInboundOriginalRef(event, {
      segmentKey,
      adapterId: "tg-1",
      remoteRef: "telegram:doc-1",
      cacheKey: "deadbeef".repeat(8),
      name: "budget.xlsx",
      mimeType: fileSeg.mimeType,
      sizeBytes: 4096,
    })

    // Re-recording the same segment key replaces rather than duplicates.
    recordInboundOriginalRef(event, {
      segmentKey,
      adapterId: "tg-1",
      remoteRef: "telegram:doc-1",
      cacheKey: "cafebabe".repeat(8),
      name: "budget.xlsx",
      mimeType: fileSeg.mimeType,
      sizeBytes: 8192,
    })

    const listed = listInboundOriginalRefs(event)
    expect(listed).toHaveLength(1)
    expect(listed[0].sizeBytes).toBe(8192)
    expect(findInboundOriginalRef(event, fileSeg, 0)?.cacheKey).toBe("cafebabe".repeat(8))
  })

  it("filters out malformed channelData entries", () => {
    const event = makeEvent([])
    event.channelData = {
      inboundOriginals: [null, { segmentKey: "bad" }, { segmentKey: "ok", adapterId: "a" }],
    }
    expect(listInboundOriginalRefs(event)).toEqual([])
  })
})
