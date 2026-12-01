/** @jest-environment jsdom */
/**
 * Tests for the singleton TTS orchestrator. Mocks every provider plus the
 * cache layer so we can exercise:
 *   - state subscription / lifecycle
 *   - chunked synthesis loop
 *   - chunk-cache integration
 *   - cancel during speak
 *   - direct provider routing for every supported id
 *   - api-key gating
 *   - audio playback (HTMLAudioElement) and system speechSynthesis
 *   - pause / resume / stop
 */

jest.mock("./tts-cache", () => {
  const legacyCacheMock = jest.fn()
  return {
    generateCacheKey: jest.fn(() => "cache-key"),
    getCachedOrGenerate: legacyCacheMock,
    getCachedTtsResponseOrGenerate: async (...args: unknown[]) => {
      const result = await legacyCacheMock(...args)
      if (!result) return { success: false, error: "Failed to generate speech audio" }
      if (typeof result.success === "boolean") return result
      return { success: true, ...result }
    },
  }
})

jest.mock("./providers/openai", () => ({
  generateOpenAITTS: jest.fn(),
}))
jest.mock("./providers/local-openai-compatible", () => ({
  generateLocalOpenAICompatibleTTS: jest.fn(),
}))
jest.mock("./providers/gemini", () => ({
  generateGeminiTTS: jest.fn(),
}))
jest.mock("./providers/elevenlabs", () => ({
  generateElevenLabsTTS: jest.fn(),
}))
jest.mock("./providers/lmnt", () => ({
  generateLMNTTTS: jest.fn(),
}))
jest.mock("./providers/hume", () => ({
  generateHumeTTS: jest.fn(),
}))
jest.mock("./providers/cartesia", () => ({
  generateCartesiaTTS: jest.fn(),
}))
jest.mock("./providers/deepgram", () => ({
  generateDeepgramTTS: jest.fn(),
}))
import { TTSOrchestrator, ttsOrchestrator } from "./tts-orchestrator"
import { DEFAULT_SPEECH_SETTINGS, type SpeechSettings } from "./types"
import { getCachedOrGenerate } from "./tts-cache"
import { generateOpenAITTS } from "./providers/openai"
import { generateLocalOpenAICompatibleTTS } from "./providers/local-openai-compatible"
import { generateGeminiTTS } from "./providers/gemini"
import { generateElevenLabsTTS } from "./providers/elevenlabs"
import { generateLMNTTTS } from "./providers/lmnt"
import { generateHumeTTS } from "./providers/hume"
import { generateCartesiaTTS } from "./providers/cartesia"
import { generateDeepgramTTS } from "./providers/deepgram"
import { getTtsHost, setTtsHost } from "./host"

const mockCache = getCachedOrGenerate as jest.Mock

describe("buffered synthesis without playback", () => {
  it("never forwards a native key-presence marker through a browser/headless provider request", async () => {
    mockCache.mockImplementation(async (_key, generate) => generate())
    setTtsHost({ allowCloudText: () => true, isNativeShell: () => false })
    expect(
      await new TTSOrchestrator().synthesize("Hello", {
        provider: "openai",
        providerSettings: { openai: { apiKey: "host-key" } },
      })
    ).toMatchObject({ success: false, errorType: "not-supported" })
    expect(generateOpenAITTS).not.toHaveBeenCalled()
  })
  it("applies the export sink's privacy gate after local pronunciation substitutions and before cache", async () => {
    const result = await new TTSOrchestrator().synthesize("Hello", {
      provider: "local-openai-compatible",
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsPronunciationDictionary: { Hello: "private@example.com" },
      },
      approveText: (text) => !text.includes("@"),
    })
    expect(result).toMatchObject({ success: false, errorType: "pii-blocked" })
    expect(mockCache).not.toHaveBeenCalled()
    expect(generateLocalOpenAICompatibleTTS).not.toHaveBeenCalled()
  })
  it("reuses cache/retry/provider settings and leaves playback state untouched", async () => {
    const engine = new TTSOrchestrator()
    const before = engine.getState()
    mockCache.mockImplementation(async (_key, generate) => generate())
    jest
      .mocked(generateOpenAITTS)
      .mockResolvedValue({ success: true, audioData: new ArrayBuffer(4), mimeType: "audio/mpeg" })
    expect(
      await engine.synthesize("**Hello**", {
        speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsProvider: "openai", openaiVoice: "nova" },
        providerSettings: { openai: { apiKey: "key" } },
      })
    ).toMatchObject({
      success: true,
      mimeType: "audio/mpeg",
      provider: "openai",
      billedCharacters: 5,
    })
    expect(generateOpenAITTS).toHaveBeenCalledWith(
      "Hello",
      expect.objectContaining({ apiKey: "key", voice: "nova" })
    )
    expect(engine.getState()).toBe(before)
    expect(lastAudio).toBeNull()
  })
  it("rejects playback-only providers and checks privacy before cache lookup", async () => {
    const engine = new TTSOrchestrator()
    expect(await engine.synthesize("Hello")).toMatchObject({
      success: false,
      errorType: "not-supported",
    })
    setTtsHost({ allowCloudText: () => false })
    expect(await engine.synthesize("blocked", { provider: "openai" })).toMatchObject({
      success: false,
      errorType: "pii-blocked",
    })
    expect(mockCache).not.toHaveBeenCalled()
  })
  it("does not meter synthesis for a cache hit", async () => {
    mockCache.mockResolvedValue({
      success: true,
      audioData: new ArrayBuffer(4),
      mimeType: "audio/mpeg",
    })
    expect(await new TTSOrchestrator().synthesize("Hello", { provider: "openai" })).toMatchObject({
      success: true,
      billedCharacters: 0,
    })
  })
})

interface MockAudio {
  src: string
  volume: number
  currentTime: number
  duration: number
  onplay: (() => void) | null
  onended: (() => void) | null
  onerror: (() => void) | null
  onpause: (() => void) | null
  ontimeupdate: (() => void) | null
  pause: jest.Mock
  play: jest.Mock
}

let lastAudio: MockAudio | null = null

