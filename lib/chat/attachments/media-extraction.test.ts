import {
  attachmentTranscriptionSupport,
  isTranscriptionOnlyModel,
  processAttachmentMedia,
  restoreDerivedAttachment,
  type AttachmentMediaDeps,
} from "./media-extraction"
import type { ExtractedAttachment } from "./dispatch"
import {
  buildProviderOperationProfile,
  transcriptionSupport,
} from "@cognia/provider-core/operations/capability-matrix"
import { BUILT_IN_TRANSCRIPTION_MODELS } from "@cognia/provider-types/transcription-models"
import { estimateFallbackTokens } from "@/lib/ai/tokens/fallback-estimator"

const mockExecute = jest.fn()
jest.mock("@/lib/ai/operations", () => ({
  getProviderOperationExecutor: () => ({ execute: mockExecute }),
}))

jest.mock("./video/ffmpeg-source", () => ({
  canUseLocalFfmpeg: () => false,
  openFfmpegVideoSource: jest.fn(),
}))

const options = { method: "transcribe" as const, providerId: "configured", modelId: "transcriber" }
const source = (): ExtractedAttachment => ({
  kind: "audio",
  block: null,
  tokens: 0,
  original: new Blob(["audio"], { type: "audio/wav" }),
  extractedContent: {
    attachmentId: "a",
    contentHash: "a".repeat(64),
    status: "partial",
    segments: [],
    processor: { id: "source", version: "1" },
  },
})
const videoPayload = (): NonNullable<ExtractedAttachment["video"]> => ({
  sampled: {
    blocks: [],
    tokens: 0,
    info: {
      groupId: "a",
      filename: "clip.mp4",
      sourceMediaType: "video/mp4",
      kind: "video",
      durationSec: 10,
      width: 640,
      height: 360,
      delivery: "frames",
      strategy: "uniform",
      range: null,
      frameTimes: [],
      engine: "ffmpeg",
    },
  },
  native: null,
  poster: { mediaType: "image/jpeg", base64: "YQ==", width: 1, height: 1 },
})
const recordUsage = jest.fn(async () => null)
const deps = (output: unknown): AttachmentMediaDeps => ({
  executor: { execute: jest.fn().mockResolvedValue({ ok: true, output }) },
  canUseFfmpeg: () => false,
  openVideo: jest.fn(),
  recordUsage,
})

beforeEach(() => recordUsage.mockClear())

it("books each paid transcription at an unknown price, naming who served it (F30)", async () => {
  await processAttachmentMedia(
    source(),
    "meeting.wav",
    options,
    deps({ text: "We chose B", segments: [{ text: "We chose B", start: 2, end: 6 }] })
  )
  expect(recordUsage).toHaveBeenCalledTimes(1)
  expect(recordUsage).toHaveBeenCalledWith({
    surface: "chat",
    operationId: expect.stringMatching(/^attachment:/),
    scopeId: "attachments",
    // Billed per audio minute, a unit the ledger has no field for yet.
    usage: {
      providerId: "configured",
      model: "transcriber",
      costUsd: 0,
      costSource: "unknown",
      costKnown: false,
    },
    allowEmpty: true,
  })
})

it("does not duplicate a description billed by the language operation", async () => {
  const attachment = {
    ...source(),
    kind: "image" as const,
    block: {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png", data: "YQ==" },
    },
  }
  await processAttachmentMedia(
    attachment,
    "chart.png",
    { method: "describe", providerId: "anthropic", modelId: "claude-sonnet-4-5" },
    deps({ text: "A chart", ledgered: true, usage: { inputTokens: 1200, outputTokens: 80 } })
  )
  expect(recordUsage).not.toHaveBeenCalled()
})

it("books a description's reported tokens, for the ledger to price (F30)", async () => {
  const attachment = {
    ...source(),
    kind: "image" as const,
    block: {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png", data: "YQ==" },
    },
  }
  await processAttachmentMedia(
    attachment,
    "chart.png",
    { method: "describe", providerId: "anthropic", modelId: "claude-sonnet-4-5" },
    deps({ text: "A chart", usage: { inputTokens: 1200, outputTokens: 80 } })
  )
  expect(recordUsage).toHaveBeenCalledWith(
    expect.objectContaining({
      usage: {
        providerId: "anthropic",
        model: "claude-sonnet-4-5",
        inputTokens: 1200,
        outputTokens: 80,
      },
    })
  )
  expect(recordUsage.mock.calls[0]).not.toContainEqual(
    expect.objectContaining({ allowEmpty: true })
  )
})

