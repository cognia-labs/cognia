/** @jest-environment node */
jest.mock("./ai-sdk-surface", () => ({
  generateImageGated: jest.fn(),
  generateVideoGated: jest.fn(),
  generateSpeechGated: jest.fn(),
  transcribeGated: jest.fn(),
  streamTranscribeGated: jest.fn(),
}))
const mockWsOpen = jest.fn()
const mockWsSend = jest.fn()
const mockWsClose = jest.fn()
const mockListeners = new Map<string, (event: { payload: string }) => void>()
jest.mock("@/lib/connectors/tauri/commands", () => ({
  connectorsWsOpen: (...args: unknown[]) => mockWsOpen(...args),
  connectorsWsSend: (...args: unknown[]) => mockWsSend(...args),
  connectorsWsClose: (...args: unknown[]) => mockWsClose(...args),
}))
jest.mock("@/lib/connectors/events", () => ({
  connectorListen: async (topic: string, listener: (event: { payload: string }) => void) => {
    mockListeners.set(topic, listener)
    return () => mockListeners.delete(topic)
  },
}))
const surface = jest.requireMock("./ai-sdk-surface") as Record<string, jest.Mock>
jest.mock("@/lib/ai/media/provider-generation", () => ({
  IMAGE_GENERATION_PROVIDER_IDS: ["openai", "google"],
  generateProviderImage: jest.fn(),
}))
const media = jest.requireMock("@/lib/ai/media/provider-generation") as {
  generateProviderImage: jest.Mock
}
const videoEngine = { start: jest.fn() }
jest.mock("@/lib/ai/media/video-jobs/host", () => ({ getVideoJobEngine: () => videoEngine }))
jest.mock("@/lib/ai/media/video-generation-sdk", () => ({
  VIDEO_GENERATION_PROVIDER_IDS: ["google"],
}))
const client: Record<string, unknown> = {}
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderClient: jest.fn(() => client),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "web"),
  isTauri: jest.fn(() => false),
}))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))

import { invoke } from "@tauri-apps/api/core"
import { detectPlatform, isTauri } from "@/lib/platform/detect"
import {
  imagesGenerateOutput,
  speechGenerateOutput,
  transcriptionCreateOutput,
  videosGenerateOutput,
  type ProviderOperationId,
} from "@cognia/provider-types"
import { createFeatureProviderClient, type ResolvedProvider } from "@/lib/ai/provider-consumption"

import { createProviderOperationExecutor } from "../executor"
import { resolveFeatureProvider } from "@/lib/ai/provider-resolution"
import { providerJobRegistry } from "../job-handle"
import { getProviderOperationDescriptor } from "../manifest"
import { ProviderOperationHandlerRegistry } from "../registry"
import { MEDIA_HANDLERS, speechGenerateHandler, transcriptionCreateHandler } from "./media"

const provider: ResolvedProvider = {
  kind: "resolved",
  providerId: "openai",
  protocol: "openai",
  apiKey: "k",
  baseURL: "https://a/v1",
  model: "configured",
  isCustomProvider: false,
  useProxy: false,
}
const settings = { defaultProvider: "openai", providers: {}, customProviders: [] }
const registry = new ProviderOperationHandlerRegistry()
for (const handler of MEDIA_HANDLERS) registry.register(handler)

function ctx<T>(operationId: ProviderOperationId, input: T, resolved = provider) {
  return {
    descriptor: getProviderOperationDescriptor(operationId)!,
    provider: resolved,
    settings,
    request: {
      operationId,
      scopes: ["provider:invoke" as const],
      surface: "sidecar" as const,
      input,
      deploymentRef: "dep-1",
    },
  }
}