class MockAudioCtor implements Partial<MockAudio> {
  src: string
  volume = 1
  currentTime = 0
  duration = 1
  onplay: (() => void) | null = null
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  onpause: (() => void) | null = null
  ontimeupdate: (() => void) | null = null
  pause = jest.fn()
  play: jest.Mock
  constructor(src: string) {
    this.src = src
    this.play = jest.fn().mockImplementation(async () => {
      // Schedule onplay then natural onended.
      Promise.resolve().then(() => {
        this.onplay?.()
        this.currentTime = 0.5
        this.ontimeupdate?.()
        this.currentTime = this.duration
        this.onended?.()
      })
    })
    lastAudio = this as unknown as MockAudio
  }
}

interface MockSpeechSynth {
  cancelCount: number
  pauseCount: number
  resumeCount: number
  utterance: SpeechSynthesisUtterance | null
  voices: SpeechSynthesisVoice[]
}

let _lastSynth: MockSpeechSynth | null = null

function setupSpeechSynth() {
  const state: MockSpeechSynth = {
    cancelCount: 0,
    pauseCount: 0,
    resumeCount: 0,
    utterance: null,
    voices: [],
  }
  const synth = {
    cancel: () => {
      state.cancelCount++
    },
    pause: () => {
      state.pauseCount++
    },
    resume: () => {
      state.resumeCount++
    },
    speak: (u: SpeechSynthesisUtterance) => {
      state.utterance = u
      // Simulate immediate completion by deferring callbacks.
      Promise.resolve().then(() => {
        u.onstart?.(new Event("start") as unknown as SpeechSynthesisEvent)
        u.onboundary?.(new Event("boundary") as unknown as SpeechSynthesisEvent)
        u.onend?.(new Event("end") as unknown as SpeechSynthesisEvent)
      })
    },
    getVoices: () => state.voices,
  }
  ;(window as unknown as { speechSynthesis: typeof synth }).speechSynthesis = synth
  ;(globalThis as unknown as { speechSynthesis: typeof synth }).speechSynthesis = synth

  class MockUtterance implements Partial<SpeechSynthesisUtterance> {
    text: string
    voice: SpeechSynthesisVoice | null = null
    rate = 1
    pitch = 1
    volume = 1
    lang = ""
    onstart: SpeechSynthesisUtterance["onstart"] = null
    onend: SpeechSynthesisUtterance["onend"] = null
    onerror: SpeechSynthesisUtterance["onerror"] = null
    onpause: SpeechSynthesisUtterance["onpause"] = null
    onresume: SpeechSynthesisUtterance["onresume"] = null
    onboundary: SpeechSynthesisUtterance["onboundary"] = null
    onmark: SpeechSynthesisUtterance["onmark"] = null
    constructor(text: string) {
      this.text = text
    }
  }
  ;(
    window as unknown as { SpeechSynthesisUtterance: typeof MockUtterance }
  ).SpeechSynthesisUtterance = MockUtterance as unknown as typeof SpeechSynthesisUtterance

  _lastSynth = state
  return state
}

beforeEach(() => {
  setTtsHost({ allowCloudText: () => true })
  lastAudio = null
  _lastSynth = null
  mockCache.mockReset()
  ;(globalThis as unknown as { Audio: unknown }).Audio = MockAudioCtor
  // jsdom's URL.createObjectURL/revokeObjectURL aren't real but exist in some
  // versions; install spies regardless so we control them.
  ;(URL as unknown as { createObjectURL: jest.Mock }).createObjectURL = jest
    .fn()
    .mockReturnValue("blob:mock")
  ;(URL as unknown as { revokeObjectURL: jest.Mock }).revokeObjectURL = jest.fn()
  ;[
    generateOpenAITTS,
    generateGeminiTTS,
    generateElevenLabsTTS,
    generateLMNTTTS,
    generateHumeTTS,
    generateCartesiaTTS,
    generateDeepgramTTS,
  ].forEach((fn) => (fn as jest.Mock).mockReset())
})

afterEach(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (window as any).speechSynthesis
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (window as any).SpeechSynthesisUtterance
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).speechSynthesis
})

describe("module wiring", () => {
  it("exports a singleton instance", () => {
    expect(ttsOrchestrator).toBeInstanceOf(TTSOrchestrator)
  })
})

describe("subscribe", () => {
  it("invokes the subscriber synchronously on registration and returns an unsubscribe", () => {
    const o = new TTSOrchestrator()
    const seen: string[] = []
    const off = o.subscribe((s) => seen.push(s.playbackState))
    expect(seen).toEqual(["idle"])
    off()
    o.stop()
    // After unsubscribing, subscriber stops getting updates.
    expect(seen).toEqual(["idle"])
  })

  it("getState returns the current state", () => {
    const o = new TTSOrchestrator()
    expect(o.getState().playbackState).toBe("idle")
  })
})

describe("speak with ttsEnabled=false", () => {
  it("noops to a stopped state and never calls the cache", async () => {
    const o = new TTSOrchestrator()
    await o.speak("hi", {
      speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: false },
    })
    expect(o.getState().playbackState).toBe("stopped")
    expect(mockCache).not.toHaveBeenCalled()
  })
})