it("books nothing for a call the provider refused", async () => {
  const services: AttachmentMediaDeps = {
    executor: {
      execute: jest.fn().mockResolvedValue({
        ok: false,
        availability: "unavailable",
        failure: { code: "network" },
      }),
    } as never,
    canUseFfmpeg: () => false,
    openVideo: jest.fn(),
    recordUsage,
  }
  await processAttachmentMedia(source(), "a.wav", options, services).catch(() => undefined)
  expect(recordUsage).not.toHaveBeenCalled()
})

it("transcribes through the operation boundary and retains source timestamps", async () => {
  const services = deps({
    text: "We chose B",
    segments: [{ text: "We chose B", start: 2, end: 6 }],
  })
  const result = await processAttachmentMedia(source(), "meeting.wav", options, services)
  expect(result.extractedContent?.segments[0]).toMatchObject({
    derivation: "transcription",
    locator: { type: "time", startSec: 2, endSec: 6 },
  })
  expect(result.block).toMatchObject({ type: "text" })
  expect(services.executor.execute).toHaveBeenCalledWith(
    expect.objectContaining({
      operationId: "transcription.create",
      providerId: "configured",
      input: expect.objectContaining({ model: "transcriber" }),
    }),
    expect.objectContaining({ signal: expect.anything() })
  )
})

it("refuses invalid timestamps instead of fabricating evidence", async () => {
  const result = await processAttachmentMedia(
    source(),
    "a.wav",
    options,
    deps({ text: "hello", segments: [{ text: "hello", start: 8, end: 2 }] })
  )
  expect(result.extractedContent?.status).toBe("failed")
  expect(result.block).toBeNull()
})

it("does not call a provider without an explicit model", async () => {
  const services = deps({ text: "hello" })
  await expect(
    processAttachmentMedia(source(), "a.wav", { ...options, modelId: "" }, services)
  ).rejects.toThrow("attachment_model_required")
  expect(services.executor.execute).not.toHaveBeenCalled()
})

it("answers transcription support from the provider capability matrix", () => {
  expect(attachmentTranscriptionSupport).toBe(transcriptionSupport)
  // Language-only vendors have no transcription endpoint (ADR-0163).
  expect(attachmentTranscriptionSupport("anthropic")).toBe("unsupported")
  expect(attachmentTranscriptionSupport("deepseek")).toBe("unsupported")
  expect(attachmentTranscriptionSupport("openai")).toBe("supported")
  expect(attachmentTranscriptionSupport("groq")).toBe("supported")
  // A custom deployment cannot be known statically; the run answers for it.
  expect(attachmentTranscriptionSupport("custom:my-gateway")).toBe("unknown")
  expect(attachmentTranscriptionSupport("")).toBe("unknown")
})

it("answers for the model on a provider whose transcription models are listed", () => {
  // OpenAI transcribes, but not with a chat model.
  expect(attachmentTranscriptionSupport("openai", "gpt-transcribe")).toBe("supported")
  expect(attachmentTranscriptionSupport("openai", "whisper-1")).toBe("supported")
  expect(attachmentTranscriptionSupport("openai", "gpt-5.6")).toBe("unsupported")
  expect(attachmentTranscriptionSupport("groq", "openai/gpt-oss-120b")).toBe("unsupported")
  // The file picker follows the wired adapter and its supported model IDs.
  for (const [provider, model] of [
    ["togetherai", "openai/whisper-large-v3"],
    ["qwen", "qwen3-asr-flash"],
    ["deepinfra", "nvidia/NVIDIA-Nemotron-3.5-Transcribe-30B-A4B"],
  ]) {
    expect(attachmentTranscriptionSupport(provider)).toBe("supported")
    expect(attachmentTranscriptionSupport(provider, model)).toBe("supported")
    expect(attachmentTranscriptionSupport(provider, "chat-only")).toBe("unsupported")
  }
  expect(attachmentTranscriptionSupport("fireworks")).toBe("unsupported")
  // A deployment that names its own models stays open to any of them.
  expect(attachmentTranscriptionSupport("azure", "my-whisper-deployment")).toBe("supported")
  expect(attachmentTranscriptionSupport("custom:my-gateway", "anything")).toBe("unknown")
})

