/** @jest-environment node */

import type { DiskPluginEntry } from "../plugin/host"
import type { PluginRuntimeResult } from "../plugin/plugin-runtime"
import type { PluginGraphReservation } from "@/lib/plugin/core/lifecycle-coordinator"
import type { PluginIntent } from "@/lib/plugin/core/lifecycle-state"
import { contractViolations, scenariosFor } from "@/lib/plugin/lifecycle/contract"
import {
  __resetExpectedRuntimeEventsForTests,
  expectRuntimeEvent,
  provideHeadlessPackageRegistration,
} from "@/lib/plugin/lifecycle/host-package-change"
import { runtimeResumeStateOf, type RuntimeResumeState } from "@/lib/plugin/lifecycle/runtime-state"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { VsCodeActivationEvent } from "@cognia/plugin-contract/types/plugin/plugin-vscode"
import { createNodePluginRuntimeAdapter } from "./plugin-runtime-adapter"

const withdrawRegistration = jest.fn()
jest.mock("@/lib/plugin/lifecycle/host-package-change", () => ({
  ...jest.requireActual("@/lib/plugin/lifecycle/host-package-change"),
  provideHeadlessPackageRegistration: jest.fn(() => withdrawRegistration),
}))

const manifest = {
  id: "demo",
  name: "Demo",
  description: "Demo plugin",
  version: "1.0.0",
  type: "frontend" as const,
  main: "index.js",
  capabilities: [],
}

type FakeStatus = "installed" | "loaded" | "enabled" | "disabled" | "suspended"

/**
 * A manager whose status moves the way the real lifecycle's does, so a test
 * can read the runtime state a reconcile left behind.
 */
function fakeManager(
  initial: { status: FakeStatus; version: string } | undefined,
  intent: PluginIntent = "auto"
) {
  const state: { status: FakeStatus | undefined; registered: string | undefined } = {
    status: initial?.status,
    registered: initial?.version,
  }
  const events: string[] = []
  let restartRequired: string | undefined
  const manager = {
    events,
    state,
    registerDiskPlugin: jest.fn(async (registered: PluginManifest) => {
      events.push(`register@${registered.version}`)
      state.registered = registered.version
      if (state.status === undefined) state.status = "installed"
    }),
    assertPluginRecorded: jest.fn(async (_id: string, version: string) => {
      if (state.registered !== version) throw new Error(`${version} is not registered`)
    }),
    getPlugin: jest.fn((_id: string) =>
      state.status === undefined ? undefined : { status: state.status }
    ),
    getPluginLifecycleState: jest.fn(async (_id: string) => ({ intent })),
    setRestartRequired: jest.fn(async (_id: string, message?: string) => {
      restartRequired = message
    }),
    restartRequired: () => restartRequired,
    loadPlugin: jest.fn(async (_id: string) => {
      events.push("load")
      state.status = "loaded"
    }),
    enablePlugin: jest.fn(async (_id: string, _reason?: string) => {
      events.push("enable")
      state.status = "enabled"
    }),
    disablePlugin: jest.fn(async (_id: string, _reason?: string) => {
      events.push("disable")
      state.status = "disabled"
    }),
    suspendPlugin: jest.fn(async (_id: string, _reason?: string) => {
      events.push("suspend")
      state.status = "suspended"
    }),
    unloadPlugin: jest.fn(async (_id: string) => {
      events.push("unload")
      if (state.status !== undefined) state.status = "installed"
    }),
    reservePluginRuntimeGraph: jest.fn((pluginId: string): PluginGraphReservation => ({
      managerId: "node",
      pluginId,
      token: 1,
    })),
    releasePluginRuntimeGraph: jest.fn(() => true),
    withPluginPackageMutation: <T>(_id: string, operation: () => Promise<T>): Promise<T> =>
      operation(),
  }
  return manager
}