describe("speak — cloud provider happy path", () => {
  it("uses system playback on a mobile shell without changing the saved provider", async () => {
    const synth = setupSpeechSynth()
    setTtsHost({ allowCloudText: () => true, isMobileShell: () => true })
    const o = new TTSOrchestrator()
    await o.speak("mobile", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "openai",
      },
      providerSettings: { openai: { apiKey: "sk" } },
    })
    expect(synth.utterance?.text).toBe("mobile")
    expect(o.getState().currentProvider).toBe("system")
    expect(mockCache).not.toHaveBeenCalled()
  })

  it("invokes the openai provider, plays audio, and ends in stopped state", async () => {
    const settings: SpeechSettings = {
      ...DEFAULT_SPEECH_SETTINGS,
      ttsEnabled: true,
      ttsProvider: "openai",
    }
    mockCache.mockResolvedValueOnce({
      audioData: new ArrayBuffer(8),
      mimeType: "audio/mpeg",
    })
    const o = new TTSOrchestrator()
    const onStart = jest.fn()
    const onEnd = jest.fn()
    const onProgress = jest.fn()

    await o.speak("hello world", {
      speechSettings: settings,
      providerSettings: { openai: { apiKey: "k" } },
      onStart,
      onEnd,
      onProgress,
    })

    expect(onStart).toHaveBeenCalledTimes(1)
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onProgress).toHaveBeenCalled()
    expect(o.getState().playbackState).toBe("stopped")
    expect(o.getState().progress).toBe(1)
    expect(lastAudio?.play).toHaveBeenCalled()
    expect(URL.createObjectURL).toHaveBeenCalled()
    expect(URL.revokeObjectURL).toHaveBeenCalled()
  })

  it("applies a pronunciation dictionary before synthesis", async () => {
    mockCache.mockResolvedValueOnce({ audioData: new ArrayBuffer(8), mimeType: "audio/mpeg" })
    const o = new TTSOrchestrator()
    await o.speak("ABC corp", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "openai",
        ttsPronunciationDictionary: { ABC: "A B C" },
      },
      providerSettings: { openai: { apiKey: "k" } },
    })
    expect(o.getState().playbackState).toBe("stopped")
  })

  it("forwards a Blob audioData unchanged", async () => {
    const settings: SpeechSettings = {
      ...DEFAULT_SPEECH_SETTINGS,
      ttsEnabled: true,
      ttsProvider: "openai",
    }
    const blob = new Blob([new Uint8Array([1, 2])], { type: "audio/wav" })
    mockCache.mockResolvedValueOnce({ audioData: blob, mimeType: "audio/wav" })
    const o = new TTSOrchestrator()
    await o.speak("hi", {
      speechSettings: settings,
      providerSettings: { openai: { apiKey: "k" } },
    })
    expect(o.getState().playbackState).toBe("stopped")
  })

  it("propagates a chunk-level error (no audio data) and toasts", async () => {
    const settings: SpeechSettings = {
      ...DEFAULT_SPEECH_SETTINGS,
      ttsEnabled: true,
      ttsProvider: "openai",
      ttsFallbackEnabled: false,
    }
    mockCache.mockResolvedValueOnce(null)
    const o = new TTSOrchestrator()
    const onError = jest.fn()
    await expect(
      o.speak("hi", {
        speechSettings: settings,
        providerSettings: { openai: { apiKey: "k" } },
        onError,
      })
    ).rejects.toThrow(/Failed to generate speech audio/)
    expect(onError).toHaveBeenCalled()
    expect(o.getState().playbackState).toBe("error")
  })
})

describe("direct provider routing", () => {
  async function drive(
    provider: SpeechSettings["ttsProvider"],
    fn: jest.Mock,
    keyMap: Record<string, { apiKey?: string }> = {}
  ) {
    fn.mockResolvedValueOnce({
      success: true,
      audioData: new ArrayBuffer(2),
      mimeType: "audio/mpeg",
    })
    mockCache.mockImplementationOnce(async (_key, gen) => {
      const r = await gen()
      return r ? { audioData: r.audioData, mimeType: r.mimeType } : null
    })
    const o = new TTSOrchestrator()
    await o.speak("hi", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: provider,
      },
      providerSettings: keyMap,
    })
    expect(fn).toHaveBeenCalledTimes(1)
  }

  it("openai", async () => {
    await drive("openai", generateOpenAITTS as jest.Mock, { openai: { apiKey: "k" } })
  })
  it("local OpenAI-compatible (optional API key)", async () => {
    await drive("local-openai-compatible", generateLocalOpenAICompatibleTTS as jest.Mock)
    expect(generateLocalOpenAICompatibleTTS).toHaveBeenCalledWith(
      "hi",
      expect.objectContaining({ apiKey: "" })
    )
  })
  it("gemini (uses google api key)", async () => {
    await drive("gemini", generateGeminiTTS as jest.Mock, { google: { apiKey: "k" } })
  })
  it("elevenlabs", async () => {
    await drive("elevenlabs", generateElevenLabsTTS as jest.Mock, {
      elevenlabs: { apiKey: "k" },
    })
  })
  it("lmnt", async () => {
    await drive("lmnt", generateLMNTTTS as jest.Mock, { lmnt: { apiKey: "k" } })
  })
  it("hume", async () => {
    await drive("hume", generateHumeTTS as jest.Mock, { hume: { apiKey: "k" } })
  })
  it("cartesia", async () => {
    await drive("cartesia", generateCartesiaTTS as jest.Mock, { cartesia: { apiKey: "k" } })
  })
  it("deepgram", async () => {
    await drive("deepgram", generateDeepgramTTS as jest.Mock, { deepgram: { apiKey: "k" } })
  })
})

