import type { MicCaptureOptions } from "@/lib/voice/live/capture"
import type { SpeechDictationRequest } from "@/types/modules/ports/speech"
import type { AppSettings } from "@cognia/agent-config-types"
import { dictationDestination } from "./dictation-upload"
import { startDictation } from "./dictation"

const mockDesktop = jest.fn()
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockDesktop() }))
const mockExecute = jest.fn()
const mockLoad = jest.fn()
const mockInfer = jest.fn()
const mockOpen = jest.fn()
const mockDispose = jest.fn()
const mockMeter = jest.fn()
const mockLoadVideo = jest.fn()
let capture: MicCaptureOptions
let rate: number
let selected: NonNullable<AppSettings["dictation"]>
let baseURL: string
function mockSettings() {
  return {
    dictation: selected,
    providerSettings: {
      openai: {
        providerId: "openai",
        defaultModel: "gpt",
        enabled: true,
        apiKey: "secret",
        baseURL,
      },
    },
  }
}

jest.mock("@/lib/voice/live/capture", () => ({
  createMicCapture: (options: MicCaptureOptions) => {
    capture = options
    return { start: mockOpen, dispose: mockDispose, sampleRate: rate }
  },
}))
jest.mock("@cognia/transformers-runtime", () => ({
  ...jest.requireActual("@cognia/transformers-runtime/models"),
  getTransformersManager: () => ({ loadModel: mockLoad, infer: mockInfer }),
}))
jest.mock("@/lib/ai/operations", () => ({
  getProviderOperationExecutor: () => ({ execute: mockExecute }),
}))
const mockChanges = new Set<() => void>()
jest.mock("./settings", () => ({
  speechSettingsView: {
    get: mockSettings,
    subscribe: (callback: () => void) => {
      mockChanges.add(callback)
      return () => mockChanges.delete(callback)
    },
  },
}))
jest.mock("@/lib/db/session-usage", () => ({
  recordSurfaceUsage: (args: unknown) => mockMeter(args),
  swallowUsageWrite: jest.fn(),
}))
jest.mock("@/lib/chat/attachments/video/ffmpeg-source", () => {
  mockLoadVideo()
  return { canUseLocalFfmpeg: () => false, openFfmpegVideoSource: jest.fn() }
})

let controller: AbortController
let request: SpeechDictationRequest

function speak(seconds = 1, rms = 0.1) {
  const samples = new Float32Array(rate * seconds).fill(rms)
  capture.onFrame({ samples, rms })
}

beforeEach(() => {
  jest.resetAllMocks()
  mockChanges.clear()
  mockLoad.mockResolvedValue({})
  mockInfer.mockResolvedValue({ output: { text: " local result " } })
  mockExecute.mockResolvedValue({ ok: true, output: { text: " provider result " } })
  mockOpen.mockResolvedValue(undefined)
  mockDispose.mockResolvedValue(undefined)
  rate = 16_000
  controller = new AbortController()
  selected = { source: "provider", providerId: "openai", modelId: "whisper-1", allowUpload: true }
  baseURL = "https://voice.example.org/v1"
  selected.uploadBinding = dictationDestination(mockSettings())!.binding
  request = {
    source: "provider",
    providerId: selected.providerId,
    modelId: selected.modelId,
    language: "zh-CN",
    hotwords: ["personal vocabulary"],
    deviceId: "usb",
    signal: controller.signal,
    onInterim: jest.fn(),
    onError: jest.fn(),
  }
})

