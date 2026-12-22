import en from "@/i18n/messages/en.json"

import { dictationErrorMessageKey } from "./dictation-errors"

describe("dictationErrorMessageKey", () => {
  it.each([
    ["not-allowed", "errors.permissionDenied"],
    ["no-speech", "errors.noSpeech"],
    ["dictation-consent-required", "configureProvider"],
    ["dictation-provider-unsupported", "providerFailed"],
    ["dictation-model-failed", "modelFailed"],
    ["dictation-too-long", "tooLong"],
    ["unsupported", "errors.unsupported"],
    ["dictation-audio-ended", "errors.noMicrophone"],
    ["network", "errors.generic"],
  ])("maps %s to words that exist", (code, key) => {
    expect(dictationErrorMessageKey(code)).toBe(key)
    const message = key
      .split(".")
      .reduce<unknown>(
        (node, part) => (node as Record<string, unknown>)[part],
        en.chat.composer.voice
      )
    expect(typeof message).toBe("string")
  })
})