describe("api-key gating", () => {
  it("fails closed when the embedding host omits the cloud PII gate", async () => {
    setTtsHost({})
    mockCache.mockImplementationOnce(async (_key, generate) => generate())
    const o = new TTSOrchestrator()

    await expect(
      o.speak("release notes", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: "openai",
          ttsFallbackEnabled: false,
        },
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/sensitive data/)
    expect(generateOpenAITTS).not.toHaveBeenCalled()
  })

  it("blocks sensitive text before invoking a cloud provider", async () => {
    setTtsHost({ allowCloudText: () => false })
    mockCache.mockImplementationOnce(async (_key, generate) => generate())
    const o = new TTSOrchestrator()

    await expect(
      o.speak("alice@example.com", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: "openai",
          ttsFallbackEnabled: false,
        },
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/sensitive data/)
    expect(generateOpenAITTS).not.toHaveBeenCalled()
  })

  it("does not apply the cloud PII gate to a loopback provider", async () => {
    setTtsHost({ allowCloudText: () => false })
    ;(generateLocalOpenAICompatibleTTS as jest.Mock).mockResolvedValueOnce({
      success: true,
      audioData: new ArrayBuffer(2),
      mimeType: "audio/mpeg",
    })
    mockCache.mockImplementationOnce(async (_key, generate) => generate())
    const o = new TTSOrchestrator()

    await o.speak("alice@example.com", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "local-openai-compatible",
        ttsFallbackEnabled: false,
      },
      providerSettings: {},
    })
    expect(generateLocalOpenAICompatibleTTS).toHaveBeenCalledTimes(1)
  })

  it("bails out with a settings error when a paid provider is missing its key", async () => {
    mockCache.mockImplementationOnce(async (_key, gen) => {
      const r = await gen()
      return r ? { audioData: r.audioData, mimeType: r.mimeType ?? "audio/mpeg" } : null
    })
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: "openai",
          ttsFallbackEnabled: false,
        },
        providerSettings: {},
      })
    ).rejects.toThrow(/Failed to generate speech audio/)
    expect(generateOpenAITTS).not.toHaveBeenCalled()
  })

  it("propagates a directGenerate throw via TTSResponse", async () => {
    ;(generateOpenAITTS as jest.Mock).mockRejectedValueOnce(new Error("boom"))
    mockCache.mockImplementationOnce(async (_key, gen) => {
      const r = await gen()
      return r ? { audioData: r.audioData, mimeType: r.mimeType ?? "audio/mpeg" } : null
    })
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: "openai",
          ttsFallbackEnabled: false,
        },
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow()
    expect(o.getState().playbackState).toBe("error")
  })

  it("returns null from generateUncached when provider-call resolves with success=false", async () => {
    ;(generateOpenAITTS as jest.Mock).mockResolvedValueOnce({ success: false, error: "x" })
    mockCache.mockImplementationOnce(async (_key, gen) => {
      const r = await gen()
      return r ? { audioData: r.audioData, mimeType: r.mimeType ?? "audio/mpeg" } : null
    })
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: "openai",
          ttsFallbackEnabled: false,
        },
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/Failed to generate speech audio/)
  })
})

describe("cloud → system fallback", () => {
  it("falls back to the system voice when a cloud chunk fails and fallback is enabled", async () => {
    const state = setupSpeechSynth()
    mockCache.mockResolvedValueOnce(null) // cloud synthesis fails
    const o = new TTSOrchestrator()
    const onError = jest.fn()
    await o.speak("hi there", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "openai",
        ttsFallbackEnabled: true,
      },
      providerSettings: { openai: { apiKey: "k" } },
      onError,
    })
    expect(state.utterance).not.toBeNull() // the system voice spoke instead
    expect(o.getState().playbackState).toBe("stopped")
    expect(onError).not.toHaveBeenCalled()
  })

  it("propagates the error when fallback is disabled", async () => {
    setupSpeechSynth()
    mockCache.mockResolvedValueOnce(null)
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: "openai",
          ttsFallbackEnabled: false,
        },
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/Failed to generate speech audio/)
  })
})

describe("system provider", () => {
  it.each(["edge", "openai-realtime"] as const)(
    "normalizes retired provider %s to system speech",
    async (provider) => {
      const state = setupSpeechSynth()
      const o = new TTSOrchestrator()
      await o.speak("legacy", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: provider,
        },
      })
      expect(state.utterance?.text).toBe("legacy")
      expect(o.getState().currentProvider).toBe("system")
    }
  )

  it("drives Web Speech API with the configured voice and lang", async () => {
    const state = setupSpeechSynth()
    state.voices = [{ name: "Aria", lang: "en-US" } as SpeechSynthesisVoice]
    const o = new TTSOrchestrator()
    await o.speak("hi", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "system",
        systemVoice: "Aria",
      },
    })
    expect(state.utterance).not.toBeNull()
    expect(state.utterance!.voice?.name).toBe("Aria")
    expect(state.utterance!.lang).toBe("en-US")
    expect(o.getState().playbackState).toBe("stopped")
  })

  it("sets utterance.lang from the spoken text, not sttLanguage (W6)", async () => {
    const state = setupSpeechSynth()
    const o = new TTSOrchestrator()
    await o.speak("你好，今天怎么样", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "system",
        // Microphone recognition language stays English…
        sttLanguage: "en-US",
      },
    })
    expect(state.utterance).not.toBeNull()
    // …but the Chinese reply is spoken in Chinese, not read by an English voice.
    expect(state.utterance!.lang).toBe("zh-CN")
  })

  it("drives Web Speech API even when systemVoice is not configured", async () => {
    setupSpeechSynth()
    const o = new TTSOrchestrator()
    await o.speak("hi", {
      speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, ttsProvider: "system" },
    })
    expect(o.getState().playbackState).toBe("stopped")
  })

  it("rejects when speechSynthesis is unavailable", async () => {
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, ttsProvider: "system" },
      })
    ).rejects.toThrow(/System TTS is not supported/)
  })

  it("treats canceled/interrupted as a graceful end", async () => {
    const state = setupSpeechSynth()
    // Override the speak handler to fire onerror with a cancel.
    const origSpeak = state // closure
    Object.defineProperty(window.speechSynthesis, "speak", {
      configurable: true,
      value: (u: SpeechSynthesisUtterance) => {
        origSpeak.utterance = u
        Promise.resolve().then(() => {
          ;(u.onerror as unknown as (e: { error: string }) => void)({ error: "canceled" })
        })
      },
    })
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, ttsProvider: "system" },
      })
    ).resolves.toBeUndefined()
  })

  it("rejects on a real synthesis error", async () => {
    const state = setupSpeechSynth()
    Object.defineProperty(window.speechSynthesis, "speak", {
      configurable: true,
      value: (u: SpeechSynthesisUtterance) => {
        state.utterance = u
        Promise.resolve().then(() => {
          ;(u.onerror as unknown as (e: { error: string }) => void)({ error: "synthesis-failed" })
        })
      },
    })
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, ttsProvider: "system" },
      })
    ).rejects.toThrow(/Speech synthesis error/)
  })
})

