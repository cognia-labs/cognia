import { ProviderOperationHandlerRegistry } from "../operations/registry"
import { getProviderOperationDescriptor } from "../operations/manifest"
import { MEDIA_HANDLERS } from "../operations/handlers/media"
import type { SpeechModelV4, TranscriptionModelV4 } from "@ai-sdk/provider"
import { createFeatureProviderClient } from "../provider-consumption"
import { generateSpeechGated, transcribeGated } from "../operations/handlers/ai-sdk-surface"

function client(providerId: string, fetch: typeof globalThis.fetch, baseURL?: string) {
  return createFeatureProviderClient({
    protocol: "openai",
    providerId,
    apiKey: "vendor",
    headers: { "x-tenant": "tenant" },
    baseURL,
    isCustomProvider: false,
    useProxy: false,
    fetch,
  }) as unknown as {
    speechModel(model: string): SpeechModelV4
    transcriptionModel(model: string): TranscriptionModelV4
  }
}
const wav = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69, 0, 0, 0, 0])
const audio = () => new Response(wav, { headers: { "content-type": "audio/wav" } })
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } })

it.each([
  [
    "deepinfra",
    "https://api.deepinfra.com/v1/openai",
    "Qwen/Qwen3-TTS",
    "Vivian",
    "nvidia/NVIDIA-Nemotron-3.5-Transcribe-30B-A4B",
  ],
  [
    "togetherai",
    "https://api.together.ai/v1",
    "hexgrad/Kokoro-82M",
    "af_heart",
    "openai/whisper-large-v3",
  ],
])(
  "runs %s speech and transcription through the SDK",
  async (providerId, base, speech, voice, asr) => {
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(audio())
      .mockResolvedValueOnce(
        json({ text: "Hello", language: "en", segments: [{ start: 0, end: 1, text: "Hello" }] })
      )
    const provider = client(providerId, fetch)
    const result = await generateSpeechGated({
      model: provider.speechModel(speech),
      text: "Hello",
      outputFormat: "wav",
    })
    expect(result.audio.uint8Array).toEqual(wav)
    expect(fetch.mock.calls[0][0]).toBe(base + "/audio/speech")
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      model: speech,
      input: "Hello",
      voice,
      response_format: "wav",
    })
    const transcript = await transcribeGated({
      model: provider.transcriptionModel(asr),
      audio: wav,
      providerOptions: { openai: { language: "en" } },
    })
    expect(transcript.text).toBe("Hello")
    expect(transcript.segments).toEqual([{ startSecond: 0, endSecond: 1, text: "Hello" }])
    const [url, request] = fetch.mock.calls[1]
    expect(url).toBe(base + "/audio/transcriptions")
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer vendor")
    expect(new Headers(request.headers).get("x-tenant")).toBe("tenant")
    expect(request.body.get("model")).toBe(asr)
    expect(request.body.get("language")).toBe("en")
    expect(request.body.get("file").type).toBe("audio/wav")
  }
)

it("uses DashScope speech and compatible ASR on the same configured relay", async () => {
  const fetch = jest
    .fn()
    .mockResolvedValueOnce(json({ output: { audio: { url: "https://cdn.invalid/audio.wav" } } }))
    .mockResolvedValueOnce(audio())
    .mockResolvedValueOnce(
      json({
        choices: [
          { message: { content: "Hello", annotations: [{ type: "audio_info", language: "en" }] } },
        ],
      })
    )
  const provider = client("qwen", fetch, "https://relay.invalid/cloud/compatible-mode/v1/")
  const result = await generateSpeechGated({
    model: provider.speechModel("qwen-audio-3.1-tts-flash"),
    text: "Hello",
    speed: 1.1,
    outputFormat: "wav",
  })
  expect(result.audio.uint8Array).toEqual(wav)
  expect(fetch.mock.calls[0][0]).toBe(
    "https://relay.invalid/cloud/api/v1/services/audio/tts/SpeechSynthesizer"
  )
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
    input: { text: "Hello", format: "wav", rate: 1.1, voice: "longanhuan_v3.1" },
  })
  expect(fetch.mock.calls[1][0]).toBe("https://cdn.invalid/audio.wav")
  expect(new Headers(fetch.mock.calls[1][1].headers).has("authorization")).toBe(false)
  expect(new Headers(fetch.mock.calls[1][1].headers).has("x-tenant")).toBe(false)
  const transcript = await transcribeGated({
    model: provider.transcriptionModel("qwen3-asr-flash"),
    audio: wav,
    providerOptions: { openai: { language: "en" } },
  })
  expect(transcript.text).toBe("Hello")
  expect(transcript.language).toBe("en")
  expect(fetch.mock.calls[2][0]).toBe(
    "https://relay.invalid/cloud/compatible-mode/v1/chat/completions"
  )
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject({
    model: "qwen3-asr-flash",
    asr_options: { language: "en" },
    stream: false,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "input_audio",
            input_audio: { data: "data:audio/wav;base64," + btoa(String.fromCharCode(...wav)) },
          },
        ],
      },
    ],
  })
})