it("lists transcription models only for providers the capability matrix lets transcribe", () => {
  for (const providerId of Object.keys(BUILT_IN_TRANSCRIPTION_MODELS)) {
    const cell = buildProviderOperationProfile({ providerId }).cells.find(
      (candidate) => candidate.operationId === "transcription.create"
    )
    expect([providerId, cell?.support]).not.toEqual([providerId, "unsupported"])
    expect(cell).toBeDefined()
  }
})

it("refuses to transcribe with a model that cannot, on a provider that can", async () => {
  const services = deps({ text: "hello" })
  await expect(
    processAttachmentMedia(
      source(),
      "a.wav",
      { method: "transcribe", providerId: "openai", modelId: "gpt-5.6" },
      services
    )
  ).rejects.toThrow("attachment_transcription_unsupported")
  expect(services.executor.execute).not.toHaveBeenCalled()
})

it("refuses to transcribe through a provider without a transcription endpoint", async () => {
  const services = deps({ text: "hello" })
  await expect(
    processAttachmentMedia(
      source(),
      "a.wav",
      { method: "transcribe", providerId: "anthropic", modelId: "claude-sonnet-4-5" },
      services
    )
  ).rejects.toThrow("attachment_transcription_unsupported")
  expect(services.executor.execute).not.toHaveBeenCalled()
})

it("refuses to describe frames with a model that only transcribes", async () => {
  const services = deps({ text: "hello" })
  await expect(
    processAttachmentMedia(
      { ...source(), kind: "image" as const },
      "a.png",
      { method: "describe", providerId: "openai", modelId: "whisper-1" },
      services
    )
  ).rejects.toThrow("attachment_describe_unsupported")
  expect(services.executor.execute).not.toHaveBeenCalled()
  expect(isTranscriptionOnlyModel("openai", "gpt-5.6")).toBe(false)
  expect(isTranscriptionOnlyModel("azure", "whisper-1")).toBe(false)
})

it("still describes images through a language-only provider", async () => {
  const attachment = {
    ...source(),
    kind: "image" as const,
    block: {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png", data: "YQ==" },
    },
  }
  const services = deps({ text: "A chart" })
  await processAttachmentMedia(
    attachment,
    "chart.png",
    { method: "describe", providerId: "anthropic", modelId: "claude-sonnet-4-5" },
    services
  )
  expect(services.executor.execute).toHaveBeenCalled()
})

