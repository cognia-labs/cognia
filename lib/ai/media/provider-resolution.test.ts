import {
  assertSafeMediaPrompt,
  MediaGenerationError,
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
