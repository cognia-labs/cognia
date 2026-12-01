import {
  buildInterruptedReplyRecoveryPrompt,
  DEFAULT_LIVE_VOICE_TURN_CONTROL,
  isBackchannelUtterance,
  loadLiveVoiceTurnControlPrefs,
  saveLiveVoiceTurnControlPrefs,
} from "./turn-control"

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

describe("turn-control preference persistence (PG3)", () => {
  it("falls back to defaults when storage is absent and round-trips when present", () => {
    const store = new Map<string, string>()
    const original = globalThis.localStorage
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value)
        },
      },
    })
    try {
      expect(loadLiveVoiceTurnControlPrefs()).toEqual(DEFAULT_LIVE_VOICE_TURN_CONTROL)
      saveLiveVoiceTurnControlPrefs({ turnMode: "push-to-talk", interruptionMode: "confirm" })
      expect(loadLiveVoiceTurnControlPrefs()).toEqual({
        turnMode: "push-to-talk",
        interruptionMode: "confirm",
      })
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: original,
      })
    }
  })
})