it("cancels before any provider work", async () => {
  const controller = new AbortController()
  controller.abort()
  const services = deps({ text: "hello" })
  await expect(
    processAttachmentMedia(source(), "a.wav", { ...options, signal: controller.signal }, services)
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(services.executor.execute).not.toHaveBeenCalled()
})

it("marks vision output as derived and partial when output is limited", async () => {
  const attachment = {
    ...source(),
    kind: "image" as const,
    block: {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png", data: "YQ==" },
    },
  }
  const result = await processAttachmentMedia(
    attachment,
    "chart.png",
    { ...options, method: "describe" },
    deps({ text: "Two labeled bars", finishReason: "length" })
  )
  expect(result.extractedContent?.segments[0]).toMatchObject({
    derivation: "description",
    locator: { type: "image" },
  })
  expect(result.extractedContent?.status).toBe("partial")
  expect(result.extractedContent?.issues).toContain("description-output-limited:0")
})

it("catches cancellation while resolving the operation executor", async () => {
  const controller = new AbortController()
  const pending = processAttachmentMedia(source(), "a.wav", {
    ...options,
    signal: controller.signal,
  })
  controller.abort()
  const result = await pending
  expect(result.extractedContent?.status).toBe("cancelled")
  expect(mockExecute).not.toHaveBeenCalled()
})

it("retains successful source evidence after a failed retry and keeps unrelated coverage issues", async () => {
  const attachment = source()
  attachment.extractedContent!.segments = [
    {
      id: "transcription-0",
      text: "Existing transcript",
      derivation: "transcription",
      locator: { type: "time", startSec: 0, endSec: 5 },
    },
  ]
  attachment.extractedContent!.issues = [
    "transcription-required",
    "audio-not-transcribed",
    "visual-content-not-indexed",
  ]
  const services = deps({})
  jest.mocked(services.executor.execute).mockRejectedValue(new Error("provider unavailable"))
  const failed = await processAttachmentMedia(attachment, "a.wav", options, services)
  expect(failed.extractedContent?.segments).toEqual(attachment.extractedContent!.segments)
  expect(failed.extractedContent?.status).toBe("partial")
  expect(failed.extractedContent?.issues).toContain("transcription-required")
  const success = await processAttachmentMedia(
    attachment,
    "a.wav",
    options,
    deps({ text: "Updated transcript" })
  )
  expect(success.extractedContent?.issues).toEqual(["visual-content-not-indexed"])
})

it("preserves non-text token costs when replacing derived image and video text", () => {
  const attachment = source()
  const extractedContent = {
    ...attachment.extractedContent!,
    segments: [
      {
        id: "d",
        text: "A chart",
        derivation: "description" as const,
        locator: { type: "image" as const },
      },
    ],
  }
  const image = restoreDerivedAttachment(
    { ...attachment, kind: "image", tokens: 1500, ocr: { text: "previous", tokens: 10 } },
    extractedContent,
    "chart.png"
  )
  expect(image.tokens).toBe(1490 + image.ocr!.tokens)
  const oldText = "Derived previous text"
  const video = restoreDerivedAttachment(
    {
      ...attachment,
      kind: "video",
      video: {
        ...videoPayload(),
        sampled: {
          ...videoPayload().sampled,
          tokens: 2000,
          blocks: [{ type: "text", text: oldText }],
        },
      },
    },
    extractedContent,
    "clip.mp4"
  )
  const updatedText = video.video!.sampled.blocks.find((block) => block.type === "text")!
  expect(video.video!.sampled.tokens).toBe(
    2000 -
      estimateFallbackTokens(oldText) +
      estimateFallbackTokens((updatedText as { text: string }).text)
  )
})

it("retains completed transcripts when local source cleanup fails", async () => {
  const attachment: ExtractedAttachment = {
    ...source(),
    kind: "video" as const,
    original: new Blob([new Uint8Array(11 * 1024 * 1024)]),
    video: videoPayload(),
  }
  const services = deps({ text: "Completed transcript" })
  services.canUseFfmpeg = () => true
  services.openVideo = jest.fn().mockResolvedValue({
    info: { durationSec: 10 },
    readAudio: async () => ({ bytes: new Uint8Array([1]), mediaType: "audio/wav" }),
    readNative: jest.fn(),
    close: async () => {
      throw new Error("cleanup failed")
    },
  })
  const result = await processAttachmentMedia(attachment, "clip.mp4", options, services)
  expect(result.extractedContent?.segments[0]?.text).toBe("Completed transcript")
  expect(result.extractedContent?.issues).toContain("media-source-cleanup-failed")
})

describe("A02 video transcription trim range, audio-only extraction, and range cache isolation", () => {
  it("encodes browser-decoded tracks as 16 kHz mono PCM16 for transcription", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "AudioContext")
    class AudioContext {
      async decodeAudioData() {
        return {
          duration: 3 / 16_000,
          length: 3,
          sampleRate: 16_000,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array([-1, 0.1, 1]),
        }
      }
      async close() {}
    }
    Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: AudioContext })
    try {
      const services = deps({ text: "words" })
      const video = { ...source(), kind: "video" as const, video: videoPayload() }
      await processAttachmentMedia(video, "clip.mp4", options, services)
      const call = (services.executor.execute as jest.Mock).mock.calls[0][0]
      const { bytes, mimeType } = call.input.audio
      expect(mimeType).toBe("audio/wav")
      const view = new DataView(bytes.buffer)
      expect(view.getUint16(22, true)).toBe(1)
      expect(view.getUint32(24, true)).toBe(16_000)
      expect(Array.from(bytes.slice(44))).toEqual([0, 128, 205, 12, 255, 127])
    } finally {
      if (original) Object.defineProperty(globalThis, "AudioContext", original)
      else Reflect.deleteProperty(globalThis, "AudioContext")
    }
  })

  it("extracts only trimmed audio-only slices (never raw MP4) and rejects out-of-range timestamps", async () => {
    const trimmedVideo = videoPayload()
    trimmedVideo.sampled.info.durationSec = 120
    trimmedVideo.sampled.info.range = { startSec: 0, endSec: 5 }
    const attachment: ExtractedAttachment = {
      ...source(),
      kind: "video",
      original: new Blob([new Uint8Array([0x00, 0x00, 0x00, 0x18])], { type: "video/mp4" }),
      video: trimmedVideo,
    }
    const readAudio = jest.fn(async () => ({
      bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      mediaType: "audio/wav",
    }))
    const readNative = jest.fn()
    const services: AttachmentMediaDeps = {
      executor: {
        execute: jest.fn().mockResolvedValue({
          ok: true,
          output: { text: "late", segments: [{ start: 90, end: 95, text: "out of range" }] },
        }),
      },
      canUseFfmpeg: () => true,
      openVideo: jest.fn().mockResolvedValue({
        info: { durationSec: 120 },
        readAudio,
        readNative,
        close: async () => {},
      }),
      recordUsage,
    }
    const rejected = await processAttachmentMedia(attachment, "clip.mp4", options, services)
    expect(readAudio).toHaveBeenCalledWith({ startSec: 0, endSec: 5 }, expect.any(AbortSignal))
    expect(readNative).not.toHaveBeenCalled()
    expect(services.executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          model: "transcriber",
          audio: { bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]), mimeType: "audio/wav" },
        },
      }),
      expect.anything()
    )
    expect(rejected.extractedContent?.segments).toHaveLength(0)
    expect(rejected.extractedContent?.issues).toContain(
      "attachment_invalid_transcription_timestamps"
    )
  })

  it("chunks large trimmed videos only across the selected trim window instead of from 0", async () => {
    const trimmedVideo = videoPayload()
    trimmedVideo.sampled.info.durationSec = 180
    trimmedVideo.sampled.info.range = { startSec: 60, endSec: 95 }
    const attachment: ExtractedAttachment = {
      ...source(),
      kind: "video",
      original: new Blob([new Uint8Array(11 * 1024 * 1024)], { type: "video/mp4" }),
      video: trimmedVideo,
    }
    const ranges: Array<{ startSec: number; endSec: number }> = []
    const services: AttachmentMediaDeps = {
      executor: {
        execute: jest.fn().mockResolvedValue({
          ok: true,
          output: { text: "chunk", segments: [{ start: 1, end: 2, text: "hi" }] },
        }),
      },
      canUseFfmpeg: () => true,
      openVideo: jest.fn().mockResolvedValue({
        info: { durationSec: 180 },
        readAudio: async (range: { startSec: number; endSec: number }) => {
          ranges.push(range)
          return { bytes: new Uint8Array([1, 2, 3, 4]), mediaType: "audio/wav" }
        },
        readNative: jest.fn(),
        close: async () => {},
      }),
      recordUsage,
    }
    const result = await processAttachmentMedia(attachment, "clip.mp4", options, services)
    expect(ranges).toEqual([
      { startSec: 60, endSec: 90 },
      { startSec: 90, endSec: 95 },
    ])
    expect(result.extractedContent?.segments.map((s) => s.locator)).toEqual([
      { type: "time", startSec: 61, endSec: 62 },
      { type: "time", startSec: 91, endSec: 92 },
    ])
  })

  it("uses browser audio extraction for small trimmed videos without ffmpeg and never sends raw MP4", async () => {
    const trimmedVideo = videoPayload()
    trimmedVideo.sampled.info.durationSec = 40
    trimmedVideo.sampled.info.range = { startSec: 10, endSec: 15 }
    const attachment: ExtractedAttachment = {
      ...source(),
      kind: "video",
      original: new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" }),
      video: trimmedVideo,
    }
    const extractAudio = jest.fn(async () => ({
      bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      mediaType: "audio/wav",
    }))
    const services: AttachmentMediaDeps = {
      executor: {
        execute: jest.fn().mockResolvedValue({
          ok: true,
          output: {
            text: "trimmed words",
            segments: [{ start: 0.5, end: 2.5, text: "trimmed words" }],
          },
        }),
      },
      canUseFfmpeg: () => false,
      openVideo: jest.fn(),
      extractAudio,
      recordUsage,
    }
    const result = await processAttachmentMedia(attachment, "clip.mp4", options, services)
    expect(extractAudio).toHaveBeenCalledWith(
      attachment.original,
      { startSec: 10, endSec: 15 },
      expect.any(AbortSignal)
    )
    expect(result.extractedContent?.segments[0]?.locator).toEqual({
      type: "time",
      startSec: 10.5,
      endSec: 12.5,
    })
  })

  it("does not reuse cached derived text when a video is re-trimmed to a different range", () => {
    const v1 = videoPayload()
    v1.sampled.info.range = { startSec: 0, endSec: 5 }
    const v2 = videoPayload()
    v2.sampled.info.range = { startSec: 10, endSec: 15 }
    const cached = {
      ...source().extractedContent!,
      segments: [
        {
          id: "transcription-0-0",
          text: "First five seconds",
          derivation: "transcription" as const,
          locator: { type: "time" as const, startSec: 1, endSec: 4 },
        },
      ],
      issues: ["video-visual-sampling", "video-range:0-5"],
    }
    const restoredSame = restoreDerivedAttachment(
      { ...source(), kind: "video", video: v1 },
      cached,
      "clip.mp4"
    )
    expect(restoredSame.text).toContain("First five seconds")

    const restoredDifferent = restoreDerivedAttachment(
      { ...source(), kind: "video", video: v2 },
      cached,
      "clip.mp4"
    )
    expect(restoredDifferent.text).toBeUndefined()
    expect(restoredDifferent.extractedContent?.segments).toEqual([])
  })

  it("clamps slight provider timestamp slack within trim bounds so paid transcripts are not dropped (A02)", async () => {
    const trimmedVideo = videoPayload()
    trimmedVideo.sampled.info.durationSec = 30
    trimmedVideo.sampled.info.range = { startSec: 0, endSec: 5 }
    const attachment: ExtractedAttachment = {
      ...source(),
      kind: "video",
      original: new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" }),
      video: trimmedVideo,
    }
    const services: AttachmentMediaDeps = {
      executor: {
        execute: jest.fn().mockResolvedValue({
          ok: true,
          output: { text: "edge", segments: [{ start: 4.0, end: 5.6, text: "edge word" }] },
        }),
      },
      canUseFfmpeg: () => false,
      openVideo: jest.fn(),
      extractAudio: jest.fn(async () => ({
        bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
        mediaType: "audio/wav",
      })),
      recordUsage,
    }
    const result = await processAttachmentMedia(attachment, "clip.mp4", options, services)
    expect(result.extractedContent?.segments).toHaveLength(1)
    expect(result.extractedContent?.segments[0]?.locator).toEqual({
      type: "time",
      startSec: 4,
      endSec: 5,
    })
    expect(result.text).toContain("edge word")
  })
})

