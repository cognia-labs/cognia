import {
  clearAllToolResultRenderers,
  getToolResultRenderer,
} from "@/lib/plugin/api/tool-result-renderers"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import { registerToolRenderersForPlugin } from "./tool-renderer-bridge"

// The ownership and loading contract is in `_shared/declared-renderers.test.tsx`.

afterEach(() => clearAllToolResultRenderers())

it("claims the tool under every name a provider gives it", async () => {
  const toolRenderers = [{ toolName: " demo_lookup ", entry: "card.js", export: "DemoCard" }]
  await registerToolRenderersForPlugin({ id: "p", toolRenderers } as PluginManifest, "/plugins/p", {
    importer: jest.fn(),
  })
  for (const name of ["demo_lookup", "tool-mcp__cognia-plugin-tools__demo_lookup"])
    expect(getToolResultRenderer(name)?.toolName).toBe("demo_lookup")
})

it("does nothing without a toolRenderers field", async () => {
  const result = await registerToolRenderersForPlugin({ id: "p" } as PluginManifest, "/plugins/p", {
    importer: jest.fn(),
  })
  expect(result).toEqual({ registered: 0, errors: [] })
})
