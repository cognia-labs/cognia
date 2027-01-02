import {
  IMPLEMENTED_LIVE_VOICE_PROVIDERS,
  LIVE_VOICE_CAPABILITIES,
  LiveVoiceProviderUnavailableError,
  createLiveAdapter,
  getLiveVoiceCapabilities,
  isLiveVoiceProviderImplemented,
  isOpenAILiveModel,
  LIVE_VOICE_PROVIDER_DESCRIPTORS,
  OPENAI_LIVE_CAPABILITIES,
  OPENAI_LIVE_MODELS,
  resolveDefaultLiveModel,
  resolveDefaultLiveVoice,
  wrapGoogleRealtimeAdapter,
  type LiveAdapterLoader,
} from "./adapter-registry"
import { LIVE_VOICE_PROVIDER_IDS, type LiveVoiceProviderId } from "./types"

const CHINA_PROVIDERS: LiveVoiceProviderId[] = ["qwen", "doubao", "baidu"]

const MODELS: Record<string, string> = {
  openai: "gpt-realtime-2.1",
  google: "gemini-live-1",
  xai: "grok-voice-latest",
  qwen: "qwen-audio-3.1-realtime-plus",
  doubao: "service-selected",
  baidu: "audio-realtime-near",
}

describe("LIVE_VOICE_CAPABILITIES", () => {
  it("declares capabilities for every provider — none can be selectable without them", () => {
    expect(Object.keys(LIVE_VOICE_CAPABILITIES).sort()).toEqual([...LIVE_VOICE_PROVIDER_IDS].sort())
  })

  it.each(LIVE_VOICE_PROVIDER_IDS)("gives %s positive sample rates", (provider) => {
    const { inputSampleRate, outputSampleRate } = LIVE_VOICE_CAPABILITIES[provider]

    expect(inputSampleRate).toBeGreaterThan(0)
    expect(outputSampleRate).toBeGreaterThan(0)
  })

  it("routes exactly the China providers through native transport", () => {
    const native = LIVE_VOICE_PROVIDER_IDS.filter(
      (id) => LIVE_VOICE_CAPABILITIES[id].transport === "native"
    )

    expect(native.sort()).toEqual([...CHINA_PROVIDERS].sort())
    expect(CHINA_PROVIDERS.every((id) => LIVE_VOICE_CAPABILITIES[id].regions.includes("cn"))).toBe(
      true
    )
  })

  it("omits unsupported tools for Doubao and Baidu (BV15)", () => {
    expect(LIVE_VOICE_CAPABILITIES.doubao.supportsTools).toBe(false)
    expect(LIVE_VOICE_CAPABILITIES.baidu.supportsTools).toBe(false)
  })

  it("marks Doubao as not supporting prior-history seeding (AV16)", () => {
    expect(LIVE_VOICE_CAPABILITIES.doubao.supportsContextSeed).toBe(false)
  })

  it.each(["openai", "google", "xai", "qwen"] as const)("enables tools for %s", (provider) => {
    expect(LIVE_VOICE_CAPABILITIES[provider].supportsTools).toBe(true)
  })

  it("expects 16 kHz uplink for Gemini Live, not the OpenAI 24 kHz default", () => {
    expect(LIVE_VOICE_CAPABILITIES.google.inputSampleRate).toBe(16_000)
    expect(LIVE_VOICE_CAPABILITIES.openai.inputSampleRate).toBe(24_000)
  })
})

describe("getLiveVoiceCapabilities", () => {
  it.each(LIVE_VOICE_PROVIDER_IDS)("returns the table entry for %s", (provider) => {
    expect(getLiveVoiceCapabilities(provider, MODELS[provider])).toBe(
      LIVE_VOICE_CAPABILITIES[provider]
    )
  })

  it("knows that GPT-Live can do other things than the realtime models of the same account", () => {
    for (const model of ["gpt-live-1", ...OPENAI_LIVE_MODELS]) {
      expect(getLiveVoiceCapabilities("openai", model)).toBe(OPENAI_LIVE_CAPABILITIES)
    }
    expect(OPENAI_LIVE_CAPABILITIES).toMatchObject({
      supportsTools: false,
      handsOver: true,
      supportsPushToTalk: false,
      supportsMidCallSessionUpdate: false,
      transport: "native",
    })
    // The name of a model means nothing at another provider.
    expect(getLiveVoiceCapabilities("xai", "gpt-live-1.2")).toBe(LIVE_VOICE_CAPABILITIES.xai)
  })

  it("does not take the transcription model for a voice", () => {
    expect(isOpenAILiveModel("gpt-live-transcribe")).toBe(false)
    expect(isOpenAILiveModel("gpt-realtime-2.1")).toBe(false)
  })
})

