import { petCardDictationEngine, petCardDictationPrefs } from "./dictation-prefs"

describe("the pet card's dictation settings", () => {
  it("recognises in the browser until the person chose an engine", () => {
    expect(petCardDictationPrefs(null)).toMatchObject({
      source: "browser",
      ready: true,
      autoFormat: false,
    })
  })

  it("is not ready until a provider engine has its model and the consent to upload", () => {
    const dictation = { source: "provider", providerId: "openai", modelId: "whisper-1" } as const
    expect(petCardDictationPrefs({ dictation }).ready).toBe(false)
    expect(
      petCardDictationPrefs({ dictation: { ...dictation, allowUpload: true, autoFormat: true } })
    ).toMatchObject({ ready: true, autoFormat: true })
  })

  it("hands the engine the language, microphone and model", () => {
    expect(
      petCardDictationEngine({
        sttLanguage: "zh-CN",
        selectedMicId: "mic",
        dictation: { source: "provider", providerId: "openai", modelId: "whisper-1" },
      })
    ).toEqual({
      source: "provider",
      language: "zh-CN",
      deviceId: "mic",
      providerId: "openai",
      modelId: "whisper-1",
    })
    expect(petCardDictationEngine({ dictation: { source: "local" } }).source).toBe("local")
  })
})