describe("media handlers", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(detectPlatform).mockReturnValue("web")
    jest.mocked(isTauri).mockReturnValue(false)
    providerJobRegistry.clear()
    for (const key of Object.keys(client)) delete client[key]
  })

  it("routes a media-module vendor through the shared generator and everyone else through the SDK client", async () => {
    media.generateProviderImage.mockResolvedValueOnce({
      images: [{ base64: "aa", mediaType: "image/png" }],
    })
    const viaModule = registry.resolve("images.generate", "openai", "openai")!
    const output = await viaModule.handler(
      ctx("images.generate", { model: "img", prompt: "cat", size: "1024x1024", extra: { seed: 7 } })
    )
    expect(imagesGenerateOutput.parse(output)).toEqual({
      images: [{ base64: "aa", mimeType: "image/png" }],
    })
    expect(media.generateProviderImage).toHaveBeenCalledWith(
      expect.objectContaining({
        snapshot: settings,
        providerId: "openai",
        prompt: "cat",
        size: "1024x1024",
        seed: 7,
      })
    )
    await expect(
      viaModule.handler(ctx("images.generate", { model: "img", prompt: "cat", size: "big" }))
    ).rejects.toThrow(/size must look like/)

    const other = { ...provider, providerId: "xyz-compatible" }
    const viaSdk = registry.resolve("images.generate", "xyz-compatible", "openai")!
    expect(viaSdk.providerMatch).toEqual({ kind: "any" })
    await expect(
      viaSdk.handler(ctx("images.generate", { model: "img", prompt: "cat" }, other))
    ).rejects.toThrow(/no image model factory/)
    client.imageModel = (id: string) => ({ id })
    surface.generateImageGated.mockResolvedValueOnce({
      images: [{ base64: "bb", mediaType: "image/webp" }],
    })
    await expect(
      viaSdk.handler(ctx("images.generate", { model: "img", prompt: "cat" }, other))
    ).resolves.toEqual({
      images: [{ base64: "bb", mimeType: "image/webp" }],
    })
  })

  it("starts a durable video job and answers with its handle while it runs", async () => {
    videoEngine.start.mockResolvedValueOnce({
      ok: true,
      job: { id: "vjob_abc", status: "generating", createdAt: 7 },
    })
    const google = { ...provider, providerId: "google", protocol: "google" as const }
    const output = (await registry.resolve("videos.generate", "google", "google")!.handler(
      ctx(
        "videos.generate",
        {
          model: "veo",
          prompt: "dog",
          durationSeconds: 4,
          extra: { resolution: "1280x720", seed: 3 },
        },
        google
      )
    )) as {
      handle: {
        id: string
        kind: string
        providerId: string
        deploymentRef: string
        credentialAffinity: string
      }
      status: string
    }
    expect(videoEngine.start).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "dog",
        providerId: "google",
        model: "veo",
        params: { resolution: "1280x720", durationSec: 4, seed: 3 },
        origin: { surface: "executor" },
        snapshot: settings,
      })
    )
    expect(videosGenerateOutput.parse(output)).toMatchObject({ status: "running" })
    expect(output.handle).toMatchObject({
      id: "vjob_abc",
      kind: "video",
      providerId: "google",
      deploymentRef: "dep-1",
    })
    expect(output.handle.credentialAffinity).not.toContain("k")
  })

  it("maps a refused video job to a typed failure and refuses n > 1", async () => {
    videoEngine.start.mockResolvedValueOnce({
      ok: false,
      error: { code: "unsupported_input", message: "no seed", recheckable: false },
    })
    const google = { ...provider, providerId: "google", protocol: "google" as const }
    const handler = registry.resolve("videos.generate", "google", "google")!.handler
    await expect(
      handler(ctx("videos.generate", { model: "veo", prompt: "dog" }, google))
    ).rejects.toMatchObject({ failure: { code: "capability-unsupported" } })
    await expect(
      handler(ctx("videos.generate", { model: "veo", prompt: "dog", extra: { n: 2 } }, google))
    ).rejects.toMatchObject({ failure: { code: "capability-unsupported" } })
  })

  it("speaks and transcribes through the client's optional factories", async () => {
    client.speechModel = (id: string) => ({ id })
    surface.generateSpeechGated.mockResolvedValueOnce({
      audio: { base64: "ss", mediaType: "audio/mpeg" },
    })
    const speech = await speechGenerateHandler.handler(
      ctx("speech.generate", {
        model: "tts",
        text: "hi",
        voice: "alloy",
        format: "mp3",
        extra: { speed: 1.2 },
      })
    )
    expect(speechGenerateOutput.parse(speech)).toEqual({
      audio: { base64: "ss", mimeType: "audio/mpeg" },
    })
    expect(surface.generateSpeechGated).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { id: "tts" },
        text: "hi",
        voice: "alloy",
        outputFormat: "mp3",
        speed: 1.2,
      })
    )

    client.transcriptionModel = (id: string) => ({ id })
    surface.transcribeGated.mockResolvedValueOnce({
      text: "hello",
      language: "en",
      durationInSeconds: 1.5,
      segments: [{ text: "hello", startSecond: 0, endSecond: 1.5 }],
    })
    const transcript = await transcriptionCreateHandler.handler(
      ctx("transcription.create", { model: "w", audio: { base64: "AAAA", mimeType: "audio/wav" } })
    )
    expect(transcriptionCreateOutput.parse(transcript)).toEqual({
      text: "hello",
      language: "en",
      segments: [{ start: 0, end: 1.5, text: "hello" }],
    })
    expect(surface.transcribeGated).toHaveBeenCalledWith(expect.objectContaining({ audio: "AAAA" }))
  })

  it("sends the SDK's transcription multipart through the desktop bridge exactly once", async () => {
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    jest.mocked(isTauri).mockReturnValue(true)
    jest
      .mocked(invoke)
      .mockResolvedValueOnce({ requestAdmissionVersion: 1 })
      .mockResolvedValueOnce("test-admission")
      .mockResolvedValueOnce({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyBase64: btoa(JSON.stringify({ text: "hello" })),
      })
      .mockResolvedValue(undefined)
    const webFetch = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("blocked by CSP"))
    try {
      jest
        .mocked(createFeatureProviderClient)
        .mockImplementationOnce(
          jest.requireActual("@/lib/ai/provider-consumption").createFeatureProviderClient
        )
      surface.transcribeGated.mockImplementationOnce(
        jest.requireActual("./ai-sdk-surface").transcribeGated
      )
      // Two 16 kHz PCM samples including zero and non-UTF-8 bytes.
      const bytes = Uint8Array.from(
        Buffer.from("UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAAAAv7/", "base64")
      )
      const transcript = await transcriptionCreateHandler.handler(
        ctx(
          "transcription.create",
          {
            model: "whisper-1",
            audio: { bytes, mimeType: "audio/wav" },
            language: "zh",
            extra: { maxRetries: 0 },
          },
          { ...provider, headers: { "x-app": "cognia" } }
        )
      )
      expect(transcript.text).toBe("hello")
      expect(webFetch).not.toHaveBeenCalled()
      const uploads = jest
        .mocked(invoke)
        .mock.calls.filter(([name]) => name === "proxy_http_request")
      expect(uploads).toHaveLength(1)
      const { input } = uploads[0][1] as {
        input: { headers: Record<string, string>; bodyBase64: string }
      }
      expect(input).toMatchObject({
        url: "https://a/v1/audio/transcriptions",
        method: "POST",
        admissionToken: "test-admission",
        headers: {
          authorization: "Bearer k",
          "x-app": "cognia",
          "content-type": expect.stringMatching(/^multipart\/form-data; boundary=/),
        },
      })
      const form = await new Response(Buffer.from(input.bodyBase64, "base64"), {
        headers: input.headers,
      }).formData()
      expect(form.get("model")).toBe("whisper-1")
      expect(form.get("language")).toBe("zh")
      const audio = form.get("file") as File
      expect(audio.type).toBe("audio/wav")
      expect(new Uint8Array(await audio.arrayBuffer())).toEqual(bytes)
    } finally {
      webFetch.mockRestore()
    }
  })

  it.each(["web", "mobile"] as const)("preserves the default SDK fetch on %s", async (platform) => {
    jest.mocked(detectPlatform).mockReturnValue(platform)
    client.transcriptionModel = (id: string) => ({ id })
    surface.transcribeGated.mockResolvedValueOnce({ text: "hello", segments: [] })
    await transcriptionCreateHandler.handler(
      ctx("transcription.create", { model: "w", audio: { base64: "AAAA" } })
    )
    expect(jest.mocked(createFeatureProviderClient).mock.calls[0][0].fetch).toBeUndefined()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("lets the caller disable automatic audio retries without enabling arbitrary SDK options", async () => {
    client.transcriptionModel = (id: string) => ({ id })
    surface.transcribeGated.mockResolvedValue({ text: "hello", segments: [] })
    for (const maxRetries of [0, 10, undefined]) {
      await transcriptionCreateHandler.handler(
        ctx("transcription.create", {
          model: "w",
          audio: { base64: "AAAA" },
          extra: { maxRetries },
        })
      )
    }
    expect(surface.transcribeGated.mock.calls.map(([args]) => args.maxRetries)).toEqual([
      0,
      undefined,
      undefined,
    ])
  })

  it.each([
    [{ dataUrl: "data:audio/wav;base64,AAAA" }, new Uint8Array([0, 0, 0])],
    [{ bytes: new Uint8Array([0, 0, 0]) }, new Uint8Array([0, 0, 0])],
    [{ url: "https://example.test/voice.wav" }, new URL("https://example.test/voice.wav")],
  ] as const)("passes SDK audio input and language for %j", async (audio, expected) => {
    client.transcriptionModel = (id: string) => ({ id })
    surface.transcribeGated.mockResolvedValueOnce({ text: "hello", segments: [] })
    await transcriptionCreateHandler.handler(
      ctx("transcription.create", { model: "w", audio, language: "en" })
    )
    expect(surface.transcribeGated).toHaveBeenCalledWith(
      expect.objectContaining({
        audio: expected,
        providerOptions: { openai: { language: "en" } },
      })
    )
  })
})