function harness(
  entry: DiskPluginEntry | null = { id: "demo", dir: "/data/demo", manifest, supported: true },
  manager = fakeManager({ status: "enabled", version: "1.0.0" })
) {
  const store = {
    plugins: { demo: { status: "enabled" } } as Record<string, { status: string }>,
    uninstallPlugin: jest.fn(async () => undefined),
  }
  const dispose = jest.fn(async () => undefined)
  const prepareStop = jest.fn(async () => ["demo"])
  const adapter = createNodePluginRuntimeAdapter({
    ensure: async () => ({ ok: true, toolCount: 1 }),
    disabled: () => new Set(),
    discover: async () => (entry ? [entry] : []),
    manager: async () => manager,
    store: async () => store,
    prepareStop,
    dispose,
  })
  return { adapter, manager, store, prepareStop, dispose }
}

beforeEach(() => {
  __resetExpectedRuntimeEventsForTests()
})

it("fails startup visibly when the canonical PluginManager cannot boot", async () => {
  const adapter = createNodePluginRuntimeAdapter({
    ensure: async () => ({ ok: false, toolCount: 0, error: "indexeddb unavailable" }),
  })
  await expect(adapter.start()).rejects.toThrow("indexeddb unavailable")
})

it("does not construct a manager to clean up an early bootstrap failure", async () => {
  const manager = jest.fn(async () => fakeManager(undefined))
  const adapter = createNodePluginRuntimeAdapter({
    ensure: async () => ({ ok: false, toolCount: 0, error: "indexeddb unavailable" }),
    prepareStop: async () => [],
    manager,
    dispose: jest.fn(),
  })
  await expect(adapter.start()).rejects.toThrow("indexeddb unavailable")
  expect(manager).not.toHaveBeenCalled()
})

it.each(["failed", "threw", "retry"] as const)(
  "releases a partially initialized owner after a bootstrap error (%s)",
  async (failure) => {
    const manager = fakeManager({ status: "enabled", version: "1.0.0" })
    const ensure = jest
      .fn<Promise<PluginRuntimeResult>, []>()
      .mockResolvedValue({ ok: true, toolCount: 1 })
    if (failure === "threw") ensure.mockRejectedValueOnce(new Error("bootstrap refused"))
    else ensure.mockResolvedValueOnce({ ok: false, toolCount: 0, error: "bootstrap refused" })
    const dispose = jest.fn(async () => undefined)
    const discover = jest.fn(async () => [])
    const adapter = createNodePluginRuntimeAdapter({
      ensure,
      disabled: () => new Set(),
      manager: async () => manager,
      store: async () => ({ plugins: {}, uninstallPlugin: jest.fn() }),
      discover,
      prepareStop: async () => ["demo"],
      dispose,
    })
    if (failure === "retry") {
      manager.unloadPlugin.mockRejectedValueOnce(new Error("owner still busy"))
      await expect(adapter.start()).rejects.toMatchObject({
        errors: [new Error("bootstrap refused"), new Error("owner still busy")],
      })
      expect(dispose).not.toHaveBeenCalled()
    } else {
      await expect(adapter.start()).rejects.toThrow("bootstrap refused")
      expect(dispose).toHaveBeenCalledTimes(1)
    }
    expect(manager.unloadPlugin).toHaveBeenCalledWith("demo", { temporary: true })
    expect(discover).not.toHaveBeenCalled()
    expect(provideHeadlessPackageRegistration).not.toHaveBeenCalled()
    await adapter.start()
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(ensure.mock.invocationCallOrder[1])
    expect(discover).toHaveBeenCalledTimes(1)
    await adapter.stop?.()
    expect(dispose).toHaveBeenCalledTimes(2)
  }
)

it("registers and activates persisted WASM plugins during brain startup", async () => {
  const wasmEntry: DiskPluginEntry = {
    id: "demo",
    dir: "/data/demo",
    manifest: {
      ...manifest,
      type: "wasm",
      main: undefined,
      wasmMain: "plugin.wasm",
      wasm: { apiVersion: "0.1.0" },
      runtimeCompatibility: { tauri: { availability: "supported" } },
    },
    supported: false,
  }
  const { adapter, manager } = harness(wasmEntry, fakeManager(undefined))

  await adapter.start()

  expect(manager.registerDiskPlugin).toHaveBeenCalledWith(wasmEntry.manifest, "/data/demo")
  expect(manager.enablePlugin).toHaveBeenCalledWith("demo", "headless-reconcile")
  expect(manager.state.status).toBe("enabled")
})

