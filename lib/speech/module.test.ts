import speechModule from "./module"

describe("speech module manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(speechModule).toMatchObject({ id: "speech", kind: "module", stage: "stable" })
    expect(speechModule.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("provides the speech port from its own implementation file", async () => {
    expect(speechModule.provides?.map((provision) => provision.port)).toEqual(["speech"])
    jest.doMock("./port", () => ({ port: { marker: true } }))
    const loaded = await speechModule.provides![0].load()
    expect(loaded.port).toEqual({ marker: true })
  })

  it("owns read-aloud and live voice, with their UI and native bridge", () => {
    expect(speechModule.owns).toEqual(
      expect.arrayContaining(["lib/tts/", "lib/voice/", "hooks/voice/", "lib/tauri/voice-live.ts"])
    )
  })

  it("lists as public only what other modules open: live voice, the voice test, its settings, keys, microphone and calls", () => {
    expect(speechModule.api).toEqual([
      "components/chat/composer/live-voice-dialog.tsx",
      "components/chat/composer/live-voice/live-voice-button.tsx",
      "lib/voice/live/call-request.ts",
      "components/settings/speech/dictation-settings.tsx",
      "components/settings/speech/microphone-selector.tsx",
      "components/settings/speech/test-tts-button.tsx",
      "lib/speech/provider-keys.ts",
      "lib/speech/settings.ts",
      "components/chat/composer/live-voice/hold-to-talk-button.tsx",
      "components/chat/composer/live-voice/messages.ts",
      "hooks/voice/use-live-voice.ts",
      "lib/voice/live/availability.ts",
      "lib/voice/live/call-client.ts",
      "lib/voice/live/call-host.ts",
      "lib/voice/live/call.ts",
      "lib/voice/live/capture.ts",
      "lib/voice/live/controller.ts",
      "lib/voice/live/reducer.ts",
      "lib/voice/live/turn-control.ts",
    ])
  })

  it("claims every read-aloud, voice input and live voice key for its settings section", () => {
    const keys = speechModule.settings.keys
    expect("section" in speechModule.settings).toBe(false)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual(
      expect.arrayContaining([
        "ttsEnabled",
        "ttsProvider",
        "sttLanguage",
        "dictation",
        "liveVoice",
        "ttsCustomSSML",
        "ttsPronunciationDictionary",
      ])
    )
  })
})
