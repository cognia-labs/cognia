import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { computeCacheKey, reconcileOrphanedAttachments } from "@/lib/connectors/attachment-fetcher"
import {
  activeDatabaseName,
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import {
  enrichInboundMedia,
  isExtractableDoc,
  isPublicHttpUrl,
  onceAsync,
  sniffImageMediaType,
  stableMediaRef,
  stableQueryMediaRef,
  __resetInboundMediaOverCapMemo,
  type EnrichableSegment,
  type InboundMediaPlan,
} from "./inbound-media"
import { setConnectorCommandInvoker } from "@/lib/connectors/tauri/commands"
import { listInboundOriginalRefs } from "@/lib/connectors/inbound-original-refs"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"

// The default (non-injected) document-text extractor dynamically imports this.
jest.mock("@cognia/document/document-processor", () => ({
  processDocumentAsync: jest.fn(async () => ({ content: "extracted pdf text" })),
}))
import { processDocumentAsync } from "@cognia/document/document-processor"
const mockProcessDoc = processDocumentAsync as jest.Mock

function makeEvent(segments: MessageSegment[]): NormalizedInboundEvent {
  return {
    platform: "discord",
    adapterId: "ad-1",
    selfId: "bot",
    messageId: "m1",
    conversationRef: { platform: "discord", adapterId: "ad-1" },
    conversationKey: "discord:ad-1:c1",
    sender: { id: "u1", platform: "discord", adapterId: "ad-1", remoteUserId: "1" },
    channel: { id: "c1", kind: "group" },
    segments,
    plainText: "",
    mentions: { selfMentioned: false, users: [] },
    timestamp: 1,
    raw: {},
  }
}

const image = (url = "https://cdn.example.com/a.png"): MessageSegment => ({ type: "image", url })

const file = (name: string, url = "https://cdn.example.com/f"): MessageSegment => ({
  type: "file",
  url,
  name,
  mimeType: "application/pdf",
  sizeBytes: 10,
})

function harness(plan: Partial<InboundMediaPlan> = {}) {
  const fetchAttachment = jest.fn().mockResolvedValue({ cacheKey: "k", remoteRef: "r" })
  const readAttachment = jest.fn().mockResolvedValue(null)
  const source = jest.fn(async () => ({ url: "https://dl.example.com/bytes" }))
  const full: InboundMediaPlan = {
    ref: (seg: EnrichableSegment) => (seg.url ? stableMediaRef("test", seg.url) : undefined),
    source,
    extractLabel: "test-inbound",
    ...plan,
  }
  return {
    plan: full,
    source,
    deps: {
      fetchAttachment: fetchAttachment as never,
      readAttachment: readAttachment as never,
      enabled: true,
    },
    fetchAttachment,
    readAttachment,
  }
}

describe("stableMediaRef", () => {
  it("drops the signature Discord refreshes on every redelivery", () => {
    const a = stableMediaRef(
      "discord",
      "https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&hm=x"
    )
    const b = stableMediaRef(
      "discord",
      "https://cdn.discordapp.com/attachments/1/2/a.png?ex=9&hm=y"
    )
    expect(a).toBe(b)
    expect(a).toBe("discord:/attachments/1/2/a.png")
  })

  it("keeps two different files apart", () => {
    expect(stableMediaRef("d", "https://x/1/a.png")).not.toBe(
      stableMediaRef("d", "https://x/2/a.png")
    )
  })

  it("falls back to the raw value when it is not a URL", () => {
    expect(stableMediaRef("lark", "img_key_1")).toBe("lark:img_key_1")
  })
})

describe("stableQueryMediaRef (QQ-A10)", () => {
  it("keeps host and non-volatile query parameters apart while stripping expiring tokens", () => {
    const first = stableQueryMediaRef(
      "qq",
      "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=A&rkey=111&spec=0"
    )
    const second = stableQueryMediaRef(
      "qq",
      "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=B&rkey=222&spec=0"
    )
    const refreshed = stableQueryMediaRef(
      "qq",
      "https://multimedia.nt.qq.com.cn/download?spec=0&rkey=999&fileid=A&appid=1407"
    )
    const otherHost = stableQueryMediaRef(
      "qq",
      "https://gchat.qpic.cn/download?appid=1407&fileid=A&spec=0"
    )
    expect(first).not.toBe(second)
    expect(first).toBe(refreshed)
    expect(first).not.toBe(otherHost)
  })
})

describe("onceAsync", () => {
  it("resolves the underlying call exactly once", async () => {
    const fn = jest.fn(async () => "tok")
    const once = onceAsync(fn)
    expect(await Promise.all([once(), once(), once()])).toEqual(["tok", "tok", "tok"])
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it("memoises the failure too — a locked keyring is read once, not per segment", async () => {
    const fn = jest.fn(async () => {
      throw new Error("locked")
    })
    const once = onceAsync(fn)
    await expect(once()).rejects.toThrow("locked")
    await expect(once()).rejects.toThrow("locked")
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe("isExtractableDoc", () => {
  it("accepts document types regardless of case", () => {
    expect(isExtractableDoc("report.PDF")).toBe(true)
    expect(isExtractableDoc("a.docx")).toBe(true)
  })

  it("rejects media and extension-less names", () => {
    expect(isExtractableDoc("clip.mp4")).toBe(false)
    expect(isExtractableDoc("README")).toBe(false)
  })
})

describe("enrichInboundMedia", () => {
  it("downloads an image and inlines the bytes", async () => {
    const h = harness()
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValueOnce("QUJD")
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    const img = e.segments[0] as { dataBase64?: string; mimeType?: string }
    expect(img.dataBase64).toBe("QUJD")
    expect(h.fetchAttachment).toHaveBeenCalledWith(
      "ad-1",
      "test:/a.png",
      "https://dl.example.com/bytes",
      undefined
    )
  })

  it("reads the cache before resolving anything — a hit costs no download", async () => {
    const h = harness()
    h.readAttachment.mockResolvedValue("CACHED")
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(h.source).not.toHaveBeenCalled()
    expect(h.fetchAttachment).not.toHaveBeenCalled()
    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBe("CACHED")
  })

  it("makes no call at all for a text-only message", async () => {
    const h = harness()
    await enrichInboundMedia(makeEvent([{ type: "text", text: "hi" }]), h.plan, h.deps)
    expect(h.readAttachment).not.toHaveBeenCalled()
    expect(h.source).not.toHaveBeenCalled()
  })

  it("skips a segment the plan cannot name", async () => {
    const h = harness({ ref: () => undefined })
    await enrichInboundMedia(makeEvent([image()]), h.plan, h.deps)
    expect(h.readAttachment).not.toHaveBeenCalled()
  })

  it("passes the auth header the download needs", async () => {
    const h = harness({
      source: async () => ({
        url: "https://files.example.com/p",
        headers: { Authorization: "Bearer t" },
      }),
    })
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValueOnce("QUJD")

    await enrichInboundMedia(makeEvent([image()]), h.plan, h.deps)

    expect(h.fetchAttachment).toHaveBeenCalledWith(
      "ad-1",
      "test:/a.png",
      "https://files.example.com/p",
      {
        Authorization: "Bearer t",
      }
    )
  })
})

describe("isPublicHttpUrl", () => {
  // The classification matrix lives in `@cognia/network-guard` and is covered
  // exhaustively there. These cases pin the floor's own contract: the boolean
  // shape the plans are written against, and the representative targets an
  // inbound message would actually aim a download at.

  it("accepts ordinary public http(s) media hosts", () => {
    expect(isPublicHttpUrl("https://cdn.example.com/a.png")).toBe(true)
    expect(isPublicHttpUrl("http://gchat.qpic.cn/a.jpg")).toBe(true)
    expect(isPublicHttpUrl("https://8.8.8.8/a.png")).toBe(true)
    expect(isPublicHttpUrl("http://[2606:4700::1]/x")).toBe(true)
  })

  it("refuses loopback, LAN and the cloud metadata endpoint", () => {
    // The download URL is remote-controlled data and Rust applies no guard of
    // its own, so this is the only thing standing between an inbound message
    // and a request to the host's own network.
    for (const url of [
      "http://127.0.0.1:8080/admin",
      "http://localhost/x",
      "http://router.local/x",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.1/x",
      "http://10.0.0.5/x",
      "http://172.16.0.1/x",
      "http://[::1]/x",
      "http://[fd00::1]/x",
      // The parser re-serialises `::ffff:169.254.169.254` to hex, so only a
      // decoded classification closes this one.
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
    ]) {
      expect(isPublicHttpUrl(url)).toBe(false)
    }
  })

  it("refuses anything that is not http(s)", () => {
    expect(isPublicHttpUrl("file:///etc/passwd")).toBe(false)
    expect(isPublicHttpUrl("tg://file/ABC")).toBe(false)
    expect(isPublicHttpUrl("not a url")).toBe(false)
  })
})

describe("enrichInboundMedia — download floor", () => {
  it("refuses a plan that resolves to a host on the operator's own network", async () => {
    const h = harness({ source: async () => ({ url: "http://127.0.0.1:9200/x.png" }) })
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(h.fetchAttachment).not.toHaveBeenCalled()
    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBeUndefined()
  })
})

describe("enrichInboundMedia — image media type", () => {
  it("prefers the type the parser already knew", async () => {
    const h = harness({
      source: async () => ({ url: "https://dl.example.com/x", mimeType: "image/gif" }),
    })
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValueOnce("QUJD")
    const seg = { type: "image" as const, url: "https://x/a.png", mimeType: "image/webp" }

    await enrichInboundMedia(makeEvent([seg as MessageSegment]), h.plan, h.deps)

    expect((seg as { mimeType?: string }).mimeType).toBe("image/webp")
  })

  it("takes what the resolver learned over the plan default", async () => {
    const h = harness({
      source: async () => ({ url: "https://dl.example.com/x", mimeType: "image/gif" }),
      defaultImageMime: "image/jpeg",
    })
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValueOnce("QUJD")
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect((e.segments[0] as { mimeType?: string }).mimeType).toBe("image/gif")
  })

  it("falls back to the plan default, then to png", async () => {
    const h = harness({ defaultImageMime: "image/jpeg" })
    h.readAttachment.mockResolvedValue("QUJD")
    const withDefault = makeEvent([image()])
    await enrichInboundMedia(withDefault, h.plan, h.deps)
    expect((withDefault.segments[0] as { mimeType?: string }).mimeType).toBe("image/jpeg")

    const bare = harness()
    bare.readAttachment.mockResolvedValue("QUJD")
    const noDefault = makeEvent([image()])
    await enrichInboundMedia(noDefault, bare.plan, bare.deps)
    expect((noDefault.segments[0] as { mimeType?: string }).mimeType).toBe("image/png")
  })
})

describe("enrichInboundMedia — documents", () => {
  it("extracts text so the model reads the contents, not the file name", async () => {
    const extractDocText = jest.fn().mockResolvedValue("  the report says yes  ")
    const h = harness()
    h.readAttachment.mockResolvedValue("QUJD")
    const e = makeEvent([file("report.pdf")])

    await enrichInboundMedia(e, h.plan, { ...h.deps, extractDocText })

    expect((e.segments[0] as { ocrText?: string }).ocrText).toBe("the report says yes")
  })

  it("caches non-extractable binary files as originals without running document extraction", async () => {
    const extractDocText = jest.fn()
    const h = harness()
    h.fetchAttachment.mockResolvedValue({ cacheKey: "zip-key", remoteRef: "r", sizeBytes: 2048 })
    const e = makeEvent([file("clip.mp4")])
    await enrichInboundMedia(e, h.plan, { ...h.deps, extractDocText })
    expect(h.fetchAttachment).toHaveBeenCalledTimes(1)
    expect(h.readAttachment).not.toHaveBeenCalled()
    expect(extractDocText).not.toHaveBeenCalled()
    expect((e.segments[0] as { ocrText?: string }).ocrText).toBeUndefined()
    expect(listInboundOriginalRefs(e)).toEqual([
      expect.objectContaining({
        adapterId: "ad-1",
        cacheKey: "zip-key",
        name: "clip.mp4",
        sizeBytes: 2048,
      }),
    ])
  })

  it("does not re-extract a file that already carries text", async () => {
    const extractDocText = jest.fn()
    const h = harness()
    const seg = { ...(file("report.pdf") as object), ocrText: "already" } as MessageSegment
    await enrichInboundMedia(makeEvent([seg]), h.plan, { ...h.deps, extractDocText })
    expect(h.readAttachment).not.toHaveBeenCalled()
    expect(extractDocText).not.toHaveBeenCalled()
  })

  it("leaves ocrText unset when the extractor yields only whitespace", async () => {
    const extractDocText = jest.fn().mockResolvedValue("   ")
    const h = harness()
    h.readAttachment.mockResolvedValue("QUJD")
    const e = makeEvent([file("report.pdf")])

    await enrichInboundMedia(e, h.plan, { ...h.deps, extractDocText })

    expect((e.segments[0] as { ocrText?: string }).ocrText).toBeUndefined()
  })

  it("records why a document could not be read instead of leaving it looking empty", async () => {
    const extractDocText = jest
      .fn()
      .mockRejectedValue(new Error("Failed to parse word processing file.\n  Retry."))
    const h = harness()
    h.readAttachment.mockResolvedValue("QUJD")
    const e = makeEvent([file("report.docx")])

    await enrichInboundMedia(e, h.plan, { ...h.deps, extractDocText })

    expect(e.segments[0]).toMatchObject({
      extractionError: "Failed to parse word processing file. Retry.",
    })
    expect((e.segments[0] as { ocrText?: string }).ocrText).toBeUndefined()
  })

  it("reads a plain-text attachment through the default extractor (F4)", async () => {
    // The real processor: a .txt ArrayBuffer used to throw "No parser is
    // configured", which this loop then turned into an empty file.
    const actual = jest.requireActual<typeof import("@cognia/document/document-processor")>(
      "@cognia/document/document-processor"
    )
    mockProcessDoc.mockImplementationOnce(actual.processDocumentAsync)
    const h = harness()
    h.readAttachment.mockResolvedValue(btoa("meeting at 3pm"))
    const e = makeEvent([file("notes.txt")])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(e.segments[0]).toMatchObject({ ocrText: "meeting at 3pm" })
    expect((e.segments[0] as { extractionError?: string }).extractionError).toBeUndefined()
  })

  it("uses processDocumentAsync, labelled by the plan, as the default extractor", async () => {
    const h = harness()
    h.readAttachment.mockResolvedValue("QUJD")
    const e = makeEvent([file("report.pdf")])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(mockProcessDoc).toHaveBeenCalledWith(
      "test-inbound:report.pdf",
      "report.pdf",
      expect.anything()
    )
    expect((e.segments[0] as { ocrText?: string }).ocrText).toBe("extracted pdf text")
  })

  it("survives an extractor that throws", async () => {
    const extractDocText = jest.fn().mockRejectedValue(new Error("corrupt"))
    const h = harness()
    h.readAttachment.mockResolvedValue("QUJD")
    const e = makeEvent([file("report.pdf")])

    await expect(
      enrichInboundMedia(e, h.plan, { ...h.deps, extractDocText })
    ).resolves.toBeUndefined()
    expect((e.segments[0] as { ocrText?: string }).ocrText).toBeUndefined()
  })
})

describe("enrichInboundMedia — best-effort guards", () => {
  it("is inert off-desktop, where the attachment commands do not exist", async () => {
    const h = harness()
    await enrichInboundMedia(makeEvent([image()]), h.plan, { ...h.deps, enabled: false })
    expect(h.readAttachment).not.toHaveBeenCalled()
  })

  it("defaults to isTauri() — false under Jest — when `enabled` is omitted", async () => {
    const h = harness()
    const { enabled: _drop, ...deps } = h.deps
    void _drop
    await enrichInboundMedia(makeEvent([image()]), h.plan, deps)
    expect(h.readAttachment).not.toHaveBeenCalled()
  })

  it("enables automatically when a headless command invoker is installed (QQ-A09)", async () => {
    const h = harness()
    h.readAttachment.mockResolvedValueOnce("QUJD")
    const { enabled: _drop, ...deps } = h.deps
    void _drop
    const previous = setConnectorCommandInvoker(jest.fn())
    try {
      const e = makeEvent([image()])
      await enrichInboundMedia(e, h.plan, deps)
      expect(h.readAttachment).toHaveBeenCalledTimes(1)
      expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBe("QUJD")
    } finally {
      setConnectorCommandInvoker(previous)
    }
  })

  it("keeps the marker when the bytes are over the inline cap", async () => {
    const h = harness()
    h.readAttachment.mockResolvedValue(null)
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(h.fetchAttachment).toHaveBeenCalled()
    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBeUndefined()
  })

  it("keeps the marker when the resolver gives up", async () => {
    const h = harness({ source: async () => undefined })
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(h.fetchAttachment).not.toHaveBeenCalled()
    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBeUndefined()
  })

  it("one unreadable attachment does not cost the others", async () => {
    const h = harness({
      source: jest
        .fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValue({ url: "https://dl/b" }),
    })
    h.readAttachment
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("SECOND")
    const e = makeEvent([image("https://x/1.png"), image("https://x/2.png")])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBeUndefined()
    expect((e.segments[1] as { dataBase64?: string }).dataBase64).toBe("SECOND")
  })

  it("never re-downloads a segment that already carries bytes", async () => {
    const h = harness()
    h.readAttachment.mockResolvedValue("CACHED")
    const seg = { type: "image" as const, url: "https://x/a.png", dataBase64: "ALREADY" }

    await enrichInboundMedia(makeEvent([seg as MessageSegment]), h.plan, h.deps)

    expect(h.readAttachment).not.toHaveBeenCalled()
    expect((seg as { dataBase64?: string }).dataBase64).toBe("ALREADY")
  })
})

// A 1x1 JPEG and a 1x1 PNG, base64 — only the magic number matters here.
const JPEG_B64 = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBk"
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk"

describe("sniffImageMediaType", () => {
  it("names the type from the bytes themselves", () => {
    expect(sniffImageMediaType(JPEG_B64)).toBe("image/jpeg")
    expect(sniffImageMediaType(PNG_B64)).toBe("image/png")
    expect(sniffImageMediaType(btoa("GIF89a-and-more"))).toBe("image/gif")
    expect(sniffImageMediaType(btoa("RIFF____WEBPVP8 "))).toBe("image/webp")
  })

  it("returns undefined for bytes it cannot name, and never throws", () => {
    expect(sniffImageMediaType(btoa("not an image at all"))).toBeUndefined()
    expect(sniffImageMediaType("")).toBeUndefined()
    expect(sniffImageMediaType("!!!!not base64!!!!")).toBeUndefined()
  })
})

describe("enrichInboundMedia — media type", () => {
  beforeEach(() => __resetInboundMediaOverCapMemo())

  it("declares what the bytes are, not what the plan guessed", () => {
    // `inboundEventToSendContent` passes `mimeType` through as the model's
    // `media_type`, and a provider rejects one that disagrees with the payload.
    // OneBot names no type, so the guess used to be a hard-coded `image/png`.
    const h = harness({ defaultImageMime: "image/png" })
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValue(JPEG_B64)
    const e = makeEvent([image()])

    return enrichInboundMedia(e, h.plan, h.deps).then(() => {
      expect(e.segments[0]).toMatchObject({ mimeType: "image/jpeg", dataBase64: JPEG_B64 })
    })
  })

  it("gets the type right on a cache hit, where `source` never runs", async () => {
    // The resolved type is only learned on the miss path, so a redelivery used
    // to fall through to `defaultImageMime` however wrong it was.
    const h = harness({ defaultImageMime: "image/jpeg" })
    h.readAttachment.mockResolvedValue(PNG_B64)
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(h.source).not.toHaveBeenCalled()
    expect(e.segments[0]).toMatchObject({ mimeType: "image/png" })
  })

  it("falls back to the plan's default only when the bytes are unrecognisable", async () => {
    const h = harness({ defaultImageMime: "image/jpeg" })
    h.readAttachment.mockResolvedValue(btoa("mystery-format"))
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(e.segments[0]).toMatchObject({ mimeType: "image/jpeg" })
  })
})

describe("enrichInboundMedia — over-cap media", () => {
  beforeEach(() => __resetInboundMediaOverCapMemo())

  it("stops re-resolving a cached file that is bigger than the cap", async () => {
    // `connectors_attachment_read` answers null both for "not cached" and for
    // "cached but over the cap", so without the memo every later message
    // naming this file pays `plan.source` again — a getFile round trip on
    // Telegram, a keyring read on Lark and Slack.
    const h = harness()
    h.fetchAttachment.mockResolvedValue({ cacheKey: "k", remoteRef: "r", sizeBytes: 20_000_000 })
    h.readAttachment.mockResolvedValue(null)

    const first = makeEvent([image()])
    await enrichInboundMedia(first, h.plan, h.deps)
    expect(h.source).toHaveBeenCalledTimes(1)
    // The read that would answer null again is skipped too.
    expect(h.readAttachment).toHaveBeenCalledTimes(1)
    expect((first.segments[0] as { dataBase64?: string }).dataBase64).toBeUndefined()

    const second = makeEvent([image()])
    await enrichInboundMedia(second, h.plan, h.deps)
    expect(h.source).toHaveBeenCalledTimes(1)
    expect(h.fetchAttachment).toHaveBeenCalledTimes(1)
  })

  it("keeps serving a file that fits", async () => {
    const h = harness()
    h.fetchAttachment.mockResolvedValue({ cacheKey: "k", remoteRef: "r", sizeBytes: 1024 })
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValue(PNG_B64)
    const e = makeEvent([image()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect((e.segments[0] as { dataBase64?: string }).dataBase64).toBe(PNG_B64)
  })
})

describe("enrichInboundMedia — a picture sent as a document", () => {
  beforeEach(() => __resetInboundMediaOverCapMemo())

  const imageFile = (): MessageSegment => ({
    type: "file",
    url: "https://cdn.example.com/shot",
    name: "screenshot.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 10,
  })

  it("inlines the bytes for the OCR pass instead of skipping it", async () => {
    // Telegram's "send as file" path — the standard way to send a screenshot
    // you want read accurately. `jpg` is not an extractable document
    // extension, so it used to be dropped before any download.
    const h = harness()
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValue(JPEG_B64)
    const e = makeEvent([imageFile()])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(e.segments[0]).toMatchObject({
      type: "file",
      dataBase64: JPEG_B64,
      mimeType: "image/jpeg",
    })
    // Not the document extractor — there is no text in a JPEG.
    expect(mockProcessDoc).not.toHaveBeenCalled()
  })

  it("preserves archive originals in cache without reading inline bytes or running OCR", async () => {
    const h = harness()
    h.fetchAttachment.mockResolvedValue({ cacheKey: "archive-key", remoteRef: "r", sizeBytes: 512 })
    const e = makeEvent([
      {
        type: "file",
        url: "https://cdn.example.com/blob",
        name: "archive.zip",
        mimeType: "application/zip",
        sizeBytes: 512,
      },
    ])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(h.fetchAttachment).toHaveBeenCalledTimes(1)
    expect(h.readAttachment).not.toHaveBeenCalled()
    expect(mockProcessDoc).not.toHaveBeenCalled()
    expect(listInboundOriginalRefs(e)).toEqual([
      expect.objectContaining({
        cacheKey: "archive-key",
        name: "archive.zip",
        mimeType: "application/zip",
        sizeBytes: 512,
      }),
    ])
  })

  it("keeps InboundOriginalRef for an over-cap extractable xlsx file on first fetch and redelivery", async () => {
    const extractDocText = jest.fn()
    const h = harness()
    h.readAttachment.mockResolvedValue(null)
    h.fetchAttachment.mockResolvedValue({
      cacheKey: "big-xlsx-key",
      remoteRef: "r",
      sizeBytes: 12 * 1024 * 1024,
    })
    const xlsxSeg: MessageSegment = {
      type: "file",
      url: "https://cdn.example.com/big.xlsx",
      name: "big.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sizeBytes: 12 * 1024 * 1024,
    }

    const first = makeEvent([xlsxSeg])
    await enrichInboundMedia(first, h.plan, { ...h.deps, extractDocText })
    expect(extractDocText).not.toHaveBeenCalled()
    expect(listInboundOriginalRefs(first)).toEqual([
      expect.objectContaining({
        cacheKey: "big-xlsx-key",
        name: "big.xlsx",
        sizeBytes: 12 * 1024 * 1024,
      }),
    ])

    const second = makeEvent([{ ...xlsxSeg }])
    await enrichInboundMedia(second, h.plan, { ...h.deps, extractDocText })
    expect(h.fetchAttachment).toHaveBeenCalledTimes(1)
    expect(listInboundOriginalRefs(second)).toEqual([
      expect.objectContaining({
        cacheKey: "big-xlsx-key",
        name: "big.xlsx",
        sizeBytes: 12 * 1024 * 1024,
      }),
    ])
  })

  it("caches and inlines voice bytes when plan.voice is configured and transcript is absent (PG6)", async () => {
    const h = harness({
      voice: {
        ref: (seg) => (seg.url ? stableMediaRef("voice", seg.url) : undefined),
        source: (seg) => ({ url: seg.url, mimeType: "audio/ogg" }),
      },
    })
    h.readAttachment.mockResolvedValueOnce(null).mockResolvedValue("T2dnUw==")
    const e = makeEvent([{ type: "voice", url: "https://cdn.example.com/v1.ogg" }])

    await enrichInboundMedia(e, h.plan, h.deps)

    expect(e.segments[0]).toMatchObject({
      type: "voice",
      dataBase64: "T2dnUw==",
      mimeType: "audio/ogg",
    })
  })

  it("records extractionError on over-cap or failed image/file/voice fetches instead of silent placeholders (A13)", async () => {
    __resetInboundMediaOverCapMemo()
    const h = harness({
      voice: {
        ref: (seg) => (seg.url ? stableMediaRef("voice", seg.url) : undefined),
        source: (seg) => ({ url: seg.url, mimeType: "audio/ogg" }),
      },
    })
    h.fetchAttachment
      .mockResolvedValueOnce({ cacheKey: "k1", remoteRef: "r1", sizeBytes: 10 * 1024 * 1024 })
      .mockRejectedValueOnce(new Error("HTTP 403 forbidden"))
    const imgSeg = image("https://cdn.example.com/huge.png")
    const voiceSeg: MessageSegment = { type: "voice", url: "https://cdn.example.com/denied.ogg" }
    const e = makeEvent([imgSeg, voiceSeg])

    await enrichInboundMedia(e, h.plan, { ...h.deps, maxInlineBytes: 5 * 1024 * 1024 })

    expect((e.segments[0] as { extractionError?: string }).extractionError).toContain("5 MB")
    expect((e.segments[1] as { extractionError?: string }).extractionError).toContain("403")
  })
})

describe("database ownership of inbound media", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(async () => {
    await restoreDb()
    __resetInboundMediaOverCapMemo()
  })
  afterEach(() => {
    clearAccountDatabaseSelection()
    __resetInboundMediaOverCapMemo()
  })

  it("reclaims a cache hit after a crash before index registration without redownloading it", async () => {
    const h = harness()
    const ref = "test:/a.png"
    const key = await computeCacheKey("ad-1", ref)
    const entry = {
      cacheScope: activeDatabaseName(),
      cacheKey: key,
      sizeBytes: 1,
      createdAt: 314,
      lastAccessedAt: 380,
      diskBytes: 184,
    }
    const calls: string[] = []
    const invoker = async (cmd: string) => {
      calls.push(cmd)
      if (cmd === "connectors_attachment_read") return "AQ=="
      if (cmd === "connectors_attachment_list") return [entry]
      throw new Error(cmd)
    }
    const prev = setConnectorCommandInvoker(invoker as never)
    try {
      await getDb().connectorCleanupJobs.put({
        id: key,
        adapterId: "",
        reason: "orphaned",
        attempts: 1,
        createdAt: 325,
        nextAttemptAt: 900,
      })
      for (let i = 0; i < 2; i++) {
        const event = makeEvent([image()])
        await enrichInboundMedia(event, h.plan)
        expect(event.segments[0]).toMatchObject({ dataBase64: "AQ==" })
        expect(await getDb().connectorAttachments.get("ad-1:" + ref)).toMatchObject({
          cacheKey: key,
          sizeBytes: 1,
          fetchedAt: 314,
          lastAccessedAt: 380,
        })
      }
      expect(h.source).not.toHaveBeenCalled()
      expect(calls).toEqual([
        "connectors_attachment_read",
        "connectors_attachment_list",
        "connectors_attachment_read",
      ])
      expect(await getDb().connectorCleanupJobs.count()).toBe(0)
      expect((await reconcileOrphanedAttachments()).deleted).toEqual([])
    } finally {
      setConnectorCommandInvoker(prev)
    }
  })

  it("does not retry an indexed fetch through an unindexed command in the next account", async () => {
    const h = harness()
    const invoker = jest.fn(async (cmd: string) => {
      if (cmd === "connectors_attachment_read") return null
      if (cmd === "connectors_attachment_fetch") {
        activateAccountDatabase("next-account")
        return {
          cacheKey: "a".repeat(64),
          remoteRef: "test:/a.png",
          sizeBytes: 1,
          createdAt: 1,
          lastAccessedAt: 1,
          cached: false,
        }
      }
      throw new Error(cmd)
    })
    const prev = setConnectorCommandInvoker(invoker as never)
    try {
      const e = makeEvent([
        image(),
        image("https://cdn.example.com/b.png"),
        { type: "text", text: "keep" },
      ])
      await enrichInboundMedia(e, h.plan)
      expect(invoker.mock.calls.map(([name]) => name)).toEqual([
        "connectors_attachment_read",
        "connectors_attachment_fetch",
      ])
      expect(e.segments[2]).toEqual({ type: "text", text: "keep" })
      expect(e.segments[0]).not.toHaveProperty("extractionError")
    } finally {
      setConnectorCommandInvoker(prev)
    }
  })

  it.each(["evicted", "expired", "refetched"] as const)(
    "fetches again after an over-cap attachment is %s",
    async (reason) => {
      const h = harness()
      const key = "b".repeat(64)
      let fetches = 0
      const invoker = jest.fn(async (cmd: string) => {
        if (cmd === "connectors_attachment_read") return fetches < 2 ? null : "AQ=="
        if (cmd === "connectors_attachment_fetch") {
          fetches++
          return {
            cacheKey: key,
            remoteRef: "test:/a.png",
            sizeBytes: fetches === 1 ? 12 : 1,
            createdAt: 1,
            lastAccessedAt: 1,
            cached: false,
            expiresAt: Date.now() + 60000,
          }
        }
        if (cmd === "connectors_attachment_enforce_budget")
          return { deleted: [], failed: [], freedBytes: 0 }
        throw new Error(cmd)
      })
      const prev = setConnectorCommandInvoker(invoker as never)
      try {
        const enrich = async () => {
          const e = makeEvent([image()])
          await enrichInboundMedia(e, h.plan, { maxInlineBytes: 8 })
          return e.segments[0]
        }
        await enrich()
        await enrich()
        expect(h.source).toHaveBeenCalledTimes(1)
        const table = getDb().connectorAttachments
        const row = await table.where("cacheKey").equals(key).first()
        expect(row?.sizeBytes).toBe(12)
        if (reason === "evicted") await table.delete(row!.id)
        if (reason === "expired") await table.update(row!.id, { expiresAt: Date.now() - 1 })
        if (reason === "refetched") await table.update(row!.id, { sizeBytes: 1, fetchedAt: 2 })
        expect(await enrich()).toMatchObject({ dataBase64: "AQ==" })
        expect(h.source).toHaveBeenCalledTimes(2)
      } finally {
        setConnectorCommandInvoker(prev)
      }
    }
  )

  it("does not reuse a size decision for the same remote ref in another database", async () => {
    const h = harness()
    h.fetchAttachment.mockResolvedValue({ cacheKey: "a", sizeBytes: 12 })
    await enrichInboundMedia(makeEvent([image()]), h.plan, { ...h.deps, maxInlineBytes: 8 })
    activateAccountDatabase("next-account")
    h.readAttachment.mockResolvedValue("AQ==")
    const e = makeEvent([image()])
    await enrichInboundMedia(e, h.plan, { ...h.deps, maxInlineBytes: 8 })
    expect(e.segments[0]).toMatchObject({ dataBase64: "AQ==" })
  })

  it.each(["read", "source", "fetch"] as const)(
    "quits after a database change during %s even on return to the same account",
    async (phase) => {
      const h = harness()
      const switchBack = () => {
        activateAccountDatabase("next-account")
        clearAccountDatabaseSelection()
      }
      if (phase === "read")
        h.readAttachment.mockImplementationOnce(async () => {
          switchBack()
          return "AQ=="
        })
      if (phase === "source")
        h.source.mockImplementationOnce(async () => {
          switchBack()
          return { url: "https://cdn.example.com/a.png" }
        })
      if (phase === "fetch")
        h.fetchAttachment.mockImplementationOnce(async () => {
          switchBack()
          return { cacheKey: "a", sizeBytes: 1 }
        })
      const e = makeEvent([image(), image("https://cdn.example.com/b.png")])
      await enrichInboundMedia(e, h.plan, h.deps)
      expect(h.readAttachment).toHaveBeenCalledTimes(1)
      expect(h.fetchAttachment).toHaveBeenCalledTimes(phase === "fetch" ? 1 : 0)
      expect(e.segments[0]).not.toHaveProperty("dataBase64")
    }
  )
})