describe("stop", () => {
  it("cancels speech synthesis, pauses audio, revokes urls, and resets state", () => {
    setupSpeechSynth()
    const o = new TTSOrchestrator()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).audioRef = { pause: jest.fn() }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).audioUrlRef = "blob:abc"
    o.stop()
    expect(o.getState().playbackState).toBe("stopped")
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:abc")
  })

  it("aborts an in-flight buffered provider request", async () => {
    let capturedSignal: AbortSignal | undefined
    ;(generateOpenAITTS as jest.Mock).mockImplementationOnce(
      (_text: string, options: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          capturedSignal = options.signal
          options.signal?.addEventListener("abort", () =>
            resolve({ success: false, errorType: "cancelled", error: "cancelled" })
          )
        })
    )
    mockCache.mockImplementationOnce(async (_key, generate) => generate())
    const o = new TTSOrchestrator()
    const pending = o.speak("hello", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "openai",
        ttsFallbackEnabled: false,
      },
      providerSettings: { openai: { apiKey: "k" } },
    })
    await Promise.resolve()
    await Promise.resolve()
    o.stop()
    await pending
    expect(capturedSignal?.aborted).toBe(true)
    expect(o.getState().playbackState).toBe("stopped")
  })
})

describe("pause / resume", () => {
  it("pauses cloud audio when playing", () => {
    const o = new TTSOrchestrator()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).state = {
      ...o.getState(),
      playbackState: "playing",
      currentProvider: "openai",
    }
    const audio = { pause: jest.fn() } as unknown as HTMLAudioElement
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).audioRef = audio
    o.pause()
    expect(audio.pause).toHaveBeenCalled()
    expect(o.getState().playbackState).toBe("paused")
  })

  it("pauses speechSynthesis when the system voice is speaking", () => {
    const state = setupSpeechSynth()
    const o = new TTSOrchestrator()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).state = {
      ...o.getState(),
      playbackState: "playing",
      currentProvider: "system",
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).systemSpeaking = true
    o.pause()
    expect(state.pauseCount).toBe(1)
  })

  it("pause is a no-op when not playing", () => {
    const o = new TTSOrchestrator()
    o.pause()
    expect(o.getState().playbackState).toBe("idle")
  })

  it("resume is a no-op when not paused", () => {
    const o = new TTSOrchestrator()
    o.resume()
    expect(o.getState().playbackState).toBe("idle")
  })

  it("resumes cloud audio when paused", () => {
    const o = new TTSOrchestrator()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).state = {
      ...o.getState(),
      playbackState: "paused",
      currentProvider: "openai",
    }
    const audio = { play: jest.fn().mockResolvedValue(undefined) } as unknown as HTMLAudioElement
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).audioRef = audio
    o.resume()
    expect(audio.play).toHaveBeenCalled()
    expect(o.getState().playbackState).toBe("playing")
  })

  it("resumes speechSynthesis when the system voice is speaking", () => {
    const state = setupSpeechSynth()
    const o = new TTSOrchestrator()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).state = {
      ...o.getState(),
      playbackState: "paused",
      currentProvider: "system",
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).systemSpeaking = true
    o.resume()
    expect(state.resumeCount).toBe(1)
  })

  it("swallows resume play() rejection", () => {
    const o = new TTSOrchestrator()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).state = {
      ...o.getState(),
      playbackState: "paused",
      currentProvider: "openai",
    }
    const audio = {
      play: jest.fn().mockRejectedValue(new Error("nope")),
    } as unknown as HTMLAudioElement
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).audioRef = audio
    expect(() => o.resume()).not.toThrow()
  })
})

describe("audio element error path", () => {
  it("rejects the playback promise when onerror fires", async () => {
    // Replace MockAudio with one that fires onerror.
    class ErrAudio implements Partial<MockAudio> {
      src: string
      volume = 1
      currentTime = 0
      duration = 1
      onplay: (() => void) | null = null
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      onpause: (() => void) | null = null
      ontimeupdate: (() => void) | null = null
      pause = jest.fn()
      play: jest.Mock
      constructor(src: string) {
        this.src = src
        this.play = jest.fn().mockImplementation(async () => {
          Promise.resolve().then(() => this.onerror?.())
        })
      }
    }
    ;(globalThis as unknown as { Audio: unknown }).Audio = ErrAudio

    mockCache.mockResolvedValueOnce({ audioData: new ArrayBuffer(2), mimeType: "audio/mpeg" })
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: {
          ...DEFAULT_SPEECH_SETTINGS,
          ttsEnabled: true,
          ttsProvider: "openai",
          ttsFallbackEnabled: false,
        },
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/Audio playback error/)
  })
})

describe("activeSourceId tracking", () => {
  it("tags state with sourceId while speaking and clears it on completion", async () => {
    const settings: SpeechSettings = {
      ...DEFAULT_SPEECH_SETTINGS,
      ttsEnabled: true,
      ttsProvider: "openai",
    }
    mockCache.mockResolvedValueOnce({ audioData: new ArrayBuffer(8), mimeType: "audio/mpeg" })
    const o = new TTSOrchestrator()
    const seen: (string | undefined)[] = []
    o.subscribe((s) => seen.push(s.activeSourceId))

    await o.speak("hello", {
      speechSettings: settings,
      providerSettings: { openai: { apiKey: "k" } },
      source: "chat",
      sourceId: "msg-1",
    })

    // The id is present during loading/playing and cleared once stopped.
    expect(seen).toContain("msg-1")
    expect(o.getState().activeSourceId).toBeUndefined()
  })

  it("clears activeSourceId on stop", () => {
    const o = new TTSOrchestrator()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(o as any).state = { ...o.getState(), activeSourceId: "msg-9" }
    o.stop()
    expect(o.getState().activeSourceId).toBeUndefined()
  })

  it("clears activeSourceId on error", async () => {
    const settings: SpeechSettings = {
      ...DEFAULT_SPEECH_SETTINGS,
      ttsEnabled: true,
      ttsProvider: "openai",
    }
    mockCache.mockResolvedValueOnce(null)
    const o = new TTSOrchestrator()
    await expect(
      o.speak("hi", {
        speechSettings: settings,
        providerSettings: { openai: { apiKey: "k" } },
        sourceId: "msg-err",
      })
    ).rejects.toThrow()
    expect(o.getState().activeSourceId).toBeUndefined()
  })
})

