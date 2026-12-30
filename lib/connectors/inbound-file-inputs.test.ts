import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import {
  inboundSegmentOriginalKey,
  listInboundOriginalRefs,
  recordInboundOriginalRef,
} from "@/lib/connectors/inbound-original-refs"
import type { RunFileUploadIo } from "@/lib/execution/run-file-inputs"
import { persistInboundFileOriginals, stageConnectorInboundFiles } from "./inbound-file-inputs"

function makeEventWithXlsx(): NormalizedInboundEvent {
  const seg = {
    type: "file" as const,
    url: "tg://file/doc-xlsx-1",
    name: "sales.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    sizeBytes: 12,
  }
  const event: NormalizedInboundEvent = {
    platform: "telegram",
    adapterId: "tg-bot",
    selfId: "bot-1",
    messageId: "42",
    conversationKey: "telegram:tg-bot:1001",
    conversationRef: { platform: "telegram", adapterId: "tg-bot", chatId: "1001" },
    channel: { id: "1001", kind: "private" },
    sender: { id: "u-1", platform: "telegram", adapterId: "tg-bot", remoteUserId: "777" },
    timestamp: 1_700_000_000_000,
    segments: [seg],
    plainText: "Update sales.xlsx",
    mentions: { selfMentioned: false, users: [] },
    raw: {},
  }
  recordInboundOriginalRef(event, {
    segmentKey: inboundSegmentOriginalKey(seg, 0),
    adapterId: "tg-bot",
    remoteRef: "telegram:doc-xlsx-1",
    cacheKey: "c".repeat(64),
    name: "sales.xlsx",
    mimeType: seg.mimeType,
    sizeBytes: 12,
  })
  return event
}

