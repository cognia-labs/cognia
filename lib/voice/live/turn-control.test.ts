import {
  buildInterruptedReplyRecoveryPrompt,
  buildLiveVoiceTurnDetection,
  buildLiveVoiceTurnProviderOptions,
  DEFAULT_LIVE_VOICE_TURN_CONTROL,
  isBackchannelUtterance,
  readLiveVoiceTurnControlPrefs,
  resolveEffectiveTurnMode,
  withLiveVoiceTurnControlPrefs,
} from "./turn-control"
import { getLiveVoiceCapabilities } from "./adapter-registry"

describe("isBackchannelUtterance (PG3)", () => {
  it.each([
    "嗯",
    "嗯嗯。",
    "好的！",
    "对对",
    "继续…",
    "uh-huh",
    "Mm-hmm.",
    "Okay!",
    "got it",
    "  I see. ",
  ])("classifies %j as a backchannel", (phrase) => {
    expect(isBackchannelUtterance(phrase)).toBe(true)
  })

  it.each([
    "",
    "   ",
    "等一下，换个方案",
    "Wait, stop and check the second file",
    "好的，但是把时间改成明天下午三点",
    "No, cancel that",
  ])("does not classify substantive speech %j as a backchannel", (phrase) => {
    expect(isBackchannelUtterance(phrase)).toBe(false)
  })
})

describe("buildInterruptedReplyRecoveryPrompt (PG3)", () => {
  it("quotes the tail of an interrupted assistant draft", () => {
    expect(buildInterruptedReplyRecoveryPrompt("First step is to verify tests.")).toContain(
      "First step is to verify tests."
    )
    expect(buildInterruptedReplyRecoveryPrompt("   ")).toMatch(/continue your previous response/i)
  })
})

describe("settings-backed turn-control preferences (PG3)", () => {
  it("normalizes missing or unknown settings to defaults and merges patches cleanly", () => {
    expect(readLiveVoiceTurnControlPrefs(undefined)).toEqual(DEFAULT_LIVE_VOICE_TURN_CONTROL)
    expect(readLiveVoiceTurnControlPrefs({ turnMode: "unknown", interruptionMode: 123 })).toEqual(
      DEFAULT_LIVE_VOICE_TURN_CONTROL
    )

    const merged = withLiveVoiceTurnControlPrefs(
      { enabled: true, region: "global" },
      { turnMode: "push-to-talk", interruptionMode: "confirm" }
    )
    expect(merged).toMatchObject({
      enabled: true,
      region: "global",
      turnMode: "push-to-talk",
      interruptionMode: "confirm",
    })
    expect(readLiveVoiceTurnControlPrefs(merged)).toEqual({
      turnMode: "push-to-talk",
      interruptionMode: "confirm",
    })
  })
})

describe("provider-aware turnDetection & interruption options (PG3)", () => {
  it("emits { type: 'disabled' } for push-to-talk on supported providers and clamps unsupported ones to VAD", () => {
    expect(
      buildLiveVoiceTurnDetection({
        provider: "openai",
        capabilities: getLiveVoiceCapabilities("openai"),
        turnMode: "push-to-talk",
      })
    ).toEqual({ type: "disabled" })

    expect(
      buildLiveVoiceTurnDetection({
        provider: "xai",
        capabilities: getLiveVoiceCapabilities("xai"),
        turnMode: "push-to-talk",
      })
    ).toEqual({ type: "disabled" })

    // Doubao & Google do not support push-to-talk commit — clamp honestly to VAD.
    expect(resolveEffectiveTurnMode("push-to-talk", getLiveVoiceCapabilities("doubao"))).toBe("vad")
    expect(resolveEffectiveTurnMode("push-to-talk", getLiveVoiceCapabilities("google"))).toBe("vad")
    expect(
      buildLiveVoiceTurnDetection({
        provider: "google",
        capabilities: getLiveVoiceCapabilities("google"),
        turnMode: "push-to-talk",
      })
    ).toEqual({ type: "server-vad" })
  })

  it("disables server auto-cancel for confirm/off on supported providers", () => {
    expect(
      buildLiveVoiceTurnProviderOptions({
        provider: "openai",
        capabilities: getLiveVoiceCapabilities("openai"),
        turnMode: "vad",
        interruptionMode: "confirm",
      })
    ).toEqual({ interruptResponse: false })

    expect(
      buildLiveVoiceTurnProviderOptions({
        provider: "baidu",
        capabilities: getLiveVoiceCapabilities("baidu"),
        turnMode: "vad",
        interruptionMode: "off",
      })
    ).toEqual({ interruptResponse: false })

    expect(
      buildLiveVoiceTurnProviderOptions({
        provider: "google",
        capabilities: getLiveVoiceCapabilities("google"),
        turnMode: "vad",
        interruptionMode: "off",
      })
    ).toEqual({ realtimeInputConfig: { activityHandling: "NO_INTERRUPTION" } })

    expect(
      buildLiveVoiceTurnProviderOptions({
        provider: "openai",
        capabilities: getLiveVoiceCapabilities("openai"),
        turnMode: "vad",
        interruptionMode: "immediate",
      })
    ).toBeUndefined()
  })
})
