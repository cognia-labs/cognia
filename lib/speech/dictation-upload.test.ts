import type { AppSettings } from "@cognia/agent-config-types"
import { dictationDestination, hasDictationConsent } from "./dictation-upload"

const settings = (baseURL = "https://example.org/api"): Partial<AppSettings> => ({
  providerSettings: {
    openai: {
      providerId: "openai",
      defaultModel: "gpt",
      enabled: true,
      apiKey: "private-key",
      baseURL,
    },
  },
  dictation: {
    source: "provider",
    providerId: "openai",
    modelId: "whisper-1",
    allowUpload: true,
  },
})

it("requires explicit consent for the current resolved destination and model", () => {
  const current = settings()
  expect(hasDictationConsent(current)).toBe(false)
  const grant = dictationDestination(current)
  expect(grant?.origin).toBe("https://example.org")
  expect(JSON.stringify(grant)).not.toContain("private-key")
  current.dictation!.uploadBinding = grant!.binding
  expect(hasDictationConsent(current)).toBe(true)
  expect(
    hasDictationConsent({ ...settings("https://example.org/other"), dictation: current.dictation })
  ).toBe(false)
  expect(
    hasDictationConsent({
      ...settings("https://new.example.org/api"),
      dictation: current.dictation,
    })
  ).toBe(false)
  current.dictation!.modelId = "gpt-live-transcribe"
  expect(hasDictationConsent(current)).toBe(false)
})
it("fails closed on unavailable or malformed endpoints", () => {
  expect(dictationDestination(null)).toBeUndefined()
  expect(dictationDestination(settings("bad URL"))).toBeUndefined()
})

it.each([
  ["mistral", "voxtral-mini-transcribe-realtime-3"],
  ["openai", "gpt-live-transcribe"],
])(
  "derives the secure live endpoint from %s without requiring an explicit base URL",
  (providerId, modelId) => {
    const prefs: Partial<AppSettings> = {
      providerSettings: {
        [providerId]: { providerId, defaultModel: "gpt", enabled: true, apiKey: "key" },
      },
      dictation: { source: "provider", providerId, modelId },
    }
    expect(dictationDestination(prefs)).toMatchObject({
      live: true,
      origin: expect.stringMatching(/^https:\/\//),
    })
  }
)
it.each(["http://example.org/api", "https://user:pass@example.org/v1"])(
  "rejects unsafe live endpoints before capture",
  (url) => {
    const prefs = settings(url)
    prefs.dictation!.modelId = "gpt-live-transcribe"
    expect(dictationDestination(prefs)).toBeUndefined()
  }
)
