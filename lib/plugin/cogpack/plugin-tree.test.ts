/**
 * @jest-environment jsdom
 */

const mockTransportCall = jest.fn()
const mockApplyWasmGrant = jest.fn()
jest.mock("@/lib/plugin/security/wasm-grant", () => ({
  applyWasmCapabilityGrant: (...args: unknown[]) => mockApplyWasmGrant(...args),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  localTransport: { call: (...args: unknown[]) => mockTransportCall(...args) },
}))
let mockTauri = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockTauri }))
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@cognia/logging", () => ({
  loggers: { plugin: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } },
}))
const mockDispatchPluginError = jest.fn()
jest.mock("@/lib/plugin/error-bus", () => ({
  dispatchPluginError: (...args: unknown[]) => mockDispatchPluginError(...args),
}))
const mockReadsData = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/plugin/dexie/data-rollback", () => ({
  assertPackageReadsPluginData: (...args: unknown[]) => mockReadsData(...args),
}))
const mockRecordInstallOrigin = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/plugin/origin/install-origin", () => ({
  recordInstallOrigin: (...args: unknown[]) => mockRecordInstallOrigin(...args),
}))

/**
 * The plugin as the runtime and the disk see it: what is registered and how it
 * runs, and the version the host last wrote. Discovery registers what is on
 * disk unless it refuses it.
 */
const world = {
  status: undefined as string | undefined,
  version: "1.0.0",
  onDisk: "1.0.0",
  discoveryRefuses: false,
  calls: [] as string[],
}
const mockManager = {
  getPlugin: jest.fn((id: string) =>
    world.status ? { manifest: { id, version: world.version }, status: world.status } : undefined
  ),
  getPluginLifecycleState: jest.fn(async () => ({ actual: "inactive", intent: "enabled" })),
  disablePlugin: jest.fn(async () => {
    world.calls.push("disable")
    world.status = "disabled"
  }),
  unloadPlugin: jest.fn(async () => {
    world.calls.push("unload")
    world.status = "installed"
  }),
  enablePlugin: jest.fn(async () => {
    world.calls.push(`enable-${world.version}`)
    world.status = "enabled"
  }),
  suspendPlugin: jest.fn(async () => {
    world.calls.push(`suspend-${world.version}`)
    world.status = "suspended"
  }),
  loadPlugin: jest.fn(async () => {
    world.calls.push(`load-${world.version}`)
    world.status = "loaded"
  }),
  reservePluginRuntimeGraph: jest.fn((pluginId: string) => ({ pluginId })),
  releasePluginRuntimeGraph: jest.fn(),
  withPluginPackageMutation: jest.fn((_id: string, run: () => Promise<unknown>) => run()),
  assertPluginRecorded: jest.fn(async (_id: string, _version: string) => undefined),
  scanPlugins: jest.fn(async () => {
    world.calls.push("scan")
    if (!world.discoveryRefuses) {
      world.version = world.onDisk
      world.status ??= "installed"
    }
    return world.status ? [{ manifest: { id: "notes", version: world.version } }] : []
  }),
}
/** The manager in force; the batch tests bring one that holds many plugins. */
let mockActiveManager: unknown = mockManager
jest.mock("@/lib/plugin/core/manager", () => ({ getPluginManager: () => mockActiveManager }))

import { contractViolations, scenariosFor } from "@/lib/plugin/lifecycle/contract"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import { runtimeResumeStateOf, type RuntimeResumeState } from "@/lib/plugin/lifecycle/runtime-state"

import {
  installEmbeddedPlugins,
  readInstalledPluginTree,
  type EmbeddedPluginInstall,
} from "./plugin-tree"

const text = (value: string) => new TextEncoder().encode(value)
const provenance = { cogpackId: "writer", version: "1.0.0", fingerprint: "f" }
const files = new Map([["plugin.json", text('{"id":"notes","version":"2.0.0"}')]])
const install = async (signal?: AbortSignal) => {
  const [outcome] = await installEmbeddedPlugins(
    [{ pluginId: "notes", pluginName: "Notes", version: "2.0.0", files }],
    provenance,
    undefined,
    signal
  )
  if ("error" in outcome) throw outcome.error
  return outcome
}

