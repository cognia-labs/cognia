/**
 * @jest-environment jsdom
 */

import {
  installPluginFromDirectory,
  previewLocalManifest,
  type InstallFromDirectoryReceipt,
} from "./install-from-directory"

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
}))

jest.mock("@cognia/logging", () => ({
  loggers: {
    plugin: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
  },
}))

jest.mock("@/lib/plugin/error-bus", () => ({
  dispatchPluginError: jest.fn(),
}))

jest.mock("@/lib/db/plugin-install-origins", () => ({
  putInstallOrigin: jest.fn(async () => undefined),
}))

import { invoke } from "@tauri-apps/api/core"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import { readUnpackedSources } from "./unpacked-sources"
import { isTauri } from "@/lib/tauri"
import { dispatchPluginError } from "@/lib/plugin/error-bus"

const mockManager = {
  getPlugin: jest.fn(),
  getPluginLifecycleState: jest.fn(async () => ({ actual: "inactive", intent: "enabled" })),
  disablePlugin: jest.fn(),
  enablePlugin: jest.fn(),
  unloadPlugin: jest.fn(),
  reservePluginRuntimeGraph: jest.fn((pluginId: string) => ({ pluginId })),
  releasePluginRuntimeGraph: jest.fn(),
  withPluginPackageMutation: jest.fn((_id: string, run: () => Promise<unknown>) => run()),
  scanPlugins: jest.fn(),
  assertPluginRecorded: jest.fn(),
}
const mockReadsData = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/plugin/dexie/data-rollback", () => ({
  assertPackageReadsPluginData: (...args: unknown[]) => mockReadsData(...args),
}))
jest.mock("@/lib/plugin/core/manager", () => ({ getPluginManager: () => mockManager }))

const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
const mockIsTauri = isTauri as jest.MockedFunction<typeof isTauri>
const mockDispatch = dispatchPluginError as jest.MockedFunction<typeof dispatchPluginError>

beforeEach(() => {
  jest.clearAllMocks()
  mockManager.getPlugin.mockReset().mockReturnValue(undefined)
  mockManager.assertPluginRecorded
    .mockReset()
    .mockImplementation(async (id: string, version: string) => {
      if (mockManager.getPlugin(id)?.manifest.version !== version)
        throw new Error(`Discovery did not register ${id}@${version}`)
    })
  mockManager.scanPlugins.mockImplementation(async () => {
    const commit = mockInvoke.mock.calls.findLast(
      ([name]) => name === "plugin_install_from_directory"
    )?.[1] as {
      expectedManifest?: { id: string; version: string }
      generatedFiles?: Record<string, string>
    }
    const manifest =
      commit.expectedManifest ?? JSON.parse(commit.generatedFiles?.["plugin.json"] ?? "{}")
    mockManager.getPlugin.mockReturnValue({ manifest, status: "installed" })
    return [{ manifest }]
  })
  mockInvoke.mockReset()
  mockIsTauri.mockReset()
  mockDispatch.mockReset()
  mockIsTauri.mockReturnValue(true)
})