describe("audio onpause emits paused state when not finished", () => {
  it("transitions to paused mid-playback", async () => {
    class PauseAudio implements Partial<MockAudio> {
      src: string
      volume = 1
      currentTime = 0
      duration = 1
      onplay: (() => void) | null = null
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      onpause: (() => void) | null = null
      ontimeupdate: (() => void) | null = null
      pause = jest.fn()
      play: jest.Mock
      constructor(src: string) {
        this.src = src
        this.play = jest.fn().mockImplementation(async () => {
          Promise.resolve().then(() => {
            this.onplay?.()
            this.currentTime = 0.4
            this.onpause?.()
            // finish the audio so the promise resolves
            this.currentTime = this.duration
            this.onended?.()
          })
        })
      }
    }
    ;(globalThis as unknown as { Audio: unknown }).Audio = PauseAudio
    mockCache.mockResolvedValueOnce({ audioData: new ArrayBuffer(2), mimeType: "audio/mpeg" })
    const o = new TTSOrchestrator()
    await o.speak("hi", {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "openai",
      },
      providerSettings: { openai: { apiKey: "k" } },
    })
    // After successful playback the orchestrator settles to stopped.
    expect(o.getState().playbackState).toBe("stopped")
  })
})

describe("speakStream (W7 streaming TTS)", () => {
  async function* streamOf(chunks: string[]): AsyncGenerator<string> {
    for (const c of chunks) yield c
  }

  it("synthesizes and plays cloud fragments from a token stream, in order", async () => {
    mockCache.mockResolvedValue({ audioData: new ArrayBuffer(8), mimeType: "audio/mpeg" })
    const o = new TTSOrchestrator()
    // Three sentence fragments emerge from these tokens.
    await o.speakStream(streamOf(["Hello there", ", part two. ", "And a third sentence here."]), {
      speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, ttsProvider: "openai" },
      providerSettings: { openai: { apiKey: "k" } },
    })
    expect(mockCache).toHaveBeenCalledTimes(3)
    expect(o.getState().playbackState).toBe("stopped")
    expect(o.getState().progress).toBe(1)
  })

  it("plays system-voice fragments in order and ends stopped", async () => {
    const state = setupSpeechSynth()
    const o = new TTSOrchestrator()
    await o.speakStream(streamOf(["First sentence here. ", "Second sentence here."]), {
      speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, ttsProvider: "system" },
    })
    expect(state.utterance).not.toBeNull()
    // The last fragment spoken is the second sentence.
    expect(state.utterance!.text).toContain("Second sentence")
    expect(o.getState().playbackState).toBe("stopped")
  })

  it("is a no-op when TTS is disabled", async () => {
    const o = new TTSOrchestrator()
    await o.speakStream(streamOf(["Hello there. World now."]), {
      speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: false, ttsProvider: "openai" },
    })
    expect(mockCache).not.toHaveBeenCalled()
  })

  it("falls back to the system voice when a cloud fragment fails", async () => {
    const state = setupSpeechSynth()
    mockCache.mockResolvedValue(null) // synthesis fails for the fragment
    const o = new TTSOrchestrator()
    await o.speakStream(streamOf(["A single sentence here."]), {
      speechSettings: {
        ...DEFAULT_SPEECH_SETTINGS,
        ttsEnabled: true,
        ttsProvider: "openai",
        ttsFallbackEnabled: true,
      },
      providerSettings: { openai: { apiKey: "k" } },
    })
    // The system voice spoke instead of failing the whole utterance.
    expect(state.utterance).not.toBeNull()
    expect(o.getState().playbackState).toBe("stopped")
  })
})

// ── Audit regressions (docs/evidence/2026-11-18-voice-tts-gap-audit.md) ──────

const cloudSettings = (patch: Partial<SpeechSettings> = {}): SpeechSettings => ({
  ...DEFAULT_SPEECH_SETTINGS,
  ttsEnabled: true,
  ttsProvider: "openai",
  ttsFallbackEnabled: false,
  ...patch,
})
const noAtSign = (text: string) => !text.includes("@")
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
async function* tokensOf(chunks: string[]): AsyncGenerator<string> {
  for (const c of chunks) yield c
}
function voice(name: string, localService: boolean, lang = "en-US", isDefault = false) {
  return { name, voiceURI: name, lang, localService, default: isDefault } as SpeechSynthesisVoice
}

/** An `<audio>` that starts playing and never ends on its own. */
class EndlessAudio {
  src: string
  volume = 1
  currentTime = 0
  duration = 10
  onplay: (() => void) | null = null
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  onpause: (() => void) | null = null
  ontimeupdate: (() => void) | null = null
  pause = jest.fn()
  play = jest.fn(async () => {
    Promise.resolve().then(() => this.onplay?.())
  })
  constructor(src: string) {
    this.src = src
  }
}

