import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import type { FileHandoffItem } from "@/types/execution/file-handoff"
import {
  buildOutboundDeliverableGroups,
  deliverableToFileSegment,
  resolveOutboundAssetSegments,
} from "./outbound-deliverables"

function makeItem(bytes: Uint8Array, overrides: Partial<FileHandoffItem> = {}): FileHandoffItem {
  return {
    assetId: "deliv-1",
    sessionId: "sess-tg",
    filename: "updated.xlsx",
    mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    byteSize: bytes.byteLength,
    sha256: bytesToHex(sha256(bytes)),
    permission: "deliver",
    ...overrides,
  }
}

describe("lib/connectors/outbound-deliverables", () => {
  it("splits text reply and deliverables into separate atomic jobs with distinct idempotency keys", () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2])
    const item = makeItem(bytes)
    const groups = buildOutboundDeliverableGroups({
      baseIdempotencyKey: "airun:msg-1",
      replyGroups: [[{ type: "markdown", md: "Here is your updated workbook." }]],
      deliverables: [item],
    })

    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({
      idempotencyKey: "airun:msg-1:part:0",
      isDeliverable: false,
    })
    expect(groups[1]).toMatchObject({
      idempotencyKey: `airun:msg-1:file:0:${item.sha256.slice(0, 12)}`,
      isDeliverable: true,
    })
    expect(groups[1].segments[0]).toMatchObject({
      type: "file",
      name: "updated.xlsx",
      url: `cognia-session-asset://sess-tg/deliv-1?sha256=${item.sha256}`,
    })
  })

  it("omits empty text bubbles when deliverables are present", () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    const item = makeItem(bytes)
    const groups = buildOutboundDeliverableGroups({
      baseIdempotencyKey: "airun:msg-2",
      replyGroups: [[{ type: "text", text: "   " }]],
      deliverables: [item],
    })
    expect(groups).toHaveLength(1)
    expect(groups[0].isDeliverable).toBe(true)
  })

  it("resolves cognia-session-asset URIs into verified data URLs and rejects tampered/missing assets", async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7])
    const item = makeItem(bytes)
    const req: OutboundRequest = {
      conversationRef: { platform: "telegram", adapterId: "tg-1", chatId: "42" },
      segments: [deliverableToFileSegment(item)],
      metadata: { idempotencyKey: "k1" },
    }

    const ok = await resolveOutboundAssetSegments(req, {
      getAsset: async () => ({
        assetId: item.assetId,
        sessionId: item.sessionId,
        filename: item.filename,
        mediaType: item.mediaType,
        byteSize: bytes.byteLength,
        contentHash: item.sha256,
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        temporary: false,
        blob: new Blob([bytes]),
      }),
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) throw new Error("expected ok")
    expect(ok.request.segments[0]).toMatchObject({
      type: "file",
      url: `data:${item.mediaType};base64,${Buffer.from(bytes).toString("base64")}`,
    })
    // Original persisted request remains untouched with compact URI.
    expect((req.segments[0] as { url: string }).url).toContain("cognia-session-asset://")

    const missing = await resolveOutboundAssetSegments(req, { getAsset: async () => undefined })
    expect(missing).toMatchObject({ ok: false })

    const tampered = await resolveOutboundAssetSegments(req, {
      getAsset: async () => ({
        assetId: item.assetId,
        sessionId: item.sessionId,
        filename: item.filename,
        mediaType: item.mediaType,
        byteSize: 3,
        contentHash: bytesToHex(sha256(new Uint8Array([1, 2, 3]))),
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        temporary: false,
        blob: new Blob([new Uint8Array([1, 2, 3])]),
      }),
    })
    expect(tampered).toMatchObject({ ok: false })
  })
})