describe("installPluginFromDirectory", () => {
  it("stops old JS before native replacement and verifies registration before resuming", async () => {
    const reviewed = { id: "demo", version: "2.0.0" }
    let status = "enabled"
    let version = "1.0.0"
    const calls: string[] = []
    mockManager.getPlugin.mockImplementation(() => ({ manifest: { id: "demo", version }, status }))
    mockManager.disablePlugin.mockImplementationOnce(async () => {
      calls.push("disable")
      status = "disabled"
    })
    mockManager.unloadPlugin.mockImplementationOnce(async () => {
      calls.push("unload")
      status = "installed"
    })
    mockInvoke.mockImplementationOnce(async () => {
      calls.push("commit")
      return { pluginId: "demo", warnings: [] }
    })
    mockManager.scanPlugins.mockImplementationOnce(async () => {
      calls.push("scan")
      version = reviewed.version
      return [{ manifest: reviewed }]
    })
    mockManager.enablePlugin.mockImplementationOnce(async () => {
      calls.push("enable-" + version)
      status = "enabled"
    })
    await installPluginFromDirectory("/src/demo", {
      expectedManifest: reviewed as never,
      expectedPluginId: "demo",
    })
    expect(calls).toEqual(["disable", "unload", "commit", "scan", "enable-2.0.0"])
    expect(mockManager.releasePluginRuntimeGraph).toHaveBeenCalled()
  })

  it("restores the runtime and raises no error when cancelled before the files are written", async () => {
    const controller = new AbortController()
    let status = "enabled"
    mockManager.getPlugin.mockImplementation(() => ({
      manifest: { id: "demo", version: "1.0.0" },
      status,
    }))
    mockManager.disablePlugin.mockImplementationOnce(async () => {
      status = "disabled"
      controller.abort()
    })
    mockManager.unloadPlugin.mockImplementationOnce(async () => {
      status = "installed"
    })
    mockManager.enablePlugin.mockImplementationOnce(async () => {
      status = "enabled"
    })
    await expect(
      installPluginFromDirectory("/src/demo", {
        expectedManifest: { id: "demo", version: "2.0.0" } as never,
        signal: controller.signal,
      })
    ).rejects.toBeInstanceOf(PluginInstallCancelledError)
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(status).toBe("enabled")
    expect(mockDispatch).not.toHaveBeenCalled()
  })

  it("reads nothing when it was cancelled before it began", async () => {
    await expect(
      installPluginFromDirectory("/src/demo", { signal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(PluginInstallCancelledError)
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
  })

  it("finishes an install whose cancel came while the host was writing", async () => {
    const controller = new AbortController()
    mockInvoke.mockImplementationOnce(async () => {
      controller.abort()
      return { pluginId: "demo", warnings: [] }
    })
    await expect(
      installPluginFromDirectory("/src/demo", {
        expectedManifest: { id: "demo", version: "2.0.0" } as never,
        signal: controller.signal,
      })
    ).resolves.toEqual({ pluginId: "demo", warnings: [] })
  })

  it("does not report success when discovery still sees the replaced version", async () => {
    mockInvoke.mockResolvedValueOnce({ pluginId: "demo", warnings: [] })
    mockManager.scanPlugins.mockResolvedValueOnce([{ manifest: { id: "demo", version: "1.0.0" } }])
    await expect(
      installPluginFromDirectory("/src/demo", {
        expectedManifest: { id: "demo", version: "2.0.0" } as never,
      })
    ).rejects.toThrow(/plugin_restart_required/)
    expect(mockManager.enablePlugin).not.toHaveBeenCalled()
  })

  it("records a local-directory origin with the version read from the source", async () => {
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    putInstallOrigin.mockClear()
    mockInvoke
      .mockResolvedValueOnce({ id: "demo-plugin", version: "2.1.0" })
      .mockResolvedValueOnce({ pluginId: "demo-plugin", warnings: [] })
    await installPluginFromDirectory("C:/plugins/demo")
    expect(mockInvoke).toHaveBeenNthCalledWith(1, "preview_local_manifest", {
      sourceDir: "C:/plugins/demo",
    })
    expect(putInstallOrigin).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "demo-plugin",
        version: "2.1.0",
        origin: { kind: "local", via: "directory" },
      })
    )
  })

  it("records the caller's origin, provenance and version, or the overlay's version", async () => {
    const { putInstallOrigin } = jest.requireMock("@/lib/db/plugin-install-origins")
    putInstallOrigin.mockClear()
    mockInvoke
      .mockResolvedValueOnce({ id: "embedded", version: "0.3.0" })
      .mockResolvedValueOnce({ pluginId: "embedded", warnings: [] })
    await installPluginFromDirectory("/tmp/cogpack/plugins/embedded", {
      origin: { kind: "local", via: "cogpack-embedded" },
      viaCogpack: { cogpackId: "writer", version: "1.0.0", fingerprint: "f" },
      version: "0.3.0",
    })
    expect(putInstallOrigin).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pluginId: "embedded",
        version: "0.3.0",
        origin: { kind: "local", via: "cogpack-embedded" },
        viaCogpack: { cogpackId: "writer", version: "1.0.0", fingerprint: "f" },
      })
    )

    mockInvoke.mockResolvedValueOnce({ pluginId: "converted", warnings: [] })
    await installPluginFromDirectory("/src/claude-bundle", {
      generatedFiles: { "plugin.json": JSON.stringify({ id: "converted", version: "4.0.0" }) },
    })
    expect(putInstallOrigin).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginId: "converted", version: "4.0.0" })
    )
    expect(mockInvoke).not.toHaveBeenCalledWith("preview_local_manifest", {
      sourceDir: "/src/claude-bundle",
    })
  })

  it("remembers a folder install's source for the watcher, and forgets it on any other origin", async () => {
    localStorage.clear()
    mockInvoke
      .mockResolvedValueOnce({ id: "demo", version: "1.0.0" })
      .mockResolvedValueOnce({ pluginId: "demo", warnings: [] })
    await installPluginFromDirectory("/src/demo", { version: "1.0.0" })
    expect(readUnpackedSources()).toEqual({
      demo: expect.objectContaining({ pluginId: "demo", sourceDir: "/src/demo" }),
    })

    mockInvoke
      .mockResolvedValueOnce({ id: "demo", version: "1.0.0" })
      .mockResolvedValueOnce({ pluginId: "demo", warnings: [] })
    await installPluginFromDirectory("/tmp/cogpack/plugins/demo", {
      origin: { kind: "local", via: "cogpack-embedded" },
      version: "1.0.0",
    })
    expect(readUnpackedSources()).toEqual({})
  })

  it("leaves the remembered source alone when the install fails", async () => {
    localStorage.clear()
    mockInvoke
      .mockResolvedValueOnce({ id: "demo", version: "1.0.0" })
      .mockResolvedValueOnce({ pluginId: "demo", warnings: [] })
    await installPluginFromDirectory("/src/demo", { version: "1.0.0" })
    mockInvoke.mockRejectedValueOnce(new Error("plugin.json is invalid"))
    await expect(installPluginFromDirectory("/src/other", { version: "1.0.0" })).rejects.toThrow()
    expect(readUnpackedSources().demo?.sourceDir).toBe("/src/demo")
  })

  it("calls plugin_install_from_directory and returns the receipt", async () => {
    mockInvoke
      .mockResolvedValueOnce({ id: "demo-plugin", version: "1.0.0" })
      .mockResolvedValueOnce({ pluginId: "demo-plugin", warnings: [] })
    const receipt: InstallFromDirectoryReceipt = await installPluginFromDirectory("C:/plugins/demo")
    expect(mockInvoke).toHaveBeenCalledWith("plugin_install_from_directory", {
      sourceDir: "C:/plugins/demo",
      expectedPluginId: "demo-plugin",
      expectedManifest: { id: "demo-plugin", version: "1.0.0" },
    })
    expect(receipt).toEqual({ pluginId: "demo-plugin", warnings: [] })
    expect(mockDispatch).not.toHaveBeenCalled()
  })

  it("hands the host the reviewed id and manifest to bind the install to (PL02)", async () => {
    const reviewed = { id: "demo-plugin", name: "Demo", version: "1.0.0" } as never
    mockInvoke.mockResolvedValueOnce({ pluginId: "demo-plugin", warnings: [] })
    await installPluginFromDirectory("C:/plugins/demo", {
      expectedPluginId: "demo-plugin",
      expectedManifest: reviewed,
    })
    expect(mockInvoke).toHaveBeenCalledWith("plugin_install_from_directory", {
      sourceDir: "C:/plugins/demo",
      expectedPluginId: "demo-plugin",
      expectedManifest: reviewed,
    })
  })

  it("refuses a receipt for another plugin and records no origin for it (PL02)", async () => {
    mockInvoke
      .mockResolvedValueOnce({ id: "demo-plugin", version: "1.0.0" })
      .mockResolvedValueOnce({ pluginId: "someone.else", warnings: [] })
    await expect(
      installPluginFromDirectory("C:/plugins/demo", { expectedPluginId: "demo-plugin" })
    ).rejects.toThrow(/installed "someone\.else".*not the reviewed "demo-plugin"/)
    expect(readUnpackedSources()["someone.else"]).toBeUndefined()
  })

  it("normalizes missing warnings to an empty array", async () => {
    mockInvoke
      .mockResolvedValueOnce({ id: "demo", version: "1.0.0" })
      .mockResolvedValueOnce({ pluginId: "demo", warnings: undefined as never })
    const receipt = await installPluginFromDirectory("C:/plugins/demo")
    expect(receipt.warnings).toEqual([])
  })

  it("dispatches a plugin:error and rethrows when invoke rejects", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("plugin.json missing"))
    await expect(installPluginFromDirectory("C:/plugins/broken")).rejects.toThrow(
      /plugin.json missing/
    )
    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(mockDispatch.mock.calls[0][0]).toMatchObject({
      stage: "local-install",
      message: expect.stringContaining("plugin.json missing"),
      severity: "error",
      recoverable: true,
    })
  })

  it("short-circuits with a descriptive error when not running in Tauri", async () => {
    mockIsTauri.mockReturnValue(false)
    await expect(installPluginFromDirectory("C:/plugins/demo")).rejects.toThrow(
      /only available in the desktop app/i
    )
    expect(mockInvoke).not.toHaveBeenCalled()
    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "local-install",
        recoverable: false,
      })
    )
  })

  it("forwards the optional pluginName to the error-bus dispatch on failure", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("kaboom"))
    await expect(
      installPluginFromDirectory("C:/plugins/demo", { pluginName: "Demo Plugin" })
    ).rejects.toThrow(/kaboom/)
    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ pluginName: "Demo Plugin" })
    )
  })
})

describe("previewLocalManifest", () => {
  it("calls preview_local_manifest and returns the parsed manifest", async () => {
    mockInvoke.mockResolvedValueOnce({
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      type: "frontend",
    })
    const manifest = await previewLocalManifest("C:/plugins/demo")
    expect(mockInvoke).toHaveBeenCalledWith("preview_local_manifest", {
      sourceDir: "C:/plugins/demo",
    })
    expect(manifest.id).toBe("demo")
  })

  it("rejects with a desktop-only error when not running in Tauri", async () => {
    mockIsTauri.mockReturnValue(false)
    await expect(previewLocalManifest("C:/plugins/demo")).rejects.toThrow(
      /only available in the desktop app/i
    )
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("does NOT dispatch to the error bus on failure (validator surfaces inline)", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("invalid plugin.json"))
    await expect(previewLocalManifest("C:/plugins/broken")).rejects.toThrow(/invalid plugin.json/)
    expect(mockDispatch).not.toHaveBeenCalled()
  })
})
