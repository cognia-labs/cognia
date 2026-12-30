import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import { resolveInboundMatrixMedia } from "./media"

const mockFetchAttachment = jest.fn()
const mockAttachmentRead = jest.fn()
const mockEncryptedFetch = jest.fn()

jest.mock("@/lib/connectors/attachment-fetcher", () => ({
  fetchAttachment: (...args: unknown[]) => mockFetchAttachment(...args),
}))

jest.mock("@/lib/connectors/tauri/commands", () => ({
  connectorsAttachmentRead: (...args: unknown[]) => mockAttachmentRead(...args),
  connectorsAttachmentEnforceBudget: jest.fn(async () => ({
    deleted: [],
    failed: [],
    freedBytes: 0,
  })),
  connectorsMatrixEncryptedMediaFetch: (...args: unknown[]) => mockEncryptedFetch(...args),
}))

function event(segment: NormalizedInboundEvent["segments"][number]): NormalizedInboundEvent {
  return {
    platform: "matrix",
    adapterId: "mx-1",
    selfId: "@bot:matrix.org",
    messageId: "$e",
    conversationRef: { platform: "matrix", adapterId: "mx-1", roomId: "!r:s", eventId: "$e" },
    conversationKey: "matrix:mx-1:!r:s",
    sender: {
      id: "matrix:!r:s:@a:s",
      platform: "matrix",
      adapterId: "mx-1",
      remoteUserId: "@a:s",
      displayName: "a",
    },
    channel: { id: "matrix:mx-1:!r:s", kind: "group", platformChannelId: "!r:s" },
    segments: [segment],
    plainText: "",
    mentions: { selfMentioned: false, users: [] },
    timestamp: 1,
    raw: {},
    kind: "create",
  }
}

beforeEach(() => {
  mockFetchAttachment.mockReset()
  mockAttachmentRead.mockReset()
  mockEncryptedFetch.mockReset()
})