describe("F01 — text is screened as written, before normalization", () => {
  it("never sends an address that normalization would rewrite to 'at'", async () => {
    setTtsHost({ allowCloudText: noAtSign })
    const o = new TTSOrchestrator()
    await expect(
      o.speak("Contact alice@example.com", {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/sensitive data/)
    expect(mockCache).not.toHaveBeenCalled()
    expect(generateOpenAITTS).not.toHaveBeenCalled()
  })

  it("reads a blocked text with an on-device system voice when fallback is on", async () => {
    setTtsHost({ allowCloudText: noAtSign })
    const synth = setupSpeechSynth()
    synth.voices = [voice("Remote", false, "en-US", true), voice("Local", true)]
    const o = new TTSOrchestrator()
    await o.speak("Contact alice@example.com", {
      speechSettings: cloudSettings({ ttsFallbackEnabled: true }),
      providerSettings: { openai: { apiKey: "k" } },
    })
    expect(mockCache).not.toHaveBeenCalled()
    expect(synth.utterance?.voice?.name).toBe("Local")
  })

  it("screens each streamed fragment as written", async () => {
    setTtsHost({ allowCloudText: noAtSign })
    const o = new TTSOrchestrator()
    await expect(
      o.speakStream(tokensOf(["Contact alice@example.com", " today. And more."]), {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/sensitive data/)
    expect(generateOpenAITTS).not.toHaveBeenCalled()
  })

  it("screens a streamed fragment together with the one before it", async () => {
    setTtsHost({ allowCloudText: (text) => !/secret,? code/.test(text) })
    mockCache.mockImplementation(async (_key, generate) => generate())
    ;(generateOpenAITTS as jest.Mock).mockResolvedValue({
      success: true,
      audioData: new ArrayBuffer(2),
      mimeType: "audio/mpeg",
    })
    const o = new TTSOrchestrator()
    await expect(
      o.speakStream(tokensOf(["one two secret, ", "code here."]), {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
      })
    ).rejects.toThrow(/sensitive data/)
    expect(generateOpenAITTS).toHaveBeenCalledTimes(1)
    expect((generateOpenAITTS as jest.Mock).mock.calls[0][0]).toBe("one two secret,")
  })
})

describe("X4 — a forced first cut never splits a flagged item", () => {
  const card = /4111 1111 1111 1111/
  const tokens = () =>
    tokensOf([
      "please charge my card 4111 1111",
      " 1111 1111 for the order and let me know when it went through without any trouble",
    ])
  // Force the first cut after five words: it falls inside the card number.
  const splitterOptions = { forceFirstFragmentAfterWords: 5 }

  it("holds the first fragment until the sentence ends instead of sending half", async () => {
    setTtsHost({ allowCloudText: (text) => !card.test(text) })
    mockCache.mockImplementation(async (_key, generate) => generate())
    const o = new TTSOrchestrator()
    await expect(
      o.speakStream(tokens(), {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
        splitterOptions,
      })
    ).rejects.toThrow(/sensitive data/)
    expect(generateOpenAITTS).not.toHaveBeenCalled()
  })

  it("keeps half of it away from a remote system voice too", async () => {
    setTtsHost({ allowCloudText: (text) => !card.test(text) })
    const synth = setupSpeechSynth()
    synth.voices = [voice("Remote", false, "en-US", true)]
    const spoken: string[] = []
    const speak = window.speechSynthesis.speak.bind(window.speechSynthesis)
    Object.defineProperty(window.speechSynthesis, "speak", {
      configurable: true,
      value: (u: SpeechSynthesisUtterance) => {
        spoken.push(u.text)
        speak(u)
      },
    })
    const o = new TTSOrchestrator()
    await expect(
      o.speakStream(tokens(), {
        speechSettings: cloudSettings({ ttsProvider: "system" }),
        splitterOptions,
      })
    ).rejects.toThrow(/sensitive data/)
    expect(spoken).toEqual([])
  })

  it("still cuts early when the text around the cut is clean", async () => {
    setTtsHost({ allowCloudText: () => true })
    mockCache.mockImplementation(async (_key, generate) => generate())
    ;(generateOpenAITTS as jest.Mock).mockResolvedValue({
      success: true,
      audioData: new ArrayBuffer(2),
      mimeType: "audio/mpeg",
    })
    const o = new TTSOrchestrator()
    await o.speakStream(
      tokensOf([
        "please read this long line aloud",
        " and keep going for a while longer without stopping at all",
      ]),
      {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
        splitterOptions,
      }
    )
    const sent = (generateOpenAITTS as jest.Mock).mock.calls.map((call) => call[0])
    expect(sent[0]).toBe("please read this long line")
    expect(sent.length).toBeGreaterThan(1)
  })
})

describe("F10 — stop settles a buffered speak()", () => {
  it("resolves the pending speak() and releases the audio when stopped mid-playback", async () => {
    ;(globalThis as unknown as { Audio: unknown }).Audio = EndlessAudio
    mockCache.mockResolvedValueOnce({ audioData: new ArrayBuffer(2), mimeType: "audio/mpeg" })
    const o = new TTSOrchestrator()
    const pending = o.speak("hello", {
      speechSettings: cloudSettings(),
      providerSettings: { openai: { apiKey: "k" } },
    })
    await flush()
    expect(o.getState().playbackState).toBe("playing")
    o.stop()
    await expect(pending).resolves.toBeUndefined()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock")
    expect(o.getState().playbackState).toBe("stopped")
  })
})

describe("F11 — pause/resume follow the voice that is actually speaking", () => {
  it("pauses the system voice after a cloud failure fell back to it", async () => {
    const synth = setupSpeechSynth()
    let utterance: SpeechSynthesisUtterance | null = null
    Object.defineProperty(window.speechSynthesis, "speak", {
      configurable: true,
      value: (u: SpeechSynthesisUtterance) => {
        utterance = u
        Promise.resolve().then(() => u.onstart?.(new Event("start") as SpeechSynthesisEvent))
      },
    })
    mockCache.mockResolvedValueOnce(null)
    const o = new TTSOrchestrator()
    const pending = o.speak("hi there", {
      speechSettings: cloudSettings({ ttsFallbackEnabled: true }),
      providerSettings: { openai: { apiKey: "k" } },
    })
    await flush()
    expect(o.getState()).toMatchObject({ playbackState: "playing", currentProvider: "system" })
    o.pause()
    expect(synth.pauseCount).toBe(1)
    o.resume()
    expect(synth.resumeCount).toBe(1)
    utterance!.onend?.(new Event("end") as SpeechSynthesisEvent)
    await pending
  })
})

describe("F12 — streamed fragments respect the provider's input limit", () => {
  it("cuts a long unpunctuated fragment before it reaches the adapter", async () => {
    mockCache.mockResolvedValue({ audioData: new ArrayBuffer(2), mimeType: "audio/mpeg" })
    const o = new TTSOrchestrator()
    const long = "word ".repeat(1000)
    await o.speakStream(tokensOf(["First sentence here. ", long]), {
      speechSettings: cloudSettings(),
      providerSettings: { openai: { apiKey: "k" } },
    })
    const sent = mockCache.mock.calls.map((call) => call[3] as string)
    expect(sent.length).toBeGreaterThan(2)
    for (const text of sent) expect(text.length).toBeLessThanOrEqual(4096)
    expect(sent.slice(1).join(" ").split(" ").filter(Boolean)).toHaveLength(1000)
  })
})

describe("F15 — remote system voices are a cloud boundary", () => {
  beforeEach(() => setTtsHost({ allowCloudText: noAtSign }))

  it("keeps sensitive text on an on-device voice even when a remote one is selected", async () => {
    const synth = setupSpeechSynth()
    synth.voices = [voice("Remote", false), voice("Local", true)]
    const o = new TTSOrchestrator()
    await o.speak("Mail alice@example.com", {
      speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, systemVoice: "Remote" },
    })
    expect(synth.utterance?.voice?.name).toBe("Local")
  })

  it("keeps the selected remote voice for text that may leave the device", async () => {
    const synth = setupSpeechSynth()
    synth.voices = [voice("Remote", false), voice("Local", true)]
    const o = new TTSOrchestrator()
    await o.speak("Good morning", {
      speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true, systemVoice: "Remote" },
    })
    expect(synth.utterance?.voice?.name).toBe("Remote")
  })

  it("refuses sensitive text when no on-device voice exists", async () => {
    const synth = setupSpeechSynth()
    synth.voices = [voice("Remote", false)]
    const o = new TTSOrchestrator()
    await expect(
      o.speak("Mail alice@example.com", {
        speechSettings: { ...DEFAULT_SPEECH_SETTINGS, ttsEnabled: true },
      })
    ).rejects.toThrow(/sensitive data/)
    expect(synth.utterance).toBeNull()
  })
})

describe("F21 — synthesis is metered at generation", () => {
  it("records each generated chunk once with its provider, and nothing for a cache hit", async () => {
    const recordSynthesis = jest.fn()
    setTtsHost({ allowCloudText: () => true, recordSynthesis })
    ;(generateOpenAITTS as jest.Mock).mockResolvedValue({
      success: true,
      audioData: new ArrayBuffer(2),
      mimeType: "audio/mpeg",
    })
    mockCache.mockImplementationOnce(async (_key, generate) => generate())
    const o = new TTSOrchestrator()
    await o.speak("**Hello**", {
      speechSettings: cloudSettings(),
      providerSettings: { openai: { apiKey: "k" } },
    })
    expect(recordSynthesis).toHaveBeenCalledTimes(1)
    expect(recordSynthesis).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", characters: 5 })
    )
    // The provider's model, so the usage row rolls up under it (F30).
    expect(recordSynthesis.mock.calls[0][0].model).toEqual(expect.any(String))
    expect(recordSynthesis.mock.calls[0][0].model).toBe(cloudSettings().openaiModel)

    mockCache.mockResolvedValueOnce({ audioData: new ArrayBuffer(2), mimeType: "audio/mpeg" })
    await o.speak("Hello", {
      speechSettings: cloudSettings(),
      providerSettings: { openai: { apiKey: "k" } },
    })
    expect(recordSynthesis).toHaveBeenCalledTimes(1)
  })
})

describe("F22 — audio that arrives after stop is never played", () => {
  it.each(["speak", "speakStream"] as const)(
    "%s: a stop while synthesis or the cache write is pending starts no audio",
    async (method) => {
      let deliver!: (value: unknown) => void
      mockCache.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deliver = resolve
          })
      )
      const o = new TTSOrchestrator()
      const options = {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
      }
      const pending =
        method === "speak"
          ? o.speak("A sentence to read.", options)
          : o.speakStream(tokensOf(["A sentence to read."]), options)
      await flush()
      o.stop()
      deliver({ success: true, audioData: new ArrayBuffer(2), mimeType: "audio/mpeg" })
      await pending
      expect(lastAudio).toBeNull()
    }
  )
})

