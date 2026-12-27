import type { PluginContributionBackend } from "./plugin"
import type { PluginProtocolAdapterDef } from "./plugin-protocol-adapter"

it("accepts exactly the contribution backends supported by the plugin host", () => {
  type AdapterBackend = NonNullable<PluginProtocolAdapterDef["backend"]>
  const backends: Record<AdapterBackend, PluginContributionBackend> = {
    js: "js",
    python: "python",
  }
  const host: Record<PluginContributionBackend, AdapterBackend> = backends

  expect(Object.keys(host)).toEqual(Object.values(host))
})