/** The host writes the files: the next discovery sees 2.0.0. */
function hostWrites(receipt: { pluginId: string; warnings?: string[] } = { pluginId: "notes" }) {
  mockTransportCall.mockImplementationOnce(async () => {
    world.calls.push("commit")
    world.onDisk = "2.0.0"
    return receipt
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockTauri = true
  Object.assign(world, {
    status: undefined,
    version: "1.0.0",
    onDisk: "1.0.0",
    discoveryRefuses: false,
    calls: [],
  })
})

describe("readInstalledPluginTree", () => {
  it("reads an installed plugin's files", async () => {
    mockTransportCall.mockResolvedValueOnce({
      pluginId: "notes",
      files: [{ path: "plugin.json", base64: btoa("{}"), size: 2 }],
      totalBytes: 2,
    })
    const tree = await readInstalledPluginTree("notes")
    expect(mockTransportCall).toHaveBeenCalledWith("plugin_export_tree", { pluginId: "notes" })
    expect(tree).toEqual([{ path: "plugin.json", bytes: text("{}") }])
  })
})

describe("installEmbeddedPlugins, one plugin", () => {
  it("installs a new plugin from the files, stopped, and records where it came from", async () => {
    hostWrites({ pluginId: "notes", warnings: ["w"] })
    await expect(install()).resolves.toEqual({ pluginId: "notes", warnings: ["w"] })
    expect(mockTransportCall).toHaveBeenCalledWith("plugin_install_from_files", {
      pluginId: "notes",
      files: [{ path: "plugin.json", base64: btoa('{"id":"notes","version":"2.0.0"}') }],
    })
    expect(mockRecordInstallOrigin).toHaveBeenCalledWith({
      pluginId: "notes",
      version: "2.0.0",
      origin: { kind: "local", via: "cogpack-embedded" },
      viaCogpack: provenance,
    })
    expect(world.calls).toEqual(["commit", "scan"])
    expect(world).toMatchObject({ status: "installed", version: "2.0.0" })
  })

  it("saves what the review granted a WASM plugin before anything loads it", async () => {
    world.status = "enabled"
    hostWrites()
    mockApplyWasmGrant.mockImplementationOnce(async () => void world.calls.push("grant"))
    const decision = {
      pluginId: "notes",
      grantedPermissions: ["network:fetch" as const],
      grantedPreopens: ["/data"],
    }
    await installEmbeddedPlugins(
      [
        {
          pluginId: "notes",
          pluginName: "Notes",
          version: "2.0.0",
          files,
          wasmGrant: { decision, offered: ["network:fetch"] },
        },
      ],
      provenance
    )
    expect(mockApplyWasmGrant).toHaveBeenCalledWith(decision, {
      offeredPermissions: ["network:fetch"],
    })
    expect(world.calls).toEqual(["disable", "unload", "commit", "grant", "scan", "enable-2.0.0"])
  })

  it("stops a running copy before writing over it and starts the new package after", async () => {
    world.status = "enabled"
    hostWrites()
    await install()
    expect(world.calls).toEqual(["disable", "unload", "commit", "scan", "enable-2.0.0"])
    expect(world).toMatchObject({ status: "enabled", version: "2.0.0" })
    expect(mockManager.releasePluginRuntimeGraph).toHaveBeenCalled()
  })

  it("brings a suspended copy back suspended on the new package", async () => {
    world.status = "suspended"
    hostWrites()
    await install()
    expect(world.calls).toEqual([
      "disable",
      "unload",
      "commit",
      "scan",
      "enable-2.0.0",
      "suspend-2.0.0",
    ])
    expect(world).toMatchObject({ status: "suspended", version: "2.0.0" })
  })

  it("never reports success while discovery still holds the old package", async () => {
    world.status = "enabled"
    world.discoveryRefuses = true
    hostWrites()
    await expect(install()).rejects.toThrow(
      /^plugin_restart_required: installed notes@2.0.0, .*Discovery did not register notes@2.0.0/
    )
    // The old runtime is not started over files that are no longer its own.
    expect(world.calls).toEqual(["disable", "unload", "commit", "scan"])
    expect(world.status).not.toBe("enabled")
    expect(mockDispatchPluginError).toHaveBeenCalledWith(
      expect.objectContaining({ pluginName: "Notes", stage: "local-install" })
    )
  })

  it("puts the running copy back when the host refuses the files", async () => {
    world.status = "enabled"
    mockTransportCall.mockImplementationOnce(async () => {
      world.calls.push("commit")
      throw new Error("invalid manifest")
    })
    await expect(install()).rejects.toThrow("invalid manifest")
    expect(world.calls).toEqual(["disable", "unload", "commit", "enable-1.0.0"])
    expect(world).toMatchObject({ status: "enabled", version: "1.0.0" })
    expect(mockRecordInstallOrigin).not.toHaveBeenCalled()
    expect(mockDispatchPluginError).toHaveBeenCalledWith(
      expect.objectContaining({ pluginName: "Notes", message: "invalid manifest" })
    )
  })

  it("refuses a receipt for another plugin and records no origin for it", async () => {
    hostWrites({ pluginId: "someone-else" })
    await expect(install()).rejects.toThrow(
      'The host installed "someone-else", not the reviewed "notes"'
    )
    expect(mockRecordInstallOrigin).not.toHaveBeenCalled()
  })

  it("needs the desktop app", async () => {
    mockTauri = false
    await expect(readInstalledPluginTree("x")).rejects.toThrow("desktop app")
    await expect(install()).rejects.toThrow("desktop app")
    expect(mockTransportCall).not.toHaveBeenCalled()
  })
})

describe("installEmbeddedPlugins, several plugins (P06)", () => {
  interface Entry {
    version: string
    status: string
    dependencies: Record<string, string>
  }

  /** A manager over many plugins, and the directory discovery reads. */
  function host(options: {
    installed?: Record<string, Partial<Entry>>
    refuses?: string[]
    /** Plugins something outside the import still uses. */
    inUse?: string[]
    undiscovered?: string[]
  }) {
    const plugins = new Map<string, Entry>(
      Object.entries(options.installed ?? {}).map(([id, entry]) => [
        id,
        { version: "1.0.0", status: "enabled", dependencies: {}, ...entry },
      ])
    )
    const disk = new Map([...plugins].map(([id, { version }]) => [id, version]))
    const calls: string[] = []
    const settled: string[] = []
    const set = (id: string, status: string) => {
      plugins.get(id)!.status = status
    }
    const scanPlugins = jest.fn(async () => {
      calls.push("scan")
      for (const [id, version] of disk) {
        if (options.undiscovered?.includes(id)) continue
        const now = plugins.get(id) ?? { version, status: "installed", dependencies: {} }
        plugins.set(id, { ...now, version })
      }
      return [...plugins].map(([id, { version }]) => ({ manifest: { id, version } }))
    })
    mockActiveManager = {
      ...mockManager,
      scanPlugins,
      getPlugin: (id: string) => {
        const entry = plugins.get(id)
        return entry && { manifest: { id, ...entry }, status: entry.status }
      },
      disablePlugin: async (id: string) => {
        if (options.inUse?.includes(id)) throw new Error(`${id} is in use`)
        calls.push(`disable:${id}`)
        set(id, "disabled")
      },
      unloadPlugin: async (id: string) => set(id, "installed"),
      enablePlugin: async (id: string) => {
        for (const dependency of Object.keys(plugins.get(id)!.dependencies))
          if (plugins.get(dependency)?.version !== disk.get(dependency))
            throw new Error(`${dependency} is not the package on disk`)
        calls.push(`enable:${id}@${plugins.get(id)!.version}`)
        set(id, "enabled")
      },
    }
    mockTransportCall.mockImplementation(async (_command, { pluginId }) => {
      calls.push(`write:${pluginId}`)
      if (options.refuses?.includes(pluginId)) throw new Error("disk full")
      disk.set(pluginId, "2.0.0")
      return { pluginId }
    })
    return { plugins, disk, calls, settled, scanPlugins }
  }

  const plugin = (pluginId: string): EmbeddedPluginInstall => ({
    pluginId,
    pluginName: pluginId,
    version: "2.0.0",
    files,
  })
  const ids = (count: number) => Array.from({ length: count }, (_, index) => `p${index}`)

  afterEach(() => {
    mockActiveManager = mockManager
    mockTransportCall.mockReset()
  })

  it.each([1, 10, 50])("reads the plugin directory once for %i members", async (count) => {
    for (const installed of [
      {},
      Object.fromEntries(ids(count).map((id) => [id, { status: "enabled" }])),
    ]) {
      const h = host({ installed })
      const outcomes = await installEmbeddedPlugins(ids(count).map(plugin), provenance, (id) =>
        h.settled.push(id)
      )
      expect(outcomes).toEqual(ids(count).map((pluginId) => ({ pluginId, warnings: [] })))
      expect(h.scanPlugins).toHaveBeenCalledTimes(1)
      expect(h.settled).toEqual(ids(count))
      expect([...h.plugins.values()].every(({ version }) => version === "2.0.0")).toBe(true)
    }
  })

  it("registers every new package before anything starts again", async () => {
    const h = host({
      installed: { addon: { dependencies: { base: "^1.0.0" } }, base: {} },
    })
    await installEmbeddedPlugins(["addon", "base"].map(plugin), provenance)
    const scan = h.calls.indexOf("scan")
    expect(h.calls.slice(0, scan).some((call) => call.startsWith("enable:"))).toBe(false)
    expect(h.calls.slice(scan + 1).sort()).toEqual(["enable:addon@2.0.0", "enable:base@2.0.0"])
  })

  it("puts back the one whose files are refused, and installs the others", async () => {
    const h = host({ installed: { a: {}, b: {}, c: { status: "installed" } }, refuses: ["b"] })
    const outcomes = await installEmbeddedPlugins(["a", "b", "c", "d"].map(plugin), provenance)
    expect(outcomes).toEqual([
      { pluginId: "a", warnings: [] },
      { pluginId: "b", error: expect.objectContaining({ message: "disk full" }) },
      { pluginId: "c", warnings: [] },
      { pluginId: "d", warnings: [] },
    ])
    expect(h.plugins.get("a")).toMatchObject({ status: "enabled", version: "2.0.0" })
    expect(h.plugins.get("b")).toMatchObject({ status: "enabled", version: "1.0.0" })
    expect(h.plugins.get("c")).toMatchObject({ status: "installed", version: "2.0.0" })
    expect(
      mockRecordInstallOrigin.mock.calls.map(
        ([record]) => (record as { pluginId: string }).pluginId
      )
    ).toEqual(["a", "c", "d"])
    expect(h.scanPlugins).toHaveBeenCalledTimes(1)
    expect(mockDispatchPluginError).toHaveBeenCalledTimes(1)
  })

  // L01: a stopped plugin keeps its data too, and the older package could not open it.
  it("writes no package that cannot read the plugin's data, and installs the others", async () => {
    mockReadsData.mockImplementation(async (_db, pluginId) => {
      if (pluginId === "b") throw new Error("data is newer")
    })
    const h = host({ installed: { a: {}, b: { status: "installed" } } })
    const outcomes = await installEmbeddedPlugins(["a", "b"].map(plugin), provenance)
    mockReadsData.mockImplementation(async () => undefined)
    expect(outcomes).toEqual([
      { pluginId: "a", warnings: [] },
      { pluginId: "b", error: expect.objectContaining({ message: "data is newer" }) },
    ])
    expect(mockReadsData).toHaveBeenCalledWith(expect.any(Function), "b", "2.0.0")
    expect(h.calls).not.toContain("write:b")
    expect(h.plugins.get("b")).toMatchObject({ status: "installed", version: "1.0.0" })
  })

  // L02: what discovery found has to be saved as well, or the next start runs the old row.
  it("reports the one whose new version was not saved", async () => {
    const h = host({ installed: { a: {}, b: {} } })
    mockManager.assertPluginRecorded.mockImplementation(async (pluginId) => {
      if (pluginId === "b") throw new Error("row not saved")
    })
    const [a, b] = await installEmbeddedPlugins(["a", "b"].map(plugin), provenance)
    mockManager.assertPluginRecorded.mockImplementation(async () => undefined)
    expect(a).toEqual({ pluginId: "a", warnings: [] })
    expect((b as { error: Error }).error.message).toMatch(/^plugin_restart_required: installed b@2/)
    expect(h.plugins.get("a")!.status).toBe("enabled")
  })

  it("asks for a restart for the one discovery refuses, and only that one", async () => {
    const h = host({ installed: { a: {}, b: {} }, undiscovered: ["b"] })
    const [a, b] = await installEmbeddedPlugins(["a", "b"].map(plugin), provenance)
    expect(a).toEqual({ pluginId: "a", warnings: [] })
    expect((b as { error: Error }).error.message).toMatch(/^plugin_restart_required: installed b@2/)
    expect(h.plugins.get("b")!.status).toBe("installed")
  })

  it("lets a plugin that will not stop fail alone", async () => {
    const h = host({ installed: { a: {}, b: {}, c: {} }, inUse: ["b"] })
    const outcomes = await installEmbeddedPlugins(["a", "b", "c"].map(plugin), provenance)
    expect(outcomes).toEqual([
      { pluginId: "a", warnings: [] },
      { pluginId: "b", error: expect.objectContaining({ message: "b is in use" }) },
      { pluginId: "c", warnings: [] },
    ])
    expect(h.calls).not.toContain("write:b")
    expect(h.plugins.get("b")).toMatchObject({ status: "enabled", version: "1.0.0" })
  })

  it("keeps what was written before a cancel and puts the rest back", async () => {
    const h = host({ installed: { a: {}, b: {}, c: { status: "installed" } } })
    const controller = new AbortController()
    const outcomes = await installEmbeddedPlugins(
      ["a", "b", "c", "d"].map(plugin),
      provenance,
      (id) => {
        h.settled.push(id)
        controller.abort()
      },
      controller.signal
    )
    const cancelled = expect.any(PluginInstallCancelledError)
    expect(outcomes).toEqual([
      { pluginId: "a", warnings: [] },
      { pluginId: "b", error: cancelled },
      { pluginId: "c", error: cancelled },
      { pluginId: "d", error: cancelled },
    ])
    expect(h.calls.filter((call) => call.startsWith("write:"))).toEqual(["write:a"])
    expect(h.settled).toEqual(["a"])
    expect(h.plugins.get("a")).toMatchObject({ status: "enabled", version: "2.0.0" })
    expect(h.plugins.get("b")).toMatchObject({ status: "enabled", version: "1.0.0" })
    expect(h.plugins.get("c")).toMatchObject({ status: "installed", version: "1.0.0" })
    expect(h.plugins.has("d")).toBe(false)
    expect(mockRecordInstallOrigin).toHaveBeenCalledTimes(1)
    expect(mockDispatchPluginError).not.toHaveBeenCalled()
  })

  it("stops nothing when it was cancelled before it began", async () => {
    const h = host({ installed: { a: {} } })
    const [outcome] = await installEmbeddedPlugins(
      [plugin("a")],
      provenance,
      undefined,
      AbortSignal.abort()
    )
    expect(outcome).toEqual({ pluginId: "a", error: expect.any(PluginInstallCancelledError) })
    expect(h.calls).toEqual([])
  })

  it("does not try the others one by one after a cancel met a plugin that will not stop", async () => {
    const h = host({ installed: { a: {}, b: {} }, inUse: ["a"] })
    const controller = new AbortController()
    const manager = mockActiveManager as { unloadPlugin: (id: string) => Promise<void> }
    const unload = manager.unloadPlugin
    manager.unloadPlugin = async (id) => {
      controller.abort()
      await unload(id)
    }
    const outcomes = await installEmbeddedPlugins(
      ["a", "b"].map(plugin),
      provenance,
      undefined,
      controller.signal
    )
    expect(outcomes.map((outcome) => "error" in outcome && outcome.error.name)).toEqual([
      "PluginInstallCancelledError",
      "PluginInstallCancelledError",
    ])
    expect(h.calls.some((call) => call.startsWith("write:"))).toBe(false)
    expect(h.plugins.get("b")).toMatchObject({ status: "enabled", version: "1.0.0" })
  })
})

describe("ADR-0258 contract: local-files", () => {
  const STATUS_OF: Record<RuntimeResumeState, string> = {
    enabled: "enabled",
    suspended: "suspended",
    loaded: "loaded",
    stopped: "installed",
  }

  it.each(scenariosFor("local-files").map((scenario) => [scenario.id, scenario] as const))(
    "%s",
    async (_id, scenario) => {
      world.status = STATUS_OF[scenario.before]
      if (scenario.fault === "identity") {
        // The host refuses a tree whose manifest names another plugin before writing.
        mockTransportCall.mockImplementationOnce(async () => {
          throw new Error('plugin_tree_mismatch: the files are plugin "other"')
        })
      } else if (scenario.fault === "before-commit") {
        mockTransportCall.mockImplementationOnce(async () => {
          throw new Error("ENOSPC")
        })
      } else {
        hostWrites()
      }
      if (scenario.fault === "after-commit") {
        // The package landed and is registered; starting it fails.
        mockManager.enablePlugin.mockImplementationOnce(async () => {
          throw new Error("activation failed")
        })
      }
      const controller = new AbortController()
      if (scenario.fault === "cancel") {
        mockManager.unloadPlugin.mockImplementationOnce(async () => {
          world.status = "installed"
          controller.abort()
        })
      }
      let outcome: "succeeded" | "failed" | "cancelled" = "succeeded"
      let restartRequired = false
      try {
        await install(controller.signal)
      } catch (error) {
        outcome = error instanceof PluginInstallCancelledError ? "cancelled" : "failed"
        restartRequired = String(error).includes("plugin_restart_required")
      }
      const origin = mockRecordInstallOrigin.mock.calls.at(-1)?.[0] as
        { version: string } | undefined
      // The row discovery registered and the origin, when one was recorded, both name it.
      expect(origin === undefined || origin.version === world.version).toBe(true)
      expect(
        contractViolations(
          scenario,
          { from: "1.0.0", to: "2.0.0" },
          {
            outcome,
            restartRequired,
            packageVersion: world.onDisk,
            recordedVersion: world.version,
            runtime: runtimeResumeStateOf(world.status),
          }
        )
      ).toEqual([])
    }
  )
})
