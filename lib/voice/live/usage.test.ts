import { LIVE_VOICE_CAPABILITIES, OPENAI_LIVE_CAPABILITIES } from "./adapter-registry"
import {
  applyLiveVoiceUsage,
  createEmptyLiveVoiceUsage,
  describeLiveVoice,
  recordLiveVoiceUsageLedger,
} from "./usage"

describe("applyLiveVoiceUsage (PG4)", () => {
  it("sums incremental per-response usage across turns", () => {
    const first = applyLiveVoiceUsage(
      undefined,
      { inputTokens: 120, outputTokens: 80, inputAudioTokens: 100, outputAudioTokens: 60 },
      "increment"
    )
    const second = applyLiveVoiceUsage(
      first,
      { inputTokens: 50, outputTokens: 40, cachedInputTokens: 20 },
      "increment"
    )

    expect(second).toEqual({
      inputTokens: 170,
      outputTokens: 120,
      cachedInputTokens: 20,
      inputAudioTokens: 100,
      outputAudioTokens: 60,
      inputTextTokens: 0,
      outputTextTokens: 0,
      seconds: 0,
      hasData: true,
    })
  })

  it("keeps cumulative snapshots monotonic instead of summing them", () => {
    const first = applyLiveVoiceUsage(undefined, { seconds: 15 }, "snapshot")
    const second = applyLiveVoiceUsage(first, { seconds: 42 }, "snapshot")
    const stale = applyLiveVoiceUsage(second, { seconds: 30 }, "snapshot")

    expect(stale?.seconds).toBe(42)
  })

  it("returns the exact same reference when incoming usage has no numeric fields", () => {
    const base = createEmptyLiveVoiceUsage()
    expect(applyLiveVoiceUsage(base, {}, "increment")).toBe(base)
    expect(applyLiveVoiceUsage(base, undefined, "snapshot")).toBe(base)
  })
})

describe("recordLiveVoiceUsageLedger (PG4)", () => {
  it("records token-metered turns idempotently into the shared usage ledger", async () => {
    const recordSurfaceUsage = jest.fn().mockResolvedValue(null)

    await recordLiveVoiceUsageLedger({
      callId: "call-1",
      operationKey: "resp-1",
      sessionId: "chat-1",
      provider: "openai",
      model: "gpt-realtime-2.1",
      usage: { inputTokens: 200, outputTokens: 90, cachedInputTokens: 40 },
      recordSurfaceUsage,
    })

    expect(recordSurfaceUsage).toHaveBeenCalledWith({
      surface: "tts",
      operationId: "live-voice:call-1:resp-1",
      sessionId: "chat-1",
      usage: {
        providerId: "openai",
        model: "gpt-realtime-2.1",
        inputTokens: 200,
        outputTokens: 90,
        cacheReadTokens: 40,
      },
    })
  })

  it("records duration-only sessions with costKnown: false and allowEmpty: true", async () => {
    const recordSurfaceUsage = jest.fn().mockResolvedValue(null)

    await recordLiveVoiceUsageLedger({
      callId: "call-2",
      operationKey: "session-closed",
      provider: "google",
      model: "gemini-2.5-flash-native-audio-latest",
      usage: { seconds: 38 },
      recordSurfaceUsage,
    })

    expect(recordSurfaceUsage).toHaveBeenCalledWith({
      surface: "tts",
      operationId: "live-voice:call-2:session-closed",
      scopeId: "live-voice",
      usage: {
        providerId: "google",
        model: "gemini-2.5-flash-native-audio-latest",
        costUsd: 0,
        costSource: "unknown",
        costKnown: false,
      },
      allowEmpty: true,
    })
  })

  it("skips writing empty zero-usage rows and absorbs ledger failures", async () => {
    const recordSurfaceUsage = jest.fn().mockRejectedValue(new Error("db closed"))
    await recordLiveVoiceUsageLedger({
      callId: "call-3",
      operationKey: "empty",
      provider: "openai",
      model: "gpt-realtime-2.1",
      usage: {},
      recordSurfaceUsage,
    })
    expect(recordSurfaceUsage).not.toHaveBeenCalled()

    await expect(
      recordLiveVoiceUsageLedger({
        callId: "call-3",
        operationKey: "resp-err",
        provider: "openai",
        model: "gpt-realtime-2.1",
        usage: { inputTokens: 10 },
        recordSurfaceUsage,
      })
    ).resolves.toBeUndefined()
  })
})

describe("describeLiveVoice", () => {
  const where = { provider: "openai", modelOrResource: "m", region: "global" } as const

  it("takes for given what a table does not deny", () => {
    expect(describeLiveVoice({ ...where, capabilities: LIVE_VOICE_CAPABILITIES.openai })).toEqual({
      ...where,
      transport: "browser",
      supportsTools: true,
      handsOver: false,
      continuous: false,
      supportsContextSeed: true,
      supportsTextInput: true,
      supportsPushToTalk: true,
      supportsNonInterruptingVad: true,
    })
  })

  it("tells what a model without tools does instead", () => {
    expect(describeLiveVoice({ ...where, capabilities: OPENAI_LIVE_CAPABILITIES })).toMatchObject({
      transport: "native",
      supportsTools: false,
      handsOver: true,
      continuous: true,
      supportsPushToTalk: false,
      supportsNonInterruptingVad: false,
    })
  })
})