it("uses the earlier Qwen multimodal TTS contract and keeps the download credential-free", async () => {
  const url = "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/result.wav?Expires=123"
  const fetch = jest
    .fn()
    .mockResolvedValueOnce(json({ output: { audio: { url } } }))
    .mockResolvedValueOnce(audio())
  const provider = client("qwen", fetch)
  await generateSpeechGated({
    model: provider.speechModel("qwen3-tts-flash"),
    text: "Hello",
    language: "en",
  })
  expect(fetch.mock.calls[0][0]).toBe(
    "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
  )
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
    input: { text: "Hello", voice: "Vivian", language_type: "English" },
  })
  expect(fetch.mock.calls[1][0]).toBe(url.replace("http:", "https:"))
  expect(fetch.mock.calls[1][1]).toMatchObject({ credentials: "omit" })
})
it("propagates HTTP status, rejects private input before dispatch and preserves the request signal", async () => {
  const fetch = jest.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
  const model = client("deepinfra", fetch, "https://relay.invalid/v1/openai/").speechModel(
    "Qwen/Qwen3-TTS"
  )
  await expect(model.doGenerate({ text: "Contact alice@example.com" })).rejects.toThrow(/PII/)
  expect(fetch).not.toHaveBeenCalled()
  const controller = new AbortController()
  await expect(
    model.doGenerate({ text: "Hello", abortSignal: controller.signal })
  ).rejects.toMatchObject({ statusCode: 401 })
  expect(fetch.mock.calls[0][0]).toBe("https://relay.invalid/v1/openai/audio/speech")
  expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
})

it("routes a keyless relay from the operation registry to speech and transcription without a placeholder key", async () => {
  const registry = new ProviderOperationHandlerRegistry()
  for (const handler of MEDIA_HANDLERS) registry.register(handler)
  const provider = {
    kind: "resolved",
    providerId: "togetherai",
    protocol: "openai",
    apiKey: undefined,
    baseURL: "https://relay.invalid/tenant/v1",
    model: "chat",
    isCustomProvider: false,
    useProxy: false,
    headers: { "x-tenant": "test" },
  } as const
  const fetch = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(audio())
    .mockResolvedValueOnce(json({ text: "Hello" }))
  function call(operationId: "speech.generate" | "transcription.create", input: unknown) {
    return registry.resolve(operationId, provider.providerId, provider.protocol)!.handler({
      provider,
      descriptor: getProviderOperationDescriptor(operationId)!,
      settings: { defaultProvider: "togetherai", providers: {}, customProviders: [] },
      request: {
        operationId,
        scopes: ["provider:invoke"],
        surface: "sidecar",
        input,
        deploymentRef: "relay",
      },
    })
  }
  try {
    await expect(
      call("speech.generate", { model: "hexgrad/Kokoro-82M", text: "Hello", voice: "af_bella" })
    ).resolves.toMatchObject({ audio: { mimeType: "audio/wav" } })
    await expect(
      call("transcription.create", {
        model: "openai/whisper-large-v3",
        audio: { bytes: wav },
        language: "en",
      })
    ).resolves.toMatchObject({ text: "Hello" })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      provider.baseURL + "/audio/speech",
      provider.baseURL + "/audio/transcriptions",
    ])
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers)
      expect(headers.get("x-tenant")).toBe("test")
      expect(headers.has("authorization")).toBe(false)
    }
  } finally {
    fetch.mockRestore()
  }
})