describe("LIVE_VOICE_PROVIDER_DESCRIPTORS", () => {
  it("drives native provider fields without dormant secret metadata", () => {
    expect(LIVE_VOICE_PROVIDER_DESCRIPTORS.qwen.fields).toEqual(["workspaceId", "model", "voice"])
    expect(LIVE_VOICE_PROVIDER_DESCRIPTORS.qwen.requiredFields).toEqual(["workspaceId"])
    expect(LIVE_VOICE_PROVIDER_DESCRIPTORS.doubao.fields).toEqual(["appId", "voice"])
    expect(LIVE_VOICE_PROVIDER_DESCRIPTORS.doubao.requiredFields).toEqual(["appId"])
    expect(LIVE_VOICE_PROVIDER_DESCRIPTORS.baidu.fields).toEqual(["model", "voice"])
    expect(LIVE_VOICE_PROVIDER_DESCRIPTORS.baidu.requiredFields).toEqual([])
    expect(LIVE_VOICE_PROVIDER_DESCRIPTORS.doubao.credential).toEqual({
      keyringId: "doubao",
      required: true,
      kind: "accessKey",
    })
    expect(JSON.stringify(LIVE_VOICE_PROVIDER_DESCRIPTORS)).not.toMatch(/resourceId|appKey/)
  })
})

describe("isLiveVoiceProviderImplemented", () => {
  it.each(IMPLEMENTED_LIVE_VOICE_PROVIDERS)("accepts %s", (provider) => {
    expect(isLiveVoiceProviderImplemented(provider)).toBe(true)
  })

  it("covers every known provider", () => {
    expect(IMPLEMENTED_LIVE_VOICE_PROVIDERS).toEqual(LIVE_VOICE_PROVIDER_IDS)
  })
})

describe("createLiveAdapter", () => {
  it("dispatches to the loader for the requested provider", async () => {
    const stub = { specificationVersion: "v4" } as never
    const openai: LiveAdapterLoader = jest.fn().mockResolvedValue(stub)
    const xai: LiveAdapterLoader = jest.fn().mockResolvedValue({} as never)

    const adapter = await createLiveAdapter(
      { provider: "openai", modelId: "gpt-realtime-2.1" },
      { openai, xai }
    )

    expect(adapter).toBe(stub)
    expect(xai).not.toHaveBeenCalled()
  })

  it("forwards the whole request so the loader can apply BYOK credentials", async () => {
    const openai: LiveAdapterLoader = jest.fn().mockResolvedValue({} as never)
    const request = {
      provider: "openai",
      modelId: "gpt-realtime-2.1",
      apiKey: "sk-test",
      baseURL: "https://proxy.example",
    } as const

    await createLiveAdapter(request, { openai })

    expect(openai).toHaveBeenCalledWith(request)
  })

  it("names a provider omitted from an injected loader registry", async () => {
    let error: LiveVoiceProviderUnavailableError | undefined
    try {
      await createLiveAdapter({ provider: "doubao", modelId: "x" }, {})
    } catch (caught) {
      error = caught as LiveVoiceProviderUnavailableError
    }

    expect(error?.provider).toBe("doubao")
    expect(error?.name).toBe("LiveVoiceProviderUnavailableError")
    expect(error?.message).toMatch(/doubao/)
  })

  it("propagates a loader failure rather than swallowing it", async () => {
    const openai: LiveAdapterLoader = jest.fn().mockRejectedValue(new Error("bad key"))

    await expect(
      createLiveAdapter({ provider: "openai", modelId: "gpt-realtime-2.1" }, { openai })
    ).rejects.toThrow("bad key")
  })
})

/**
 * Contract pin against the real AI SDK packages. `experimental_realtime` is an
 * experimental surface on a pinned version, so a minor bump that drops it — or
 * changes the RealtimeModelV4 method set our session shell drives — has to fail
 * here rather than at runtime in a voice call.
 */
describe("real AI SDK adapters", () => {
  it.each(IMPLEMENTED_LIVE_VOICE_PROVIDERS)(
    "builds a v4 realtime model for %s",
    async (provider) => {
      const adapter = await createLiveAdapter({
        provider,
        modelId: MODELS[provider],
        apiKey: "test-key",
      })

      expect(adapter.specificationVersion).toBe("v4")
      expect(adapter.modelId).toBe(MODELS[provider])
      for (const method of [
        "doCreateClientSecret",
        "getWebSocketConfig",
        "parseServerEvent",
        "serializeClientEvent",
        "buildSessionConfig",
      ] as const) {
        expect(typeof adapter[method]).toBe("function")
      }
    }
  )

  it("builds a session config the provider accepts", async () => {
    const adapter = await createLiveAdapter({
      provider: "openai",
      modelId: MODELS.openai,
      apiKey: "test-key",
    })

    expect(
      adapter.buildSessionConfig({
        instructions: "be brief",
        voice: "marin",
        turnDetection: { type: "semantic-vad" },
      })
    ).toEqual(expect.any(Object))
  })
})

