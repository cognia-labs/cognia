import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { RuntimeStopOptions } from "@/lib/plugin/lifecycle/runtime-state"
import { replaceDiskPlugin } from "./host"
import { makeHostManager } from "./host-manager"

// The data version check has its own tests, against a real database.
jest.mock("@/lib/plugin/dexie/data-rollback", () => ({
  assertPackageReadsPluginData: jest.fn(async () => undefined),
}))

function manifest(id: string, tools?: unknown[]): PluginManifest {
  return {
    id,
    name: `${id}-name`,
    version: "1.0.0",
    description: "",
    type: "frontend",
    ...(tools ? { tools } : {}),
  } as unknown as PluginManifest
}

describe("makeHostManager", () => {
  it("delegates lifecycle calls to the injected manager", async () => {
    const calls: string[] = []
    const hm = makeHostManager({
      manager: {
        getPluginLifecycleState: async (id) => ({ intent: id === "x" ? "disabled" : "enabled" }),
        registerDiskPlugin: async (m, dir) => void calls.push(`register:${m.id}@${dir}`),
        assertPluginRecorded: async (id, version) => void calls.push(`recorded:${id}@${version}`),
        loadPlugin: async (id) => void calls.push(`load:${id}`),
        enablePlugin: async (id, reason) => void calls.push(`enable:${id}:${reason}`),
        disablePlugin: async (id, reason) => void calls.push(`disable:${id}:${reason}`),
        suspendPlugin: async (id, reason) => void calls.push(`suspend:${id}:${reason}`),
        setPluginIntent: async (id, intent) => void calls.push(`intent:${id}:${intent}`),
        unloadPlugin: async (id) => void calls.push(`unload:${id}`),
        reloadPlugin: async (id, reason) => void calls.push(`reload:${id}:${reason}`),
        withPluginPackageMutation: async (id, operation) => {
          calls.push(`mutate:${id}`)
          return operation()
        },
        reservePluginRuntimeGraph: (id) => {
          calls.push(`reserve:${id}`)
          return { managerId: "m", pluginId: id, token: 1 }
        },
        releasePluginRuntimeGraph: () => {
          calls.push("release")
          return true
        },
      },
      getPlugins: () => ({}),
    })
    await expect(hm.getPluginLifecycleState?.("x")).resolves.toMatchObject({ intent: "disabled" })
    await hm.registerDiskPlugin(manifest("x"), "/d/x")
    await hm.assertPluginRecorded("x", "1.0.0")
    await hm.loadPlugin("x")
    await hm.enablePlugin("x", "r1")
    await hm.disablePlugin("x", "r2")
    await hm.suspendPlugin("x", "r3")
    await hm.setPluginIntent("x", "disabled")
    await hm.unloadPlugin("x")
    await hm.reloadPlugin("x", "cli-reload")
    expect(await hm.withPluginPackageMutation("x", async () => 7)).toBe(7)
    hm.releasePluginRuntimeGraph(hm.reservePluginRuntimeGraph("x"))
    expect(calls).toEqual([
      "register:x@/d/x",
      "recorded:x@1.0.0",
      "load:x",
      "enable:x:r1",
      "disable:x:r2",
      "suspend:x:r3",
      "intent:x:disabled",
      "unload:x",
      "reload:x:cli-reload",
      "mutate:x",
      "reserve:x",
      "release",
    ])
  })

  it("preserves temporary replacement stops and the exact graph holds through the CLI", async () => {
    const hold = { managerId: "cli", pluginId: "demo", token: 7 }
    const manager = {
      registerDiskPlugin: jest.fn(),
      assertPluginRecorded: jest.fn(),
      loadPlugin: jest.fn(),
      enablePlugin: jest.fn(),
      disablePlugin: jest.fn(
        async (_id: string, _reason?: string, _options?: RuntimeStopOptions) => undefined
      ),
      suspendPlugin: jest.fn(),
      unloadPlugin: jest.fn(async (_id: string, _options?: RuntimeStopOptions) => undefined),
      setPluginIntent: jest.fn(),
      reloadPlugin: jest.fn(),
      reservePluginRuntimeGraph: jest.fn(() => hold),
      releasePluginRuntimeGraph: jest.fn(() => true),
      withPluginPackageMutation: <T>(_id: string, operation: () => Promise<T>) => operation(),
    }
    const host = makeHostManager({
      manager,
      getPlugins: () => ({
        demo: { manifest: manifest("demo"), path: "/plugins/demo", status: "enabled" },
      }),
    })
    await replaceDiskPlugin(
      { id: "demo", dir: "/plugins/demo", manifest: manifest("demo"), commit: jest.fn() },
      { manager: host }
    )
    expect(manager.disablePlugin).toHaveBeenCalledWith("demo", "cli-update", { temporary: true })
    expect(manager.unloadPlugin).toHaveBeenCalledWith("demo", { temporary: true })
    expect(manager.enablePlugin).toHaveBeenCalledWith("demo", "cli-update")
    expect(manager.releasePluginRuntimeGraph).toHaveBeenCalledWith(hold)

    const options = { temporary: true, reservations: [{ ...hold, pluginId: "other", token: 8 }] }
    await host.disablePlugin("demo", "swap", options)
    await host.unloadPlugin("demo", options)
    expect(manager.disablePlugin.mock.calls[1][2]).toBe(options)
    expect(manager.unloadPlugin.mock.calls[1][1]).toBe(options)
    const restoring = { reservations: options.reservations }
    await host.enablePlugin("demo", "restore", restoring)
    await host.suspendPlugin("demo", "restore", restoring)
    expect(manager.enablePlugin).toHaveBeenLastCalledWith("demo", "restore", restoring)
    expect(manager.suspendPlugin).toHaveBeenLastCalledWith("demo", "restore", restoring)

    await host.setPluginIntent("demo", "disabled")
    await host.disablePlugin("demo", "manual")
    await host.unloadPlugin("demo")
    expect(manager.setPluginIntent).toHaveBeenCalledWith("demo", "disabled", "cli-command")
    expect(manager.disablePlugin).toHaveBeenLastCalledWith("demo", "manual")
    expect(manager.unloadPlugin).toHaveBeenLastCalledWith("demo")
  })

  it("projects the store plugin map into list rows (tool count from manifest)", () => {
    const hm = makeHostManager({
      manager: {} as never,
      getPlugins: () => ({
        a: {
          manifest: manifest("a", [{ name: "t1" }, { name: "t2" }]),
          path: "/d/a",
          status: "enabled",
        },
        b: { manifest: manifest("b"), path: "builtin://b", status: "disabled" },
      }),
    })
    const rows = hm.list()
    expect(rows.find((r) => r.id === "a")).toMatchObject({
      name: "a-name",
      version: "1.0.0",
      type: "frontend",
      path: "/d/a",
      status: "enabled",
    })
    expect(rows.find((r) => r.id === "a")?.tools).toHaveLength(2)
    expect(rows.find((r) => r.id === "b")?.tools).toEqual([])
  })
})