jest.mock("@tauri-apps/api/core", () => ({
  ...jest.requireActual("@tauri-apps/api/core"),
  invoke: jest.fn(),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "web"),
  isTauri: jest.fn(() => false),
}))
function nativeAudio(providerId: string) {
  return createFeatureProviderClient({
    providerId,
    protocol: "openai",
    apiKey: "vendor",
    baseURL: undefined,
    isCustomProvider: false,
    useProxy: false,
    headers: { "x-tenant": "tenant" },
  }) as unknown as ReturnType<typeof client>
}
it.each(["deepinfra", "togetherai", "qwen"])(
  "routes %s speech and file transcription over the packaged desktop bridge",
  async (providerId) => {
    const { invoke } = await import("@tauri-apps/api/core")
    const { detectPlatform, isTauri } = await import("@/lib/platform/detect")
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    jest.mocked(isTauri).mockReturnValue(true)
    const direct = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("WebView CSP"))
    const headers = { "content-type": "application/json" }
    const requests: {
      url: string
      headers: Record<string, string>
      bodyBase64?: string
      blockPrivate?: boolean
    }[] = []
    jest.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "proxy_http_prepare") return "admission"
      if (cmd !== "proxy_http_request") throw Error("unexpected " + cmd)
      const { input } = args as { input: (typeof requests)[number] }
      requests.push(input)
      const payload = input.url.endsWith("audio/transcriptions")
        ? { text: "ok" }
        : input.url.endsWith("chat/completions")
          ? { choices: [{ message: { content: "ok" } }] }
          : input.url.endsWith("SpeechSynthesizer")
            ? { output: { audio: { url: "https://cdn.example/generated.wav" } } }
            : null
      if (payload) return { status: 200, headers, bodyBase64: btoa(JSON.stringify(payload)) }
      return {
        status: 200,
        headers: { "content-type": "audio/wav" },
        bodyBase64: btoa(String.fromCharCode(...wav)),
      }
    })
    try {
      const provider = nativeAudio(providerId)
      const speech = await provider
        .speechModel(providerId === "qwen" ? "qwen-audio-3.1-tts-flash" : "tts")
        .doGenerate({ text: "hi", voice: "voice" })
      expect(speech.audio).toEqual(wav)
      const output = await provider
        .transcriptionModel("asr")
        .doGenerate({ audio: wav, mediaType: "audio/wav" })
      expect(output.text).toBe("ok")
      const upload = requests.at(-1)!
      expect(upload.headers.authorization).toBe("Bearer vendor")
      expect(upload.headers["x-tenant"]).toBe("tenant")
      if (providerId === "qwen") {
        expect(requests[1].headers.authorization).toBeUndefined()
        expect(requests[1].blockPrivate).toBe(true)
      } else {
        expect(upload.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/)
        expect(atob(upload.bodyBase64!)).toContain(String.fromCharCode(...wav))
      }
      expect(direct).not.toHaveBeenCalled()
    } finally {
      direct.mockRestore()
      jest.mocked(detectPlatform).mockReturnValue("web")
      jest.mocked(isTauri).mockReturnValue(false)
    }
  }
)
it("preserves binary speech and multipart transcription on Capacitor", async () => {
  const { detectPlatform } = await import("@/lib/platform/detect")
  const { getCapacitorHttp } = jest.requireActual<
    typeof import("@/lib/connectivity/capacitor-http")
  >("@/lib/connectivity/capacitor-http")
  const request = jest
    .fn()
    .mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "audio/wav" },
      data: btoa(String.fromCharCode(...wav)),
    })
    .mockResolvedValueOnce({
      status: 200,
      headers: { "content-type": "application/json" },
      data: '{"text":"ok"}',
    })
  const original = Object.getOwnPropertyDescriptor(globalThis, "Capacitor")
  Object.defineProperty(globalThis, "Capacitor", {
    configurable: true,
    value: { isNativePlatform: () => true, Plugins: { CapacitorHttp: { request } } },
  })
  jest.mocked(detectPlatform).mockReturnValue("mobile")
  const direct = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("WebView CORS"))
  try {
    expect(getCapacitorHttp()?.request).toBe(request)
    const provider = nativeAudio("togetherai")
    expect((await provider.speechModel("tts").doGenerate({ text: "hi" })).audio).toEqual(wav)
    const output = await provider
      .transcriptionModel("asr")
      .doGenerate({ audio: wav, mediaType: "audio/wav" })
    expect(output.text).toBe("ok")
    expect(request.mock.calls[0][0].responseType).toBe("blob")
    expect(request.mock.calls[1][0].dataType).toBe("file")
    expect(atob(request.mock.calls[1][0].data)).toContain(String.fromCharCode(...wav))
    expect(direct).not.toHaveBeenCalled()
  } finally {
    direct.mockRestore()
    jest.mocked(detectPlatform).mockReturnValue("web")
    if (original) Object.defineProperty(globalThis, "Capacitor", original)
    else Reflect.deleteProperty(globalThis, "Capacitor")
  }
})