describe("F23 — a failed streamed fragment ends the request at once", () => {
  it("rejects and reports while the token source is still open, then releases it", async () => {
    mockCache.mockResolvedValue(null)
    const release = jest.fn(async () => ({ value: undefined, done: true as const }))
    let pulls = 0
    const openSource: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          pulls++ === 0
            ? Promise.resolve({ value: "First sentence here. And", done: false as const })
            : new Promise<IteratorResult<string>>(() => {}),
        return: release,
      }),
    }
    const onError = jest.fn()
    const unhandled = jest.fn()
    process.on("unhandledRejection", unhandled)
    try {
      const o = new TTSOrchestrator()
      await expect(
        o.speakStream(openSource, {
          speechSettings: cloudSettings(),
          providerSettings: { openai: { apiKey: "k" } },
          onError,
        })
      ).rejects.toThrow(/Failed to generate speech audio/)
      await flush()
      expect(onError).toHaveBeenCalledTimes(1)
      expect(o.getState().playbackState).toBe("error")
      expect(release).toHaveBeenCalledTimes(1)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })

  it("stops pulling tokens as soon as stop() is called", async () => {
    const release = jest.fn(async () => ({ value: undefined, done: true as const }))
    const neverEnding: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<string>>(() => {}),
        return: release,
      }),
    }
    const o = new TTSOrchestrator()
    const pending = o.speakStream(neverEnding, {
      speechSettings: cloudSettings(),
      providerSettings: { openai: { apiKey: "k" } },
    })
    await flush()
    o.stop()
    await expect(pending).resolves.toBeUndefined()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("suppresses speak and speakStream when host audio focus denies playback while allowing synthesize (BV06)", async () => {
    const prevHost = getTtsHost()
    setTtsHost({ ...prevHost, canStartPlayback: () => false })
    try {
      const o = new TTSOrchestrator()
      await o.speak("blocked during live voice", {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
      })
      expect(generateOpenAITTS).not.toHaveBeenCalled()
      expect(o.getState().playbackState).toBe("stopped")

      async function* tokens() {
        yield "blocked stream"
      }
      await o.speakStream(tokens(), {
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
      })
      expect(generateOpenAITTS).not.toHaveBeenCalled()

      // Non-playback synthesis (e.g. IM voice note) still runs.
      mockCache.mockImplementationOnce(async (_key, generate) => generate())
      ;(generateOpenAITTS as jest.Mock).mockResolvedValueOnce({
        success: true,
        audioData: new ArrayBuffer(8),
        mimeType: "audio/mpeg",
      })
      const synth = await o.synthesize("connector note", {
        provider: "openai",
        speechSettings: cloudSettings(),
        providerSettings: { openai: { apiKey: "k" } },
      })
      expect(synth.success).toBe(true)
      expect(generateOpenAITTS).toHaveBeenCalledTimes(1)
    } finally {
      setTtsHost(prevHost)
    }
  })
})
