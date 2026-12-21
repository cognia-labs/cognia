/**
 * @jest-environment jsdom
 */

const mockTransportCall = jest.fn()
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
  reservePluginRuntimeGraph: jest.fn(() => ({})),
  releasePluginRuntimeGraph: jest.fn(),
  withPluginPackageMutation: jest.fn((_id: string, run: () => Promise<unknown>) => run()),
  scanPlugins: jest.fn(async () => {
    world.calls.push("scan")
    if (!world.discoveryRefuses) {
      world.version = world.onDisk
      world.status ??= "installed"
    }
    return world.status ? [{ manifest: { id: "notes", version: world.version } }] : []
  }),
}
jest.mock("@/lib/plugin/core/manager", () => ({ getPluginManager: () => mockManager }))

import { contractViolations, scenariosFor } from "@/lib/plugin/lifecycle/contract"
import { runtimeResumeStateOf, type RuntimeResumeState } from "@/lib/plugin/lifecycle/runtime-state"

import { installEmbeddedPlugin, readInstalledPluginTree } from "./plugin-tree"

const text = (value: string) => new TextEncoder().encode(value)
const provenance = { cogpackId: "writer", version: "1.0.0", fingerprint: "f" }
const files = new Map([["plugin.json", text('{"id":"notes","version":"2.0.0"}')]])
const install = () =>
  installEmbeddedPlugin(files, {
    pluginId: "notes",
    pluginName: "Notes",
    version: "2.0.0",
    viaCogpack: provenance,
  })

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

describe("installEmbeddedPlugin", () => {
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
      let outcome: "succeeded" | "failed" = "succeeded"
      let restartRequired = false
      try {
        await install()
      } catch (error) {
        outcome = "failed"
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
