import { modelSupportsEffort } from "./reasoning-capability"

it("resolves reasoning for the requested provider before matching an id pattern", () => {
  expect(modelSupportsEffort("deepseek", "deepseek-reasoner")).toBe(true)
  expect(modelSupportsEffort("nano-gpt", "deepseek-reasoner")).toBe(false)
  expect(modelSupportsEffort("deepseek", "deepseek-chat")).toBe(false)
})
