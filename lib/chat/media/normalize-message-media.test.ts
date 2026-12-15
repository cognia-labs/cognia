import type { UIMessage } from "ai"
import type { StoredMessage } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { isMediaRef } from "@/lib/db/message-media"
import {
  normalizeMessageMedia,
  normalizeStoredMessageMedia,
  materializeMessageMedia,
} from "./normalize-message-media"

jest.setTimeout(30_000)

const dbFixture = createRecreatedDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function message(parts: UIMessage["parts"]): UIMessage {
  return { id: "m1", role: "user", parts }
}

describe("normalizeMessageMedia", () => {
  it("materializes cached image bytes for a handoff without mutating stored references", async () => {
    const normalized = await normalizeMessageMedia(
      message([
        {
          type: "file",
          url: "data:image/png;base64,aGVsbG8=",
          mediaType: "image/png",
          filename: "evidence.png",
        },
      ])
    )
    const portable = await materializeMessageMedia(normalized)
    expect(portable.parts[0]).toMatchObject({
      url: "data:image/png;base64,aGVsbG8=",
      filename: "evidence.png",
    })
    expect(isMediaRef((normalized.parts[0] as { url: string }).url)).toBe(true)
  })

  it("refuses missing canonical attachment bytes rather than exporting a broken reference", async () => {
    await expect(
      materializeMessageMedia(
        message([{ type: "file", url: `cognia-media:${"a".repeat(64)}`, mediaType: "image/png" }])
      )
    ).rejects.toThrow("handoff_attachment_unavailable")
  })

  it("leaves already portable messages unchanged", async () => {
    const original = message([{ type: "text", text: "hello" }])
    await expect(materializeMessageMedia(original)).resolves.toBe(original)
  })
  it("moves image data URLs out of message parts into the media store", async () => {
    const source = message([
      {
        type: "file",
        url: "data:image/png;base64,aGVsbG8=",
        mediaType: "image/png",
        filename: "hello.png",
      },
    ] as UIMessage["parts"])

    const normalized = await normalizeMessageMedia(source)
    const part = normalized.parts[0] as {
      url: string
      mediaType: string
      filename: string
      byteSize?: number
    }

    expect(normalized).not.toBe(source)
    expect(isMediaRef(part.url)).toBe(true)
    expect(part).toMatchObject({
      mediaType: "image/png",
      filename: "hello.png",
      byteSize: 5,
    })
    expect(await getDb().messageMedia.count()).toBe(1)
  })

  it("keeps a video's descriptor on the frame it ingests", async () => {
    // The transcript's video card is built from this field; losing it at the
    // persistence boundary would scatter a storyboard back into loose images.
    const videoAttachment = { groupId: "v1", filename: "demo.mp4", delivery: "storyboard" }
    const source = message([
      {
        type: "file",
        url: "data:image/jpeg;base64,aGVsbG8=",
        mediaType: "image/jpeg",
        filename: "demo.mp4",
        videoAttachment,
      },
    ] as unknown as UIMessage["parts"])

    const normalized = await normalizeMessageMedia(source)
    const part = normalized.parts[0] as { url: string; videoAttachment?: unknown }
    expect(isMediaRef(part.url)).toBe(true)
    expect(part.videoAttachment).toEqual(videoAttachment)
  })

  it("preserves object identity when no image data URL needs ingestion", async () => {
    const remote = message([
      { type: "file", url: "https://example.com/a.png", mediaType: "image/png" },
      { type: "text", text: "hello" },
    ] as UIMessage["parts"])

    await expect(normalizeMessageMedia(remote)).resolves.toBe(remote)
  })

  it("does not treat non-image data URLs as image media", async () => {
    const document = message([
      { type: "file", url: "data:text/plain;base64,aGVsbG8=", mediaType: "text/plain" },
    ] as UIMessage["parts"])

    await expect(normalizeMessageMedia(document)).resolves.toBe(document)
    expect(await getDb().messageMedia.count()).toBe(0)
  })

  it("ingests inline audio and video data URLs so external media survives persistence and handoff (F05)", async () => {
    const { conversationToCanonical } = await import("@/lib/session-import/codec-types")
    const { buildThreadHandoffAttachments } = await import("@/lib/thread-handoff/attachments")
    const source: UIMessage = {
      id: "m-audio",
      role: "assistant",
      parts: [
        {
          type: "file",
          url: "data:audio/mpeg;base64,SUQzBAAA",
          mediaType: "audio/mpeg",
          filename: "reply.mp3",
        },
        {
          type: "file",
          url: "data:video/mp4;base64,AAAAIGZ0eXA=",
          mediaType: "video/mp4",
          filename: "clip.mp4",
        },
      ] as UIMessage["parts"],
    }

    const normalized = await normalizeMessageMedia(source)
    const audioPart = normalized.parts[0] as unknown as {
      url: string
      mediaType: string
      byteSize: number
    }
    const videoPart = normalized.parts[1] as unknown as {
      url: string
      mediaType: string
      byteSize: number
    }
    expect(isMediaRef(audioPart.url)).toBe(true)
    expect(audioPart.mediaType).toBe("audio/mpeg")
    expect(isMediaRef(videoPart.url)).toBe(true)
    expect(videoPart.mediaType).toBe("video/mp4")

    // Materialize round-trips original bytes cleanly.
    const materialized = await materializeMessageMedia(normalized)
    expect(materialized.parts[0]).toMatchObject({
      url: "data:audio/mpeg;base64,SUQzBAAA",
      mediaType: "audio/mpeg",
    })

    // Canonical conversion succeeds with zero losses and Thread Handoff builds a verified manifest.
    const conversion = conversationToCanonical(
      {
        session: { id: "s-audio", title: "Audio", createdAt: 1, updatedAt: 1 } as never,
        messages: [{ ...normalized, sessionId: "s-audio", createdAt: 1 } as never],
      },
      { sourceRuntime: "cognia", importFidelity: "structured" }
    )
    expect(conversion.loss.losses).toEqual([])
    const manifest = await buildThreadHandoffAttachments(conversion.session.turns, "s-audio")
    expect(manifest).toHaveLength(2)
    expect(manifest.map((entry) => entry.mediaType)).toEqual(["audio/mpeg", "video/mp4"])
  })

  it("omits oversized >25 MiB inline audio instead of writing raw base64 and rethrows scope changes (F05)", async () => {
    const { MAX_BINARY_MEDIA_INPUT_BYTES } = await import("./ingest-media")
    const { activateAccountDatabase, __resetDbForTesting } = await import("@/lib/db/schema")
    const oversizedB64 = Buffer.alloc(MAX_BINARY_MEDIA_INPUT_BYTES + 3, 1).toString("base64")
    const oversized = message([
      {
        type: "file",
        url: `data:audio/mpeg;base64,${oversizedB64}`,
        mediaType: "audio/mpeg",
        filename: "huge.mp3",
      },
    ] as UIMessage["parts"])
    const degraded = await normalizeMessageMedia(oversized)
    expect(degraded.parts[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("huge.mp3"),
    })

    const small = message([
      {
        type: "file",
        url: "data:audio/mpeg;base64,SUQzBAAA",
        mediaType: "audio/mpeg",
        filename: "small.mp3",
      },
    ] as UIMessage["parts"])
    const pending = normalizeMessageMedia(small)
    activateAccountDatabase("acct-other-norm")
    try {
      await expect(pending).rejects.toThrow("media_ingest_scope_changed")
    } finally {
      __resetDbForTesting()
    }
  })

  it("normalizes stored rows without dropping database-only columns", async () => {
    const stored: StoredMessage = {
      id: "stored-1",
      sessionId: "session-1",
      role: "assistant",
      parts: [
        {
          type: "file",
          url: "data:image/png;base64,aGVsbG8=",
          mediaType: "image/png",
        },
      ] as StoredMessage["parts"],
      platformMessageId: "platform-1",
      createdAt: 123,
    }

    const normalized = await normalizeStoredMessageMedia(stored)
    const file = normalized.parts[0] as { url: string }

    expect(isMediaRef(file.url)).toBe(true)
    expect(normalized).toMatchObject({
      id: "stored-1",
      sessionId: "session-1",
      platformMessageId: "platform-1",
      createdAt: 123,
    })
  })
})
