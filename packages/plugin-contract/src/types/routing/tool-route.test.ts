import { DEFAULT_SEMANTIC_TOOL_ROUTING as sharedDefaults } from "@cognia/provider-types/tool-route"
import { DEFAULT_SEMANTIC_TOOL_ROUTING } from "./tool-route"

it("uses the provider defaults for plugin tool routes", () => {
  expect(DEFAULT_SEMANTIC_TOOL_ROUTING).toBe(sharedDefaults)
})