describe("lib/connectors/inbound-file-inputs", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })

  function handoff() {
    const event = makeEventWithXlsx()
    const [first] = listInboundOriginalRefs(event)
    recordInboundOriginalRef(event, {
      ...first,
      segmentKey: "file:1:second",
      remoteRef: "telegram:doc-xlsx-2",
      cacheKey: "d".repeat(64),
    })
    const readAttachment = jest.fn().mockResolvedValue("AQ==")
    const putAsset = jest.fn().mockResolvedValue({
      assetId: "local",
      filename: "sales.xlsx",
      mediaType: first.mimeType,
      byteSize: 1,
      contentHash: "a".repeat(64),
    })
    const persist = () =>
      persistInboundFileOriginals("session-1", event, { readAttachment, putAsset })
    return { readAttachment, putAsset, persist }
  }

  it.each(["read", "write", "error"] as const)(
    "stops the handoff when the account changes (%s)",
    async (phase) => {
      await restoreDb()
      const { readAttachment, putAsset, persist } = handoff()
      if (phase === "write") {
        putAsset.mockImplementationOnce(async () => {
          activateAccountDatabase("other-account")
          clearAccountDatabaseSelection()
          return { assetId: "first", contentHash: "a".repeat(64) }
        })
      } else {
        readAttachment.mockImplementationOnce(async () => {
          activateAccountDatabase("other-account")
          if (phase === "error") throw new Error("offline")
          return "AQ=="
        })
      }
      try {
        await expect(persist()).rejects.toMatchObject({ code: "database_scope_changed" })
        expect(readAttachment).toHaveBeenCalledTimes(1)
        expect(putAsset).toHaveBeenCalledTimes(phase === "write" ? 1 : 0)
      } finally {
        clearAccountDatabaseSelection()
      }
    }
  )

  it("keeps the next original when one attachment fails in the same database", async () => {
    await restoreDb()
    const { readAttachment, putAsset, persist } = handoff()
    readAttachment.mockRejectedValueOnce(new Error("offline"))
    await expect(persist()).resolves.toMatchObject({
      items: [{ assetId: "local" }],
      failures: [{ reason: "offline" }],
    })
    expect(readAttachment).toHaveBeenCalledTimes(2)
    expect(putAsset).toHaveBeenCalledTimes(1)
  })

  it("persists cached inbound originals into SessionAsset with provenance and stages into workspace", async () => {
    const raw = new TextEncoder().encode("PK\x03\x04fake-xlsx")
    const b64 = Buffer.from(raw).toString("base64")
    const expectedHash = bytesToHex(sha256(raw))
    const event = makeEventWithXlsx()

    const savedBlobs = new Map<string, Uint8Array>()
    const putAsset = jest.fn(async (input) => {
      const bytes = new Uint8Array(await input.blob.arrayBuffer())
      savedBlobs.set(input.assetId, bytes)
      return {
        assetId: input.assetId,
        sessionId: input.sessionId,
        filename: input.filename,
        mediaType: input.mediaType,
        byteSize: bytes.byteLength,
        contentHash: bytesToHex(sha256(bytes)),
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        temporary: false,
      }
    })

    const persisted = await persistInboundFileOriginals("sess-tg-1", event, {
      readAttachment: jest.fn(async () => b64),
      putAsset,
    })

    expect(persisted.failures).toEqual([])
    expect(persisted.items).toHaveLength(1)
    expect(persisted.items[0]).toMatchObject({
      sessionId: "sess-tg-1",
      filename: "sales.xlsx",
      byteSize: raw.byteLength,
      sha256: expectedHash,
      permission: "read",
      provenance: {
        adapterId: "tg-bot",
        originConversationKey: "telegram:tg-bot:1001",
        messageId: "42",
        senderId: "777",
      },
    })

    const written = new Map<string, Uint8Array>()
    const pending = new Map<string, { relPath: string; chunks: Uint8Array[] }>()
    let seq = 0
    const io: RunFileUploadIo = {
      open: async (_root, relPath, opts) => {
        const handleId = `h-${++seq}`
        pending.set(handleId, { relPath, chunks: [] })
        return { handleId, path: relPath, expectedSize: opts.expectedSize, chunkBytes: 64 }
      },
      write: async (handleId, offset, chunk) => {
        pending.get(handleId)!.chunks.push(new Uint8Array(chunk))
        return offset + chunk.byteLength
      },
      commit: async (handleId) => {
        const entry = pending.get(handleId)!
        pending.delete(handleId)
        const total = entry.chunks.reduce((s, c) => s + c.byteLength, 0)
        const merged = new Uint8Array(total)
        let pos = 0
        for (const c of entry.chunks) {
          merged.set(c, pos)
          pos += c.byteLength
        }
        written.set(entry.relPath, merged)
        return bytesToHex(sha256(merged))
      },
      abort: async () => undefined,
    }

    const result = await stageConnectorInboundFiles({
      runId: "run-tg-42",
      root: "/tmp/tg-ws",
      inputs: persisted.items,
      prompt: "[file: sales.xlsx]\nUpdate Q1 total",
      loadBytes: async (item) => savedBlobs.get(item.assetId) ?? null,
      io,
    })

    expect(result.staged).toHaveLength(1)
    expect(result.staged[0].relPath).toBe(".cognia/inbound-inputs/run-tg-42/sales.xlsx")
    expect(written.get(".cognia/inbound-inputs/run-tg-42/sales.xlsx")).toEqual(raw)
    expect(typeof result.prompt).toBe("string")
    expect(result.prompt as string).toContain(".cognia/inbound-inputs/run-tg-42/sales.xlsx")
    expect(result.prompt as string).toContain("Update Q1 total")
  })

  it("respects allowOriginalFiles=false policy and reports missing working directory cleanly", async () => {
    const event = makeEventWithXlsx()
    const withheld = await persistInboundFileOriginals("sess-tg-1", event, {
      allowOriginalFiles: false,
      readAttachment: jest.fn(),
    })
    expect(withheld).toEqual({ items: [], failures: [] })

    const noDir = await stageConnectorInboundFiles({
      runId: "run-1",
      root: undefined,
      inputs: [
        {
          assetId: "a1",
          sessionId: "sess-tg-1",
          filename: "sales.xlsx",
          mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          byteSize: 4,
          sha256: "a".repeat(64),
          permission: "read",
        },
      ],
      prompt: "hello",
    })
    expect(noDir.staged).toEqual([])
    expect(noDir.skippedReason).toBe("no_working_directory")
    expect(noDir.prompt).toBe("hello")
  })
})