describe("live microphone transcription", () => {
  const input = () => ({
    model: "gpt-live-transcribe",
    audio: new ReadableStream<string>(),
    language: "zh",
    onInterim: jest.fn(),
  })
  it("streams over the native socket, replaces hypotheses and returns the SDK final once", async () => {
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    jest.mocked(isTauri).mockReturnValue(true)
    client.transcriptionModel = (id: string) => ({ id })
    surface.streamTranscribeGated.mockReturnValueOnce({
      fullStream: (async function* () {
        yield { type: "transcript-delta", delta: "我" }
        yield { type: "transcript-partial", text: "我是" }
        yield { type: "transcript-final", text: "我说" }
        yield { type: "transcript-delta", delta: "话" }
      })(),
      text: Promise.resolve("我说话。"),
    })
    const live = input()
    const context = ctx("transcription.create", live)
    const result = await transcriptionCreateHandler.handler({
      ...context,
      request: { ...context.request, surface: "renderer" },
    })
    expect(live.onInterim.mock.calls.flat()).toEqual(["我", "我是", "我说", "我说话"])
    expect(result).toEqual({ text: "我说话。" })
    expect(createFeatureProviderClient).toHaveBeenCalledWith(
      expect.objectContaining({ webSocket: expect.any(Function) })
    )
    expect(surface.streamTranscribeGated).toHaveBeenCalledWith(
      expect.objectContaining({
        audio: live.audio,
        inputAudioFormat: { type: "audio/pcm", rate: 24000 },
        providerOptions: { openai: { language: "zh" } },
      })
    )
  })

  it("does not degrade live transcription into an upload on other shells", async () => {
    jest.mocked(detectPlatform).mockReturnValue("web")
    jest.mocked(isTauri).mockReturnValue(false)
    const context = ctx("transcription.create", input())
    await expect(
      transcriptionCreateHandler.handler({
        ...context,
        request: { ...context.request, surface: "renderer" },
      })
    ).rejects.toMatchObject({ failure: { code: "capability-unsupported" } })
  })
})