it.each([
  {
    type: "python" as const,
    manifest: {
      ...manifest,
      type: "python" as const,
      main: undefined,
      pythonMain: "main.py",
      runtimeCompatibility: { tauri: { availability: "supported" as const } },
    },
  },
  {
    type: "hybrid" as const,
    manifest: {
      ...manifest,
      type: "hybrid" as const,
      pythonMain: "main.py",
      runtimeCompatibility: { tauri: { availability: "supported" as const } },
    },
  },
  {
    type: "vscode-extension" as const,
    manifest: {
      ...manifest,
      type: "vscode-extension" as const,
      main: undefined,
      vscodeMain: "extension.js",
      vscodeExtension: {
        identifier: "demo",
        version: "1.0.0",
        engineVscode: ">=1.90.0",
        vsixSha256: "a".repeat(64),
        source: "vsix-upload" as const,
        bundleFormat: "cjs" as const,
        activationEvents: ["*" as VsCodeActivationEvent],
      },
      runtimeCompatibility: { tauri: { availability: "supported" as const } },
    },
  },
])("registers and activates persisted $type plugins during brain startup", async ({ manifest }) => {
  const entry: DiskPluginEntry = {
    id: "demo",
    dir: "/data/demo",
    manifest,
    supported: false,
  }
  const { adapter, manager } = harness(entry, fakeManager(undefined))

  await adapter.start()

  expect(manager.registerDiskPlugin).toHaveBeenCalledWith(entry.manifest, "/data/demo")
  expect(manager.enablePlugin).toHaveBeenCalledWith("demo", "headless-reconcile")
})

it("stops a running plugin, registers the package on disk, then brings it back", async () => {
  const { adapter, manager } = harness()
  await adapter.reconcile({ action: "restored", pluginId: "demo", accountId: "account-a" })
  expect(manager.events).toEqual(["disable", "unload", "register@1.0.0", "enable"])
  expect(manager.disablePlugin).toHaveBeenCalledWith("demo", "headless-reconcile", {
    temporary: true,
  })
  expect(manager.unloadPlugin).toHaveBeenCalledWith("demo", { temporary: true })
  expect(manager.registerDiskPlugin).toHaveBeenCalledWith(manifest, "/data/demo")
})

it("never starts a plugin whose durable intent is disabled", async () => {
  const python: DiskPluginEntry = {
    id: "demo",
    dir: "/data/demo",
    manifest: { ...manifest, type: "python", main: undefined, pythonMain: "main.py" },
    supported: false,
  }
  const fresh = harness(python, fakeManager(undefined, "disabled"))
  await fresh.adapter.start()
  expect(fresh.manager.events).toEqual(["register@1.0.0"])
  expect(fresh.manager.enablePlugin).not.toHaveBeenCalled()

  const updated = harness(
    undefined,
    fakeManager({ status: "disabled", version: "0.9.0" }, "disabled")
  )
  await updated.adapter.reconcile({ action: "installed", pluginId: "demo" })
  expect(updated.manager.events).toEqual(["unload", "register@1.0.0"])
  expect(updated.manager.state.status).toBe("installed")
})

it("skips an event for a change this Host's own arm already applied", async () => {
  const { adapter, manager } = harness()
  expectRuntimeEvent("demo")
  await adapter.reconcile({ action: "installed", pluginId: "demo" })
  expect(manager.events).toEqual([])
  // Only that one event: the next is a change the brain has not seen.
  await adapter.reconcile({ action: "installed", pluginId: "demo" })
  expect(manager.events).toEqual(["disable", "unload", "register@1.0.0", "enable"])
})

it("lends the Host's own arm the brain's disk discovery while it runs", async () => {
  const { adapter, manager } = harness(undefined, fakeManager(undefined))
  await adapter.start()
  const provided = (provideHeadlessPackageRegistration as jest.Mock).mock.calls.at(-1)?.[0] as (
    pluginId: string
  ) => Promise<void>
  manager.events.length = 0
  await provided("demo")
  expect(manager.events).toEqual(["register@1.0.0"])
  await expect(provided("missing")).rejects.toThrow("manifest is missing")

  await adapter.stop?.()
  expect(withdrawRegistration).toHaveBeenCalledTimes(1)
})