describe("file dictation", () => {
  it("records with the caller's microphone when it brings one", async () => {
    const dispose = jest.fn(async () => {})
    const openMicrophone = jest.fn((options: { onFrame: typeof capture.onFrame }) => ({
      sampleRate: 16_000,
      start: async () => options.onFrame({ samples: new Float32Array(1_600).fill(0.1), rms: 0.1 }),
      dispose,
    }))
    const session = await startDictation({ ...request, openMicrophone })
    expect(mockOpen).not.toHaveBeenCalled()
    await expect(session.stop()).resolves.toBe("provider result")
    expect(dispose).toHaveBeenCalled()
  })

  it("pins the selected model, resamples the microphone and sends exactly one WAV on stop", async () => {
    rate = 48_000
    const session = await startDictation(request)
    expect(capture).toMatchObject({ deviceId: "usb", sampleRate: 16_000 })
    speak(3)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(request.onInterim).not.toHaveBeenCalled()
    const stopping = session.stop()
    expect(mockDispose).toHaveBeenCalledTimes(1)
    await expect(Promise.all([stopping, session.stop()])).resolves.toEqual([
      "provider result",
      "provider result",
    ])
    expect(mockExecute).toHaveBeenCalledTimes(1)
    expect(mockExecute).toHaveBeenCalledWith(
      {
        operationId: "transcription.create",
        providerId: "openai",
        surface: "renderer",
        scopes: ["provider:invoke"],
        input: {
          model: "whisper-1",
          language: "zh",
          extra: { maxRetries: 0 },
          audio: { mimeType: "audio/wav", bytes: expect.any(Uint8Array) },
        },
      },
      { signal: expect.any(AbortSignal), requireNativeHandler: true }
    )
    const wav = mockExecute.mock.calls[0][0].input.audio.bytes as Uint8Array
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF")
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16_000)
    expect(new DataView(wav.buffer).getInt16(44, true)).toBe(3277)
    expect(wav.byteLength).toBe(44 + 3 * 16_000 * 2)
    expect(mockLoadVideo).not.toHaveBeenCalled()
    expect(mockLoad).not.toHaveBeenCalled()
    expect(mockMeter).toHaveBeenCalledTimes(1)
  })

  it("only sends the catalog language code when the locale has an unsupported value", async () => {
    const session = await startDictation({ ...request, language: "private dictation" })
    speak()
    await session.stop()
    expect(mockExecute.mock.calls[0][0].input.language).toBe("en")
  })

  it("refuses missing or unsupported targets before opening the microphone", async () => {
    await expect(startDictation({ ...request, modelId: "" })).rejects.toMatchObject({
      code: "dictation-provider-required",
    })
    selected.modelId = "gpt-chat"
    await expect(startDictation({ ...request, modelId: selected.modelId })).rejects.toMatchObject({
      code: "dictation-provider-unsupported",
    })
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it.each([
    { allowUpload: false },
    { uploadBinding: undefined },
    { providerId: "another" },
    { modelId: "another" },
    { source: "local" },
  ])("checks the precise consent before capture and again before upload %j", async (change) => {
    const session = await startDictation(request)
    speak()
    Object.assign(selected, change)
    await expect(session.stop()).rejects.toMatchObject({ code: "dictation-consent-required" })
    await expect(startDictation(request)).rejects.toMatchObject({
      code: "dictation-consent-required",
    })
    expect(mockOpen).toHaveBeenCalledTimes(1)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("refuses a changed endpoint even when the provider and the model stay the same", async () => {
    const session = await startDictation(request)
    speak()
    baseURL = "https://other.example.org"
    await expect(session.stop()).rejects.toMatchObject({ code: "dictation-consent-required" })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("never redirects an existing recording even if another destination is granted meanwhile", async () => {
    const session = await startDictation(request)
    speak()
    baseURL = "https://changed.example.org"
    selected.uploadBinding = dictationDestination(mockSettings())!.binding
    await expect(session.stop()).rejects.toMatchObject({ code: "dictation-consent-required" })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("does not retry provider failures or send audio to a fallback", async () => {
    mockExecute.mockResolvedValue({ ok: false, failure: { code: "permission" } })
    const session = await startDictation(request)
    speak()
    await expect(session.stop()).rejects.toMatchObject({ code: "dictation-provider-failed" })
    expect(mockExecute).toHaveBeenCalledTimes(1)
    expect(mockLoad).not.toHaveBeenCalled()
  })

  it("cancels the in-flight request and ignores a late transcript", async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const pending = Promise.withResolvers<unknown>()
    mockExecute.mockImplementation((_request, { signal }) => {
      started.resolve(signal)
      return pending.promise
    })
    const session = await startDictation(request)
    speak()
    const final = session.stop()
    const signal = await started.promise
    session.abort()
    expect(signal.aborted).toBe(true)
    pending.resolve({ ok: true, output: { text: "late" } })
    await expect(final).rejects.toMatchObject({ name: "AbortError" })
  })
})

describe("on-device dictation", () => {
  beforeEach(() => {
    request.source = "local"
    selected.source = "local"
  })

  it("uses the local preset even with a stale file provider, and replaces interim text with the full result", async () => {
    const preview = Promise.withResolvers<string>()
    request.onInterim = preview.resolve
    mockInfer.mockResolvedValueOnce({ output: { text: " preview " } })
    const session = await startDictation(request)
    expect(mockLoad).toHaveBeenCalledWith(
      "automatic-speech-recognition",
      "Xenova/whisper-tiny",
      expect.objectContaining({ device: "wasm", signal: expect.any(AbortSignal) })
    )
    speak(2)
    await expect(preview.promise).resolves.toBe("preview")
    speak(32)
    speak(1)
    await expect(session.stop()).resolves.toBe("local result")
    expect(mockInfer).toHaveBeenLastCalledWith(
      "automatic-speech-recognition",
      "Xenova/whisper-tiny",
      expect.any(Float32Array),
      expect.objectContaining({ language: "zh", chunkLengthSeconds: 30 })
    )
    // All 35 seconds are covered by bounded windows, including the two-second
    // overlap whose recognizer output must appear only once.
    const windows = mockInfer.mock.calls.slice(1).map((call) => call[2].length / 16_000)
    expect(windows).toEqual([12, 12, 12, 5])
    expect(windows.reduce((all, n) => all + n, 0) - 2 * (windows.length - 1)).toBe(35)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("preserves every spoken second exactly once through 125 seconds of continuous speech", async () => {
    mockInfer.mockImplementation(async (_task, _id, audio: Float32Array) => {
      const words = []
      for (let i = 0; i < audio.length; i += rate) words.push("w" + Math.round(audio[i] * 200))
      return { output: { text: words.join(" ") } }
    })
    const session = await startDictation(request)
    const words = []
    for (let n = 1; n <= 125; n++) {
      speak(1, n / 200)
      words.push("w" + n)
    }
    await expect(session.stop()).resolves.toBe(words.join(" "))
    expect(mockInfer.mock.calls.every((call) => call[2].length <= 12 * rate)).toBe(true)
    expect(mockInfer.mock.calls.at(-1)[2]).toHaveLength(rate * 5)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("commits timestamped segments and replaces only the unfinished suffix on later previews", async () => {
    const first = Promise.withResolvers<string>()
    const second = Promise.withResolvers<string>()
    request.onInterim = jest
      .fn()
      .mockImplementationOnce(first.resolve)
      .mockImplementationOnce(second.resolve)
    mockInfer
      .mockResolvedValueOnce({
        output: {
          text: "开始，试一下",
          chunks: [
            { timestamp: [0, 9], text: "开始，" },
            { timestamp: [9, null], text: "试一下" },
          ],
        },
      })
      .mockResolvedValueOnce({ output: { text: "试一试。" } })
    const session = await startDictation(request)
    speak(12)
    await expect(first.promise).resolves.toBe("开始，试一下")
    speak(2)
    await expect(second.promise).resolves.toBe("开始，试一试。")
    await expect(session.stop()).resolves.toBe("开始，试一试。")
    expect(mockInfer).toHaveBeenCalledTimes(2)
    expect(mockInfer.mock.calls[1][2]).toHaveLength(rate * 5)
    expect(mockInfer.mock.calls[0][3]).toMatchObject({ returnTimestamps: true })
  })

  it("merges CJK overlap without inserting spaces or duplicating repeated words", async () => {
    mockInfer
      .mockResolvedValueOnce({ output: { text: "下午开会，准备材料" } })
      .mockResolvedValueOnce({ output: { text: "准备材料，然后检查检查文档。" } })
    const session = await startDictation(request)
    speak(16)
    await expect(session.stop()).resolves.toBe("下午开会，准备材料，然后检查检查文档。")
  })

  it("keeps deliberate repetitions separated by a silent overlap", async () => {
    const preview = Promise.withResolvers<string>()
    request.onInterim = preview.resolve
    const work = Promise.withResolvers<unknown>()
    mockInfer
      .mockReturnValueOnce(work.promise)
      .mockResolvedValueOnce({ output: { text: "again" } })
      .mockResolvedValueOnce({ output: { text: "again please" } })
    const session = await startDictation(request)
    speak(2)
    speak(8)
    speak(2, 0)
    work.resolve({ output: { text: "again" } })
    await preview.promise
    speak(2)
    await expect(session.stop()).resolves.toBe("again again please")
  })

  it("corrects a trailing partial English word when the overlap contains its completion", async () => {
    mockInfer
      .mockResolvedValueOnce({ output: { text: "This needs local dictat" } })
      .mockResolvedValueOnce({ output: { text: "local dictation today" } })
    const session = await startDictation(request)
    speak(15)
    await expect(session.stop()).resolves.toBe("This needs local dictation today")
  })

  it("does not recognize only silence or rerun an unchanged voiced tail on stop", async () => {
    const quiet = await startDictation(request)
    speak(24, 0)
    await expect(quiet.stop()).resolves.toBe("")
    expect(mockInfer).not.toHaveBeenCalled()
    const session = await startDictation(request)
    speak(2)
    speak(25, 0)
    await expect(session.stop()).resolves.toBe("local result")
    expect(mockInfer).toHaveBeenCalledTimes(1)
  })

  it("never delivers a late partial or dispatches a queued window after cancellation", async () => {
    const inference = Promise.withResolvers<unknown>()
    mockInfer.mockReturnValueOnce(inference.promise)
    const session = await startDictation(request)
    speak(29)
    const stopping = session.stop()
    session.abort()
    expect(mockInfer.mock.calls[0][3].signal.aborted).toBe(true)
    inference.resolve({ output: { text: "late" } })
    await expect(stopping).rejects.toMatchObject({ name: "AbortError" })
    expect(mockInfer).toHaveBeenCalledTimes(1)
    expect(request.onInterim).not.toHaveBeenCalled()
    expect(request.onError).not.toHaveBeenCalled()
  })

  it("propagates a decoding timeout during stop without retrying the failed window", async () => {
    const inference = Promise.withResolvers<unknown>()
    mockInfer.mockReturnValueOnce(inference.promise)
    const session = await startDictation(request)
    speak(12)
    const stopping = session.stop()
    inference.reject(new Error("request_timeout"))
    await expect(stopping).rejects.toMatchObject({ code: "dictation-model-failed" })
    expect(mockInfer).toHaveBeenCalledTimes(1)
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(request.onError).not.toHaveBeenCalled()
  })

  it("keeps one inference in flight, suppresses stale previews and does not open a provider on failure", async () => {
    const work = Promise.withResolvers<unknown>()
    mockInfer.mockReturnValueOnce(work.promise)
    const session = await startDictation(request)
    speak(2)
    speak(3)
    expect(mockInfer).toHaveBeenCalledTimes(1)
    const final = session.stop()
    work.resolve({ output: { text: "stale" } })
    await expect(final).resolves.toBe("local result")
    expect(request.onInterim).not.toHaveBeenCalled()
    expect(mockInfer).toHaveBeenCalledTimes(2)
    mockLoad.mockRejectedValueOnce(new Error("download failed"))
    await expect(startDictation(request)).rejects.toMatchObject({ code: "dictation-model-failed" })
    expect(mockOpen).toHaveBeenCalledTimes(1)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("reuses an in-flight preview on stop only when it covers the full recording", async () => {
    const work = Promise.withResolvers<unknown>()
    mockInfer.mockReturnValueOnce(work.promise)
    const session = await startDictation(request)
    speak(2)
    const final = session.stop()
    work.resolve({ output: { text: "complete" } })
    await expect(final).resolves.toBe("complete")
    expect(mockInfer).toHaveBeenCalledTimes(1)
    expect(request.onInterim).not.toHaveBeenCalled()
  })

  it("does not run the same completed preview twice, but still rejects cancellation", async () => {
    const preview = Promise.withResolvers<string>()
    request.onInterim = preview.resolve
    const session = await startDictation(request)
    speak(2)
    await preview.promise
    await expect(session.stop()).resolves.toBe("local result")
    expect(mockInfer).toHaveBeenCalledTimes(1)

    const next = await startDictation(request)
    speak(2)
    controller.abort()
    await expect(next.stop()).rejects.toMatchObject({ name: "AbortError" })
  })

  it("reports a failed local model during capture without trying another backend", async () => {
    const failed = Promise.withResolvers<unknown>()
    request.onError = failed.resolve
    mockInfer.mockRejectedValueOnce(new Error("worker failed"))
    await startDictation(request)
    speak(2)
    await expect(failed.promise).resolves.toMatchObject({ code: "dictation-model-failed" })
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(mockExecute).not.toHaveBeenCalled()
  })
})

describe("dictation lifetime", () => {
  it("does not recognize silence or upload an empty file", async () => {
    const session = await startDictation(request)
    speak(3, 0)
    await expect(session.stop()).resolves.toBe("")
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("discards the audio on cancellation, even before capture starts", async () => {
    const session = await startDictation(request)
    speak()
    controller.abort()
    session.abort()
    await expect(session.stop()).rejects.toMatchObject({ name: "AbortError" })
    await expect(startDictation(request)).rejects.toMatchObject({ name: "AbortError" })
    expect(mockOpen).toHaveBeenCalledTimes(1)
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(request.onError).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("releases the mic when the device disappears and rejects a late stop", async () => {
    const session = await startDictation(request)
    speak()
    capture.onTrackEnded?.()
    capture.onTrackEnded?.()
    expect(request.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "dictation-audio-ended" })
    )
    expect(request.onError).toHaveBeenCalledTimes(1)
    await expect(session.stop()).rejects.toBeDefined()
    expect(mockDispose).toHaveBeenCalledTimes(1)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it("drops an overlong recording instead of silently truncating it", async () => {
    const session = await startDictation(request)
    speak(301)
    expect(request.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "dictation-too-long" })
    )
    await expect(session.stop()).rejects.toBeDefined()
    expect(mockExecute).not.toHaveBeenCalled()
  })
})

describe("live provider dictation", () => {
  beforeEach(() => {
    mockDesktop.mockReturnValue(true)
    selected.modelId = "gpt-live-transcribe"
    selected.uploadBinding = dictationDestination(mockSettings())!.binding
    request.modelId = selected.modelId
  })
  it("streams resampled PCM during capture, no audio upload on stop, no replay", async () => {
    rate = 48000
    let resolve!: (value: unknown) => void
    mockExecute.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const session = await startDictation(request)
    speak(0.02)
    expect(mockExecute).toHaveBeenCalledTimes(1)
    const { input } = mockExecute.mock.calls[0][0]
    expect(input).not.toHaveProperty("hotwords")
    const reader = input.audio.getReader()
    const { value } = await reader.read()
    expect(Buffer.from(value, "base64")).toHaveLength(480 * 2)
    input.onInterim("draft")
    expect(request.onInterim).toHaveBeenCalledWith("draft")
    const final = session.stop()
    expect((await reader.read()).done).toBe(true)
    resolve({ ok: true, output: { text: "final" } })
    await expect(final).resolves.toBe("final")
    expect(mockExecute).toHaveBeenCalledTimes(1)
    expect(mockMeter).toHaveBeenCalledTimes(1)
  })
  it("aborts the in-flight stream when consent is revoked and drops late callbacks", async () => {
    mockExecute.mockReturnValueOnce(new Promise(() => {}))
    const session = await startDictation(request)
    speak(0.02)
    const [{ input }, { signal }] = mockExecute.mock.calls[0]
    selected.allowUpload = false
    speak(0.02)
    expect(signal.aborted).toBe(true)
    expect(request.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "dictation-consent-required" })
    )
    input.onInterim("late")
    expect(request.onInterim).not.toHaveBeenCalled()
    session.abort()
  })
  it("revokes queued audio even after stop while the socket is opening", async () => {
    const pending = Promise.withResolvers<unknown>()
    mockExecute.mockReturnValueOnce(pending.promise)
    const session = await startDictation(request)
    speak(0.02)
    const [{ input }, { signal }] = mockExecute.mock.calls[0]
    const final = session.stop()
    baseURL = "https://changed.example.org"
    mockChanges.forEach((listener) => listener())
    pending.resolve({ ok: true, output: { text: "late" } })
    await expect(final).rejects.toMatchObject({ code: "dictation-consent-required" })
    expect(signal.aborted).toBe(true)
    await expect(input.audio.getReader().read()).rejects.toMatchObject({
      code: "dictation-consent-required",
    })
    expect(mockChanges.size).toBe(0)
    expect(request.onError).not.toHaveBeenCalled()
  })
  it("refuses an unsupported shell before capture", async () => {
    mockDesktop.mockReturnValue(false)
    await expect(startDictation(request)).rejects.toMatchObject({
      code: "dictation-provider-unsupported",
    })
    expect(mockOpen).not.toHaveBeenCalled()
  })
})