it.each(["openai", "mistral"] as const)(
  "uses the installed %s SDK end-to-end with an in-memory connector",
  async (id) => {
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    jest.mocked(isTauri).mockReturnValue(true)
    jest
      .mocked(createFeatureProviderClient)
      .mockImplementationOnce(
        jest.requireActual("@/lib/ai/provider-consumption").createFeatureProviderClient
      )
    surface.streamTranscribeGated.mockImplementationOnce(
      jest.requireActual("./ai-sdk-surface").streamTranscribeGated
    )
    const openai = id === "openai"
    const model = openai ? "gpt-live-transcribe" : "voxtral-mini-transcribe-realtime-3"
    const live = {
      model,
      language: "zh",
      onInterim: jest.fn(),
      audio: new ReadableStream<string>({
        start(controller) {
          controller.enqueue("AQACAA==")
          controller.close()
        },
      }),
    }
    function emit(handle: string, body: unknown) {
      mockListeners.get(`connectors://ws/${handle}/message`)?.({ payload: JSON.stringify(body) })
    }
    mockWsClose.mockResolvedValue(undefined)
    mockWsOpen.mockImplementation(async (_url, _headers, handle) => {
      if (!openai) emit(handle, { type: "session.created" })
      return handle
    })
    mockWsSend.mockClear().mockImplementation(async (handle, data) => {
      switch (JSON.parse(data).type) {
        case "session.update":
          if (!openai) emit(handle, { type: "session.updated" })
          break
        case "input_audio_buffer.append":
          emit(handle, {
            type: "conversation.item.input_audio_transcription.delta",
            item_id: "1",
            delta: "你",
          })
          break
        case "input_audio_buffer.commit":
          emit(handle, {
            type: "conversation.item.input_audio_transcription.completed",
            item_id: "1",
            transcript: "你好",
          })
          break
        case "input_audio.append":
          emit(handle, { type: "transcription.text.delta", text: "你" })
          break
        case "input_audio.end":
          emit(handle, { type: "transcription.done", text: "你好" })
          break
      }
    })
    const executor = createProviderOperationExecutor({
      getSettingsSnapshot: () => ({
        defaultProvider: id,
        providers: { [id]: { enabled: true, apiKey: "k" } },
        customProviders: [],
      }),
      registry,
      hostSurfaces: ["renderer"],
      resolveProvider: resolveFeatureProvider,
    })
    const result = await executor.execute(
      {
        operationId: "transcription.create",
        surface: "renderer",
        providerId: id,
        scopes: ["provider:invoke"],
        input: live,
      },
      { requireNativeHandler: true }
    )
    expect(result).toMatchObject({ ok: true, output: { text: "你好" } })
    expect(live.onInterim).toHaveBeenCalledWith("你")
    expect(mockWsOpen).toHaveBeenLastCalledWith(
      expect.stringMatching(
        openai ? /^wss:\/\/api\.openai\.com\/v1\// : /^wss:\/\/api\.mistral\.ai\/v1\//
      ),
      expect.objectContaining({ [openai ? "Authorization" : "authorization"]: "Bearer k" }),
      expect.any(String)
    )
    expect(mockWsSend.mock.calls.map(([, data]) => data).join("")).toContain("AQACAA==")
    expect(mockListeners.size).toBe(0)
  }
)
