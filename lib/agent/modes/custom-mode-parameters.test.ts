import { importedParameters, modeOverrides } from "./custom-mode-parameters"

it("resolves authored overrides before aliases, including zero", () => {
  expect(
    importedParameters.parse({
      model: "a",
      modelOverride: " b ",
      temperature: 1,
      temperatureOverride: 0,
      maxTokens: 32,
    })
  ).toEqual({ model: "b", temperature: 0, maxTokens: 32 })
})

it("allows clearing a preference without materializing the other fields", () => {
  expect(modeOverrides.parse({ maxTokensOverride: undefined })).toStrictEqual({
    maxTokensOverride: undefined,
  })
})
