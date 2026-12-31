import { readDesktopTaskModel, withDesktopTaskModel } from "./desktop-model"

const model = { providerId: "anthropic", modelId: "claude-opus-5-6" }

it("is kept beside the other live voice settings, and taken away again", () => {
  const chosen = withDesktopTaskModel({ enabled: true, instructions: "Be brief." }, model)
  expect(readDesktopTaskModel(chosen)).toEqual(model)
  expect(chosen).toMatchObject({ enabled: true, instructions: "Be brief." })
  expect(withDesktopTaskModel(chosen, null)).toEqual({ enabled: true, instructions: "Be brief." })
})

it.each([
  undefined,
  {},
  { desktopModel: null },
  { desktopModel: { providerId: "anthropic" } },
  { desktopModel: { providerId: "", modelId: "auto" } },
])("names no model for %j", (settings) => {
  expect(readDesktopTaskModel(settings)).toBeUndefined()
})
