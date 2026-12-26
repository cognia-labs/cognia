/** @jest-environment node */
import { isHostAgentCatalogAnswer } from "./protocol"

const tool = { pluginId: "p", name: "t", description: "", jsonSchema: {} }
const skill = { pluginId: "p", id: "s", name: "S", description: "", markdown: "Do it" }

it("accepts a catalog and an unchanged answer", () => {
  expect(isHostAgentCatalogAnswer({ revision: "r", tools: [tool], skills: [skill] })).toBe(true)
  expect(isHostAgentCatalogAnswer({ revision: "r", unchanged: true })).toBe(true)
})

it.each([
  null,
  "text",
  {},
  { revision: "r" },
  { revision: "r", tools: [], skills: null },
  { revision: "r", tools: [{ ...tool, jsonSchema: "object" }], skills: [] },
  { revision: "r", tools: [], skills: [{ ...skill, markdown: undefined }] },
])("refuses %j", (value) => {
  expect(isHostAgentCatalogAnswer(value)).toBe(false)
})