describe("resolveDefaultLiveModel", () => {
  it("dials the current model of each provider", () => {
    expect(
      Object.fromEntries(LIVE_VOICE_PROVIDER_IDS.map((id) => [id, resolveDefaultLiveModel(id)]))
    ).toEqual(MODELS)
  })

  it("keeps the Qwen model a chosen voice belongs to", () => {
    for (const voice of [
      "longanqian",
      "longanlingxin",
      "longanlingxi",
      "longanxiaoxin",
      " LongAnLuFeng ",
    ]) {
      expect(resolveDefaultLiveModel("qwen", voice)).toBe("qwen-audio-3.0-realtime-plus")
    }
    expect(resolveDefaultLiveModel("qwen", "qwen-audio-3.0-realtime-flash-mine-1a2b")).toBe(
      "qwen-audio-3.0-realtime-flash"
    )
    expect(resolveDefaultLiveModel("qwen", "longanlingxin_v3.1")).toBe(MODELS.qwen)
    expect(resolveDefaultLiveModel("qwen", "  ")).toBe(MODELS.qwen)
  })

  it("lets a voice decide for Qwen only", () => {
    expect(resolveDefaultLiveModel("openai", "longanqian")).toBe(MODELS.openai)
  })
})

describe("resolveDefaultLiveVoice (BV25)", () => {
  it("picks the matching Qwen voice for 3.0, 3.1, and custom models", () => {
    expect(resolveDefaultLiveVoice("qwen")).toBe("longanqian_v3.1")
    expect(resolveDefaultLiveVoice("qwen", "qwen-audio-3.0-realtime-plus")).toBe("longanqian")
    expect(resolveDefaultLiveVoice("qwen", "qwen-audio-3.1-realtime-plus")).toBe("longanqian_v3.1")
    expect(resolveDefaultLiveVoice("qwen", "qwen3.1-omni-flash-realtime")).toBe("longanqian_v3.1")
    expect(resolveDefaultLiveVoice("qwen", "qwen-custom-realtime")).toBeNull()
  })

  it("keeps static defaults for non-Qwen providers", () => {
    expect(resolveDefaultLiveVoice("openai")).toBe("marin")
    expect(resolveDefaultLiveVoice("google")).toBeNull()
    expect(resolveDefaultLiveVoice("doubao")).toBe("zh_female_vv_jupiter_bigtts")
  })
})

describe("wrapGoogleRealtimeAdapter (BV19, AV05)", () => {
  it("serializes seeded text-message events as clientContent turns with turnComplete: false (BV19)", async () => {
    const adapter = await createLiveAdapter({
      provider: "google",
      modelId: "gemini-live-1",
      apiKey: "test-key",
    })

    expect(
      adapter.serializeClientEvent({
        type: "conversation-item-create",
        item: { type: "text-message", role: "user", text: "Earlier context" },
      })
    ).toEqual({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "Earlier context" }] }],
        turnComplete: false,
      },
    })
  })

  it("flushes buffered partial inputTranscription when finished: true arrives with empty text (AV05)", async () => {
    const adapter = await createLiveAdapter({
      provider: "google",
      modelId: "gemini-live-1",
      apiKey: "test-key",
    })

    const partial = adapter.parseServerEvent({
      serverContent: { inputTranscription: { text: "Hello ", finished: false } },
    })
    const partial2 = adapter.parseServerEvent({
      serverContent: { inputTranscription: { text: "world", finished: false } },
    })
    expect(partial).toBeTruthy()
    expect(partial2).toBeTruthy()

    const flushed = adapter.parseServerEvent({
      serverContent: { inputTranscription: { text: "", finished: true } },
    })
    const events = Array.isArray(flushed) ? flushed : [flushed]
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "input-transcription-completed",
          transcript: "Hello world",
        }),
      ])
    )
  })

  it("exposes wrapGoogleRealtimeAdapter cleanly for custom inner adapters", () => {
    const inner = {
      specificationVersion: "v4" as const,
      provider: "google",
      modelId: "gemini-live",
      doCreateClientSecret: jest.fn(),
      buildSessionConfig: jest.fn(),
      serializeClientEvent: jest.fn(() => ({ fallback: true })),
      parseServerEvent: jest.fn(() => []),
    }
    const wrapped = wrapGoogleRealtimeAdapter(inner)
    expect(wrapped.serializeClientEvent({ type: "input-audio-clear" })).toEqual({ fallback: true })
    expect(wrapped.serializeClientEvent({ type: "response-create" })).toEqual({
      clientContent: { turnComplete: true },
    })
  })

  it("folds interruptResponse: false into OpenAI audio.input.turn_detection without leaking root keys (PG3)", async () => {
    const adapter = await createLiveAdapter({
      provider: "openai",
      modelId: "gpt-realtime-2.1",
      apiKey: "test-key",
    })

    const wire = adapter.buildSessionConfig({
      turnDetection: { type: "semantic-vad" },
      providerOptions: { interruptResponse: false },
    }) as Record<string, unknown>

    expect(wire.interruptResponse).toBeUndefined()
    expect(
      (wire.audio as { input?: { turn_detection?: { interrupt_response?: boolean } } })?.input
        ?.turn_detection?.interrupt_response
    ).toBe(false)

    const update = adapter.serializeClientEvent({
      type: "session-update",
      config: {
        turnDetection: { type: "semantic-vad" },
        providerOptions: { interruptResponse: false },
      },
    }) as {
      session?: { audio?: { input?: { turn_detection?: { interrupt_response?: boolean } } } }
    }
    expect(update.session?.audio?.input?.turn_detection?.interrupt_response).toBe(false)
  })
})