describe("ADR-0258 contract: headless-reconcile", () => {
  const STATUS_OF: Record<RuntimeResumeState, FakeStatus> = {
    enabled: "enabled",
    suspended: "suspended",
    loaded: "loaded",
    stopped: "installed",
  }

  it.each(scenariosFor("headless-reconcile").map((scenario) => [scenario.id, scenario] as const))(
    "%s",
    async (_id, scenario) => {
      const disk = { ...manifest, version: "2.0.0" }
      const manager = fakeManager({ status: STATUS_OF[scenario.before], version: "1.0.0" })
      const { adapter } = harness(
        { id: "demo", dir: "/data/demo", manifest: disk, supported: true },
        manager
      )
      if (scenario.fault === "after-commit") {
        // The new package half-starts: it fails after its status moved.
        manager.enablePlugin.mockImplementationOnce(async () => {
          manager.state.status = "enabled"
          throw new Error("activation failed")
        })
      }
      let outcome: "succeeded" | "failed" = "succeeded"
      await adapter.reconcile({ action: "installed", pluginId: "demo" }).catch(() => {
        outcome = "failed"
      })
      expect(
        contractViolations(
          scenario,
          { from: "1.0.0", to: "2.0.0" },
          {
            outcome,
            restartRequired: manager.restartRequired() !== undefined,
            packageVersion: "2.0.0",
            recordedVersion: manager.state.registered,
            runtime: runtimeResumeStateOf(manager.state.status),
          }
        )
      ).toEqual([])
    }
  )
})

it("asks for a restart when the new package cannot start, until it runs again (I11)", async () => {
  const { adapter, manager } = harness()
  manager.enablePlugin.mockRejectedValueOnce(new Error("activation failed"))
  await expect(adapter.reconcile({ action: "installed", pluginId: "demo" })).rejects.toThrow(
    "activation failed"
  )
  expect(manager.setRestartRequired).toHaveBeenLastCalledWith("demo", "activation failed")
  expect(manager.state.status).toBe("installed")

  manager.state.status = "enabled"
  await adapter.reconcile({ action: "installed", pluginId: "demo" })
  expect(manager.setRestartRequired).toHaveBeenLastCalledWith("demo")
  expect(manager.restartRequired()).toBeUndefined()
})

it("does not keep the old runtime over a package it cannot register (I11)", async () => {
  const { adapter, manager } = harness(null)
  await expect(adapter.reconcile({ action: "installed", pluginId: "demo" })).rejects.toThrow(
    "manifest is missing"
  )
  expect(manager.events).toEqual(["disable", "unload"])
  expect(manager.setRestartRequired).toHaveBeenCalledWith(
    "demo",
    expect.stringContaining("manifest is missing")
  )
})

it("unloads and removes only the brain projection after native uninstall", async () => {
  const { adapter, manager, store } = harness()
  await adapter.reconcile({ action: "uninstalled", pluginId: "demo" })
  expect(manager.unloadPlugin).toHaveBeenCalledWith("demo")
  expect(store.uninstallPlugin).toHaveBeenCalledWith("demo", {
    skipFileRemoval: true,
    viaManager: false,
  })
})

it("has nothing left to do when the Host's own uninstall finished first", async () => {
  const { adapter, manager, store } = harness()
  manager.unloadPlugin.mockImplementationOnce(async () => {
    store.plugins = {}
    throw new Error("Plugin not found: demo")
  })
  await adapter.reconcile({ action: "uninstalled", pluginId: "demo" })
  expect(store.uninstallPlugin).not.toHaveBeenCalled()

  // The same race one step later: unloaded here, removed by the other one.
  const late = harness()
  late.store.uninstallPlugin.mockImplementationOnce(async () => {
    late.store.plugins = {}
    throw new Error("Plugin not found: demo")
  })
  await late.adapter.reconcile({ action: "uninstalled", pluginId: "demo" })

  const stuck = harness()
  stuck.manager.unloadPlugin.mockRejectedValueOnce(new Error("teardown failed"))
  await expect(
    stuck.adapter.reconcile({ action: "uninstalled", pluginId: "demo" })
  ).rejects.toThrow("teardown failed")
})

