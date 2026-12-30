/** @jest-environment node */
/**
 * What a boot starts on its own in a process without a page: the standalone
 * CLI runs the browser bundles under Node (P03).
 */
import "fake-indexeddb/auto"

import type { PluginManifest, PluginSource } from "@cognia/plugin-contract/types/plugin/index"
import { usePluginStore } from "@/stores/plugin-runtime"

import { InMemoryPluginLifecycleStateAdapter } from "./lifecycle-state"
import { PluginManager, type PluginManagerConfig } from "./manager"

type Startup = { restorePluginStates(): Promise<void> }

function discover(
  id: string,
  options: { source?: PluginSource; headless?: "supported" | "blocked" } = {}
) {
  const { source = "builtin", headless } = options
  const manifest: PluginManifest = {
    id,
    name: id,
    version: "1.0.0",
    description: "",
    type: "frontend",
    capabilities: ["tools"],
    main: "dist/index.js",
    activationEvents: ["startup"],
    runtimeCompatibility: {
      browser: { availability: "supported", entrypoint: "dist/index.js" },
      ...(headless === "blocked"
        ? { headless: { availability: "blocked" as const, reason: "needs a screen" } }
        : {}),
    },
  }
  usePluginStore.getState().discoverPluginsBatch([
    {
      manifest,
      source,
      path: source === "builtin" ? `builtin://${id}` : `/plugins/${id}`,
      autoInstall: true,
    },
  ])
}

function boot(config: Partial<PluginManagerConfig> = {}) {
  const manager = new PluginManager({
    pluginDirectory: "",
    runtimeProfile: "browser",
    lifecycleStateAdapter: new InMemoryPluginLifecycleStateAdapter(),
    ...config,
  })
  const started: string[] = []
  jest.spyOn(manager, "enablePlugin").mockImplementation(async (id) => {
    started.push(id)
    usePluginStore.getState().setPluginStatus(id, "enabled")
  })
  return { manager, started, restore: () => (manager as unknown as Startup).restorePluginStates() }
}

const onlySandboxTools: PluginManagerConfig["startupScope"] = (plugin) =>
  plugin.manifest.id === "cognia-sandboxed-tools"

beforeEach(() => usePluginStore.getState().reset())

describe("startup scope", () => {
  it("starts only the plugins in scope, and the rest when asked", async () => {
    discover("cognia-sandboxed-tools")
    discover("cognia-web-tools")
    const { manager, started, restore } = boot({ startupScope: onlySandboxTools })

    await restore()
    await manager.handleActivationEvent("startup")
    expect(started).toEqual(["cognia-sandboxed-tools"])
    expect(usePluginStore.getState().plugins["cognia-web-tools"]!.status).toBe("installed")

    await manager.startRemainingPlugins()
    expect(started).toEqual(["cognia-sandboxed-tools", "cognia-web-tools"])
    await manager.startRemainingPlugins()
    expect(started).toHaveLength(2)
  })

  it("still starts a plugin the person enabled", async () => {
    discover("cognia-sandboxed-tools")
    discover("cognia-web-tools")
    const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
    await lifecycleStateAdapter.write("cognia-web-tools", 0, { intent: "enabled" })
    const { started, restore } = boot({ startupScope: onlySandboxTools, lifecycleStateAdapter })
    await restore()
    expect(started.sort()).toEqual(["cognia-sandboxed-tools", "cognia-web-tools"])
  })

  it("starts every startup plugin without a scope", async () => {
    discover("cognia-sandboxed-tools")
    discover("cognia-web-tools")
    const { started, restore } = boot()
    await restore()
    expect(started.sort()).toEqual(["cognia-sandboxed-tools", "cognia-web-tools"])
  })
})

describe("a process without a page", () => {
  it("leaves out a plugin that needs a screen instead of failing to start it", async () => {
    discover("cognia-web-tools")
    discover("cognia-remote-desktop-vnc", { headless: "blocked" })
    const { manager, started, restore } = boot()
    await restore()
    await manager.handleActivationEvent("startup")
    expect(started).toEqual(["cognia-web-tools"])
  })

  it("says why when a person enables one anyway", async () => {
    discover("cognia-remote-desktop-vnc", { headless: "blocked" })
    const manager = new PluginManager({
      pluginDirectory: "",
      runtimeProfile: "browser",
      lifecycleStateAdapter: new InMemoryPluginLifecycleStateAdapter(),
    })
    await expect(manager.enablePlugin("cognia-remote-desktop-vnc")).rejects.toThrow(
      "runtime.headless.unsupported: needs a screen"
    )
  })
})