describe("resolveInboundMatrixMedia", () => {
  it.each(["fetch", "read"])(
    "stops resolving the album when the account changes during a %s",
    async (phase) => {
      const inbound = event({ type: "image", rawUrl: "mxc://s/image", url: "https://s/image" })
      inbound.segments.push({ type: "image", rawUrl: "mxc://s/photo", url: "https://s/photo" })
      mockFetchAttachment.mockImplementation(async () => {
        if (phase === "fetch") activateAccountDatabase("other-account")
      })
      mockAttachmentRead.mockImplementation(async () => {
        if (phase === "read") activateAccountDatabase("other-account")
        return "AQ=="
      })
      try {
        await resolveInboundMatrixMedia(inbound, { accessToken: "tok" })
        expect(mockFetchAttachment).toHaveBeenCalledTimes(1)
        expect(mockAttachmentRead).toHaveBeenCalledTimes(phase === "fetch" ? 0 : 1)
        expect(inbound.segments[0]).not.toHaveProperty("dataBase64")
      } finally {
        clearAccountDatabaseSelection()
      }
    }
  )

  it("fetches Matrix media with bearer auth and inlines small images", async () => {
    mockFetchAttachment.mockResolvedValue({
      ref: { localUrl: "/cache/abc", remoteRef: "mxc://matrix.org/abc" },
      cached: false,
    })
    mockAttachmentRead.mockResolvedValue(Buffer.from("hello").toString("base64"))

    const inbound = event({
      type: "image",
      url: "https://matrix.org/_matrix/client/v1/media/download/matrix.org/abc",
      rawUrl: "mxc://matrix.org/abc",
      mimeType: "image/png",
    })

    await resolveInboundMatrixMedia(inbound, { accessToken: "tok" })

    expect(mockFetchAttachment).toHaveBeenCalledWith({
      adapterId: "mx-1",
      remoteRef: "mxc://matrix.org/abc",
      sourceUrl: "https://matrix.org/_matrix/client/v1/media/download/matrix.org/abc",
      mimeType: "image/png",
      sizeBytes: undefined,
      headers: { Authorization: "Bearer tok" },
    })
    expect(mockAttachmentRead).toHaveBeenCalledWith("mx-1", "mxc://matrix.org/abc", 6 * 1024 * 1024)
    expect(inbound.segments[0]).toMatchObject({
      type: "image",
      dataBase64: Buffer.from("hello").toString("base64"),
      mimeType: "image/png",
    })
  })

  it("skips inlining when the cached image exceeds the size cap", async () => {
    mockFetchAttachment.mockResolvedValue({
      ref: { localUrl: "/cache/big", remoteRef: "mxc://matrix.org/big" },
      cached: false,
    })
    // Rust returns null for over-cap or uncached attachments.
    mockAttachmentRead.mockResolvedValue(null)

    const inbound = event({
      type: "image",
      url: "https://matrix.org/_matrix/client/v1/media/download/matrix.org/big",
      rawUrl: "mxc://matrix.org/big",
      mimeType: "image/png",
    })

    await resolveInboundMatrixMedia(inbound, { accessToken: "tok" })

    expect(inbound.segments[0]).not.toHaveProperty("dataBase64")
  })

  const restoreDb = setupDbTestFixture({ seeded: false })

  it("indexes encrypted Matrix media and thumbnails with their separate decryption inputs", async () => {
    await restoreDb()
    const indexer = jest.requireActual<typeof import("@/lib/connectors/attachment-fetcher")>(
      "@/lib/connectors/attachment-fetcher"
    )
    mockFetchAttachment.mockImplementation(indexer.fetchAttachment)
    mockEncryptedFetch.mockImplementation(async ({ remoteRef }) => ({
      cacheKey: remoteRef.endsWith("thumb") ? "b".repeat(64) : "a".repeat(64),
      sizeBytes: 12,
      remoteRef,
      createdAt: 10,
      lastAccessedAt: 12,
      cached: false,
    }))
    const file = {
      url: "mxc://s/media",
      key: { kty: "oct", k: "key" },
      iv: "iv",
      hashes: { sha256: "hash" },
      v: "v2",
    }
    const thumbnailFile = { ...file, url: "mxc://s/thumb" }
    const inbound = event({
      type: "video",
      url: "https://s/_matrix/client/v1/media/download/s/media",
      rawUrl: file.url,
      thumbnailUrl: "https://s/_matrix/client/v1/media/download/s/thumb",
      matrixEncryptedFile: file,
      matrixEncryptedThumbnailFile: thumbnailFile,
    })

    await resolveInboundMatrixMedia(inbound, { accessToken: "tok" })

    expect(mockFetchAttachment).toHaveBeenCalledTimes(2)
    expect(mockEncryptedFetch).toHaveBeenCalledTimes(2)
    expect(mockEncryptedFetch).toHaveBeenNthCalledWith(1, {
      adapterId: "mx-1",
      remoteRef: file.url,
      sourceUrl: "https://s/_matrix/client/v1/media/download/s/media",
      headers: { Authorization: "Bearer tok" },
      file,
    })
    expect(mockEncryptedFetch).toHaveBeenNthCalledWith(2, {
      adapterId: "mx-1",
      remoteRef: thumbnailFile.url,
      sourceUrl: "https://s/_matrix/client/v1/media/download/s/thumb",
      headers: { Authorization: "Bearer tok" },
      file: thumbnailFile,
    })
    expect(
      await getDb().connectorAttachments.bulkGet(["mx-1:" + file.url, "mx-1:" + thumbnailFile.url])
    ).toMatchObject([{ cacheKey: "a".repeat(64) }, { cacheKey: "b".repeat(64) }])
  })

  it("does not inline non-image media", async () => {
    mockFetchAttachment.mockResolvedValue({
      ref: { localUrl: "/cache/vid", remoteRef: "mxc://matrix.org/vid" },
      cached: false,
    })

    const inbound = event({
      type: "video",
      url: "https://matrix.org/_matrix/client/v1/media/download/matrix.org/vid",
      rawUrl: "mxc://matrix.org/vid",
      mimeType: "video/mp4",
    })

    await resolveInboundMatrixMedia(inbound, { accessToken: "tok" })

    expect(mockAttachmentRead).not.toHaveBeenCalled()
  })

  it("does not block delivery when media fetch fails", async () => {
    mockFetchAttachment.mockRejectedValue(new Error("network"))
    const inbound = event({
      type: "file",
      url: "https://matrix.org/_matrix/client/v1/media/download/matrix.org/file",
      rawUrl: "mxc://matrix.org/file",
      name: "x.pdf",
      mimeType: "application/pdf",
      sizeBytes: 10,
    })

    await expect(
      resolveInboundMatrixMedia(inbound, { accessToken: "tok" })
    ).resolves.toBeUndefined()
    expect(inbound.segments[0]).toMatchObject({ type: "file", rawUrl: "mxc://matrix.org/file" })
  })

  it("does not block delivery when the inline read fails", async () => {
    mockFetchAttachment.mockResolvedValue({
      ref: { localUrl: "/cache/abc", remoteRef: "mxc://matrix.org/abc" },
      cached: false,
    })
    mockAttachmentRead.mockRejectedValue(new Error("ipc unavailable"))

    const inbound = event({
      type: "image",
      url: "https://matrix.org/_matrix/client/v1/media/download/matrix.org/abc",
      rawUrl: "mxc://matrix.org/abc",
      mimeType: "image/png",
    })

    await expect(
      resolveInboundMatrixMedia(inbound, { accessToken: "tok" })
    ).resolves.toBeUndefined()
    expect(inbound.segments[0]).not.toHaveProperty("dataBase64")
  })
})
