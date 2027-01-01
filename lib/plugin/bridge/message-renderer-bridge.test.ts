import { clearAllMessagePartRenderers } from "@/lib/plugin/api/message-part-renderers"
import { loggers } from "@/lib/plugin/core/logger"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import { registerMessageRenderersForPlugin } from "./message-renderer-bridge"

// The ownership and loading contract is in `_shared/declared-renderers.test.tsx`.

afterEach(() => clearAllMessagePartRenderers())

it("refuses the part types the host owns, by name or by prefix", async () => {
  const error = jest.spyOn(loggers.manager, "error").mockImplementation(() => {})
  const messageRenderers = ["tool-call", "text", "dynamic-tool"].map((partType) => ({
    partType,
    entry: "r.js",
    export: "R",
  }))
  const importer = jest.fn()
  const result = await registerMessageRenderersForPlugin(
    { id: "p", messageRenderers } as PluginManifest,
    "/plugins/p",
    { importer }
  )
  expect(result.registered).toBe(0)
  expect(result.errors.map(({ key, message }) => [key, /reserved/.test(message)])).toEqual([
    ["tool-call", true],
    ["text", true],
    ["dynamic-tool", true],
  ])
  expect(importer).not.toHaveBeenCalled()
  error.mockRestore()
})

it("does nothing without a messageRenderers field", async () => {
  const result = await registerMessageRenderersForPlugin(
    { id: "p" } as PluginManifest,
    "/plugins/p",
    { importer: jest.fn() }
  )
  expect(result).toEqual({ registered: 0, errors: [] })
})
