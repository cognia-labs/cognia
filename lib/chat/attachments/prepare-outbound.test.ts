const preprocessMotionAttachment = jest.fn()
jest.mock("./video/preprocess", () => ({
  preprocessMotionAttachment: (...args: unknown[]) => preprocessMotionAttachment(...args),
}))
const hashSessionAssetSource = jest.fn(async (_blob: Blob) => "source-hash")
jest.mock("@/lib/db/session-assets", () => ({
  hashSessionAssetSource: (blob: Blob) => hashSessionAssetSource(blob),
}))
const downscaleImage = jest.fn()
jest.mock("@/lib/utils/image-bytes", () => ({
  ...jest.requireActual("@/lib/utils/image-bytes"),
  downscaleImage: (...args: unknown[]) => downscaleImage(...args),
}))

import { buildSendContent } from "./send-content"
import { prepareOutboundAttachment, videoRejectReason } from "./prepare-outbound"
import { VideoPreprocessError } from "./video/frame-source"

const prepare = (file: File, extra: object = {}) =>
  prepareOutboundAttachment({ id: "u1", file, signal: new AbortController().signal, ...extra })

const image = { mediaType: "image/jpeg", base64: "AAAA", bytes: 3, width: 1, height: 1 }
const motion = {
  kind: "motion",
  result: {
    engine: "browser",
    source: { mediaType: "video/mp4", kind: "video", durationSec: 4, width: 1, height: 1 },
    settings: { strategy: "uniform", range: null },
    sampled: {
      delivery: "storyboard",
      frames: [{ timeSec: 1, reason: "uniform" }],
      images: [image],
      description: "a clip",
      blocks: [
        { type: "text", text: "a clip" },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
      ],
      estimatedImageTokens: 1,
    },
    native: null,
    nativeFailure: null,
    nativeTrimSupported: false,
    poster: image,
  },
}

beforeEach(() => {
  jest.clearAllMocks()
  downscaleImage.mockImplementation(async (bytes: Uint8Array, mimeType: string) => ({
    bytes,
    mimeType,
  }))
})

describe("prepareOutboundAttachment", () => {
  it("extracts a document so the send does not parse it again", async () => {
    const result = await prepare(new File(["plain words"], "a.txt", { type: "text/plain" }))
    if (!result.ok) throw new Error(result.reason)
    const { submitted, extracted } = result.value
    expect(extracted.extractedContent?.attachmentId).toBe("u1")
    const built = await buildSendContent("read", [submitted], {
      precomputed: new Map([[submitted.id, extracted]]),
    })
    expect(built.rejected).toEqual([])
    expect(JSON.stringify(built.content)).toContain("plain words")
    expect(built.manifest[0]).toMatchObject({ filename: "a.txt", kind: "document" })
  })

  it("refuses what the composer refuses", async () => {
    const huge = new Uint8Array(10 * 1024 * 1024 + 1)
    for (const [file, reason] of [
      [new File(["x"], "memo.m4a", { type: "" }), "audio-unprocessed"],
      [new File(["x"], "tool.unknownkind"), "unsupported-type"],
      [new File([huge], "big.pdf", { type: "application/pdf" }), "file-too-large"],
      [new File(["   "], "blank.txt", { type: "text/plain" }), "empty"],
    ] as const) {
      await expect(prepare(file)).resolves.toEqual({ ok: false, reason })
    }
  })

  it("keeps the picked image, not the shrunk one, with the conversation", async () => {
    downscaleImage.mockImplementation(async () => ({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
    }))
    const original = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "a.png", {
      type: "image/png",
    })
    const result = await prepare(original)
    if (!result.ok) throw new Error(result.reason)
    expect(result.value.extracted.original).toBe(original)
    expect(result.value.extracted.extractedContent?.contentHash).toBe("source-hash")
  })

  it("samples a video, reporting progress", async () => {
    preprocessMotionAttachment.mockImplementation(async ({ onProgress }) => {
      onProgress(0.5)
      return motion
    })
    const onProgress = jest.fn()
    const clip = new File(["x"], "clip.mp4", { type: "video/mp4" })
    const result = await prepare(clip, { onProgress })
    if (!result.ok) throw new Error(result.reason)
    expect(onProgress).toHaveBeenCalledWith(0.5)
    expect(result.value.extracted).toMatchObject({
      kind: "video",
      original: clip,
      extractedContent: { contentHash: "source-hash", issues: expect.any(Array) },
    })
    const { submitted, extracted } = result.value
    const built = await buildSendContent("", [submitted], {
      precomputed: new Map([[submitted.id, extracted]]),
    })
    expect(built.content).toHaveLength(2)
  })

  it("sends a one-frame GIF as the picture it is", async () => {
    preprocessMotionAttachment.mockResolvedValue({ kind: "still-gif" })
    const result = await prepare(new File(["GIF89a"], "a.gif", { type: "image/gif" }))
    expect(result.ok && result.value.extracted.kind).toBe("image")
  })

  it("says why a video could not be sampled", async () => {
    const clip = new File(["x"], "clip.mp4", { type: "video/mp4" })
    preprocessMotionAttachment.mockRejectedValueOnce(new VideoPreprocessError("undecodable", "no"))
    await expect(prepare(clip)).resolves.toEqual({ ok: false, reason: "video-undecodable" })
    preprocessMotionAttachment.mockRejectedValueOnce(new Error("boom"))
    await expect(prepare(clip)).resolves.toEqual({ ok: false, reason: "parse-failed" })
    expect(videoRejectReason(new VideoPreprocessError("too-large", ""))).toBe("video-too-large")
  })

  it("rejects once aborted instead of reporting a refusal", async () => {
    const abort = new AbortController()
    abort.abort()
    await expect(
      prepare(new File(["x"], "a.txt", { type: "text/plain" }), { signal: abort.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
  })
})