it("unloads every runtime owner selected by the settled manager, including waiting plugins", async () => {
  const { adapter, manager, store, prepareStop, dispose } = harness()
  store.plugins = {
    first: { status: "enabled" },
    dormant: { status: "installed" },
    waiting: { status: "installed" },
    last: { status: "disabled" },
  }
  prepareStop.mockResolvedValue(["last", "first", "waiting"])
  await adapter.stop?.()
  expect(manager.unloadPlugin.mock.calls).toEqual([
    ["last", { temporary: true }],
    ["first", { temporary: true }],
    ["waiting", { temporary: true }],
  ])
  expect(store.uninstallPlugin).not.toHaveBeenCalled()
  expect(dispose).toHaveBeenCalledTimes(1)
})

it.each(["consumer", "provider"])(
  "settles enabled intent before unloading a dependency graph discovered %s first",
  async (first) => {
    const manager = fakeManager({ status: "enabled", version: "1.0.0" }, "enabled")
    const { adapter, store, prepareStop, dispose } = harness(undefined, manager)
    const consumer = {
      status: "enabled",
      manifest: { ...manifest, id: "ui", dependencies: { native: "*" } },
    }
    const provider = { status: "enabled", manifest: { ...manifest, id: "native" } }
    store.plugins =
      first === "consumer" ? { ui: consumer, native: provider } : { native: provider, ui: consumer }
    let settled = false
    prepareStop.mockImplementation(async () => {
      await Promise.resolve()
      settled = true
      return ["ui", "native"]
    })
    manager.unloadPlugin.mockImplementation(async (id) => {
      if (id === "native" && (!settled || consumer.status === "enabled"))
        throw new Error("dependency still in use")
      store.plugins[id].status = "installed"
    })
    await adapter.start()
    await adapter.stop?.()
    expect(manager.unloadPlugin.mock.calls).toEqual([
      ["ui", { temporary: true }],
      ["native", { temporary: true }],
    ])
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(await manager.getPluginLifecycleState("ui")).toEqual({ intent: "enabled" })
  }
)

it("cleans up independent owners and retries only the failed unload before restart", async () => {
  const { adapter, manager, store, prepareStop, dispose } = harness()
  store.plugins = { healthy: { status: "enabled" }, stuck: { status: "enabled" } }
  prepareStop.mockResolvedValueOnce(["stuck", "healthy"]).mockResolvedValueOnce(["stuck"])
  manager.unloadPlugin.mockRejectedValueOnce(new Error("release refused"))
  await adapter.start()
  await expect(adapter.stop?.()).rejects.toThrow("release refused")
  expect(manager.unloadPlugin.mock.calls).toEqual([
    ["stuck", { temporary: true }],
    ["healthy", { temporary: true }],
  ])
  expect(dispose).not.toHaveBeenCalled()
  await adapter.stop?.()
  expect(manager.unloadPlugin.mock.calls.slice(2)).toEqual([["stuck", { temporary: true }]])
  expect(dispose).toHaveBeenCalledTimes(1)
  await adapter.start()
  expect(manager.enablePlugin).toHaveBeenCalledTimes(2)
})

it.each([false, true])(
  "releases boot ownership after failed discovery (retry cleanup: %s)",
  async (retry) => {
    const manager = fakeManager({ status: "enabled", version: "1.0.0" })
    const discover = jest
      .fn<Promise<DiskPluginEntry[]>, []>()
      .mockRejectedValueOnce(new Error("discovery failed"))
      .mockResolvedValue([])
    const dispose = jest.fn(async () => undefined)
    const ensure = jest.fn(async () => ({ ok: true, toolCount: 1 }))
    const adapter = createNodePluginRuntimeAdapter({
      ensure,
      disabled: () => new Set(),
      manager: async () => manager,
      store: async () => ({ plugins: { demo: { status: "enabled" } }, uninstallPlugin: jest.fn() }),
      discover,
      prepareStop: async () => ["demo"],
      dispose,
    })
    jest.mocked(provideHeadlessPackageRegistration).mockClear()
    if (retry) {
      manager.unloadPlugin.mockRejectedValueOnce(new Error("release refused"))
      await expect(adapter.start()).rejects.toMatchObject({
        errors: [new Error("discovery failed"), new Error("release refused")],
      })
      expect(dispose).not.toHaveBeenCalled()
    } else {
      await expect(adapter.start()).rejects.toThrow("discovery failed")
      expect(dispose).toHaveBeenCalledTimes(1)
    }
    expect(provideHeadlessPackageRegistration).not.toHaveBeenCalled()
    expect(manager.unloadPlugin).toHaveBeenCalledWith("demo", { temporary: true })
    await adapter.start()
    expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(ensure.mock.invocationCallOrder[1])
    expect(provideHeadlessPackageRegistration).toHaveBeenCalledTimes(1)
    await adapter.stop?.()
  }
)