describe("A08 derivation provenance and actual model metering", () => {
  it("preserves prior processor attribution when a failed transcription yields no new segments", async () => {
    const attachment = source()
    attachment.extractedContent = {
      ...attachment.extractedContent!,
      processor: { id: "anthropic/claude-sonnet-4-5", version: "media-v1" },
      segments: [
        {
          id: "description-0",
          text: "Existing description",
          derivation: "description",
          locator: { type: "image" },
        },
      ],
    }
    const services = deps({ text: "   " }) // empty transcript -> 0 new segments
    const result = await processAttachmentMedia(attachment, "a.wav", options, services)
    expect(result.extractedContent?.segments).toHaveLength(1)
    expect(result.extractedContent?.processor).toEqual({
      id: "anthropic/claude-sonnet-4-5",
      version: "media-v1",
    })

    // Re-transcribing an already-transcribed attachment with empty output must also keep prior segments.
    const existingTranscript = source()
    existingTranscript.extractedContent = {
      ...existingTranscript.extractedContent!,
      segments: [
        {
          id: "transcription-0",
          text: "Previous transcript",
          derivation: "transcription",
          locator: { type: "time", startSec: 0, endSec: 4 },
        },
      ],
    }
    const emptyRetry = await processAttachmentMedia(existingTranscript, "a.wav", options, services)
    expect(emptyRetry.extractedContent?.segments).toHaveLength(1)
    expect(emptyRetry.extractedContent?.segments[0]?.text).toBe("Previous transcript")
  })

  it("meters description usage under the provider's actual returned model when it differs from requested", async () => {
    const attachment: ExtractedAttachment = {
      ...source(),
      kind: "image",
      block: {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "YQ==" },
      },
    }
    const result = await processAttachmentMedia(
      attachment,
      "chart.png",
      { method: "describe", providerId: "anthropic", modelId: "claude-sonnet-alias" },
      deps({
        model: "claude-sonnet-4-5-20250929",
        text: "A chart",
        usage: { inputTokens: 800, outputTokens: 50 },
      })
    )
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: {
          providerId: "anthropic",
          model: "claude-sonnet-4-5-20250929",
          inputTokens: 800,
          outputTokens: 50,
        },
      })
    )
    expect(result.extractedContent?.processor.id).toBe("anthropic/claude-sonnet-4-5-20250929")
  })
})
