import {
  assertSafeMediaPrompt,
  MediaGenerationError,
  resolveMediaProvider,
  resolveVideoProvider,
} from "./provider-resolution"

it("keeps the same media error identity and refuses unsupported or absent providers", () => {
  const snapshot = { defaultProvider: undefined, providers: {}, customProviders: [] }
  expect(() => resolveVideoProvider(snapshot, "unsupported")).toThrow(MediaGenerationError)
  expect(() => resolveVideoProvider(snapshot)).toThrow(
    expect.objectContaining({ code: "NO_PROVIDER" })
  )
  expect(() => assertSafeMediaPrompt("A sunset over the mountains")).not.toThrow()
})

it("chooses only providers the data policy allows, and always takes a named one", () => {
  const row = { enabled: true, apiKey: "k" }
  const snapshot = {
    defaultProvider: "openai",
    providers: { openai: row, xai: row },
    customProviders: [],
  }
  const notOpenai = (id: string) => id !== "openai"
  expect(resolveMediaProvider(snapshot, "image").providerId).toBe("openai")
  expect(resolveMediaProvider(snapshot, "image", undefined, notOpenai).providerId).toBe("xai")
  expect(resolveMediaProvider(snapshot, "image", "openai", notOpenai).providerId).toBe("openai")
  expect(() => resolveMediaProvider(snapshot, "image", undefined, () => false)).toThrow(
    expect.objectContaining({ code: "NO_PROVIDER" })
  )
})