it("reports every failed unload and keeps the manager available for retry", async () => {
  const { adapter, manager, prepareStop, dispose } = harness()
  prepareStop.mockResolvedValue(["one", "two"])
  manager.unloadPlugin
    .mockRejectedValueOnce(new Error("one"))
    .mockRejectedValueOnce(new Error("two"))
  await expect(adapter.stop?.()).rejects.toMatchObject({
    errors: [new Error("one"), new Error("two")],
  })
  expect(dispose).not.toHaveBeenCalled()
  await adapter.stop?.()
  expect(dispose).toHaveBeenCalledTimes(1)
})

it("rejects a missing or unsupported installed manifest instead of silently degrading", async () => {
  const missing = harness(null)
  await expect(
    missing.adapter.reconcile({ action: "installed", pluginId: "demo" })
  ).rejects.toThrow("manifest is missing")

  const unsupported = harness({
    id: "demo",
    dir: "/data/demo",
    manifest: {
      ...manifest,
      // Forward-safety: a future isolated runtime must be explicitly wired
      // before the brain accepts it.
      type: "future-native" as never,
    },
    supported: false,
  })
  await expect(
    unsupported.adapter.reconcile({ action: "installed", pluginId: "demo" })
  ).rejects.toThrow('Plugin type "future-native" is unavailable')
})

it("isolates one native plugin activation failure and continues booting other plugins", async () => {
  const entries: DiskPluginEntry[] = ["broken", "healthy"].map((id) => ({
    id,
    dir: `/data/${id}`,
    supported: false,
    manifest: { ...manifest, id, type: "python", pythonMain: "main.py" },
  }))
  const enablePlugin = jest.fn(async (id: string) => {
    if (id === "broken") throw new Error("plugin activation failed")
  })
  const adapter = createNodePluginRuntimeAdapter({
    ensure: async () => ({ ok: true, toolCount: 0 }),
    disabled: () => new Set(),
    discover: async () => entries,
    manager: async () => ({ ...fakeManager(undefined), enablePlugin }),
    store: async () => ({ plugins: {}, uninstallPlugin: jest.fn() }),
  })
  await expect(adapter.start()).resolves.toBeUndefined()
  expect(enablePlugin.mock.calls).toEqual([
    ["broken", "headless-reconcile"],
    ["healthy", "headless-reconcile"],
  ])
})

it("discovers once and activates a frontend consumer after its native dependency", async () => {
  const entries: DiskPluginEntry[] = [
    { id: "parked", dir: "/parked", supported: true, manifest: { ...manifest, id: "parked" } },
    {
      id: "ui",
      dir: "/ui",
      supported: true,
      manifest: { ...manifest, id: "ui", dependencies: { native: "^1.0.0" } },
    },
    {
      id: "native",
      dir: "/native",
      supported: false,
      manifest: { ...manifest, id: "native", type: "python", pythonMain: "entry.py" },
    },
  ]
  const discover = jest.fn(async () => entries)
  const manager = fakeManager(undefined)
  const adapter = createNodePluginRuntimeAdapter({
    ensure: async () => ({ ok: true, toolCount: 0 }),
    disabled: () => new Set(["parked"]),
    discover,
    manager: async () => manager,
    store: async () => ({ plugins: {}, uninstallPlugin: jest.fn() }),
  })
  await adapter.start()
  expect(discover).toHaveBeenCalledTimes(1)
  expect(manager.enablePlugin.mock.calls.map(([id]) => id)).toEqual(["native", "ui"])
  expect(manager.registerDiskPlugin.mock.invocationCallOrder[2]).toBeLessThan(
    manager.enablePlugin.mock.invocationCallOrder[0]
  )
})
