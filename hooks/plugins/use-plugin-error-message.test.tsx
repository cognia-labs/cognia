/**
 * @jest-environment jsdom
 */

import { renderHook } from "@testing-library/react"

const isMirrored = jest.fn(() => false)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => isMirrored(),
}))

import { classifyPluginError, usePluginErrorMessage } from "./use-plugin-error-message"
import { PairedHostPackageError } from "@/lib/plugin/lifecycle/paired-host-packages"
import { PluginDataSnapshotDeclinedError } from "@/lib/plugin/dexie/migration-runner"
import { PluginDataRestoreUnconfirmedError } from "@/lib/plugin/dexie/data-rollback"
import { PythonDependenciesNotReadyError } from "@/lib/plugin/python/dependencies-not-ready"
import type { PythonReadiness } from "@/lib/plugin/python/readiness"

describe("classifyPluginError", () => {
  it.each([
    ['Cannot stop plugin "a": required by "b", "c"', "dependencyInUse", { dependents: "b, c" }],
    [
      'Cannot enable plugin "a": unmet required dependencies — b (missing)',
      "dependencyMissing",
      { dependencies: "b (missing)" },
    ],
    [
      'Cannot load Python plugin "a": the Python runtime is disabled in this profile',
      "pythonDisabled",
      {},
    ],
    ['Plugin "a" is explicitly disabled', "intentDisabled", {}],
    [
      'Plugin "a" has unconfirmed runtime resources; recover it before activation',
      "dirtyRuntime",
      {},
    ],
    ["Plugin not found: a", "notFound", {}],
    ["Plugin manager not initialized. Call initializePluginManager first.", "managerNotReady", {}],
    ["Incompatible plugin: needs tauri", "incompatible", {}],
    ["Signature verification failed for plugin a", "signature", {}],
    ["Invalid plugin manifest: id missing", "invalidManifest", {}],
    [
      `Cannot start VS Code extension "a.b": no Open VSX signature vouches for it. Grant it explicit trust in the plugin's Permissions tab to start it.`,
      "vscodeTrust",
      {},
    ],
  ])("classifies %s", (message, code, values) => {
    expect(classifyPluginError(new Error(message))).toEqual({ code, message, values })
  })

  it.each([
    [
      'Plugin "a" data was migrated to v3; update to v3 or later, or clear plugin data before activating v2',
      "dataVersionAhead",
      { applied: "3", current: "2" },
    ],
    [
      'Auth provider "feishu" is owned by another plugin.',
      "authProviderConflict",
      { provider: "feishu" },
    ],
    [
      new PluginDataSnapshotDeclinedError("notes", 1, 2).message,
      "dataSnapshotDeclined",
      { from: "1", to: "2" },
    ],
    [
      new PluginDataRestoreUnconfirmedError("notes", "0b9d-snap").message,
      "dataRestoreUnconfirmed",
      {},
    ],
  ])("classifies lifecycle guard %s", (message, code, values) => {
    expect(classifyPluginError(new Error(message))).toEqual({ code, message, values })
  })

  it.each<[PythonReadiness, string]>([
    [{ state: "not-prepared", installer: "uv" }, "notPrepared"],
    [{ state: "needs-uv", installer: "uv" }, "needsUv"],
    [{ state: "stale", reasons: ["dependencies"], installer: "uv" }, "stale"],
    [{ state: "preparing", installer: "pip" }, "preparing"],
    [{ state: "failed", message: "pip exited 1", installer: "pip" }, "failed"],
  ])("classifies a Python environment that is not ready (%o)", (readiness, state) => {
    const error = new PythonDependenciesNotReadyError("wiki", readiness)
    // ICU select keys cannot hold a hyphen.
    expect(classifyPluginError(error)).toEqual({
      code: "pythonDependenciesNotReady",
      message: error.message,
      values: { state },
    })
    // `PluginEnableError` wraps it, and the store keeps the class name.
    const wrapped = `PluginEnableError: Failed to enable plugin "wiki": ${error.message}`
    expect(classifyPluginError(wrapped).code).toBe("pythonDependenciesNotReady")
  })

  it("matches messages the store persisted with their class name", () => {
    const stored =
      'PluginDataVersionError: Plugin "a" data was migrated to v3; update to v3 or later, or clear plugin data before activating v2'
    expect(classifyPluginError(stored)).toEqual({
      code: "dataVersionAhead",
      message: stored,
      values: { applied: "3", current: "2" },
    })
    expect(classifyPluginError("Error: Plugin not found: x").code).toBe("notFound")
  })

  it("accepts a bare message string", () => {
    expect(classifyPluginError("Plugin not found: x").code).toBe("notFound")
  })

  it.each([
    ["noHost", "hostNoHost"],
    ["hostOffline", "hostOffline"],
    ["hostTooOld", "hostTooOld"],
    ["notAllowed", "hostNotAllowed"],
  ] as const)("says why the paired Host cannot be asked: %s", (reason, code) => {
    expect(classifyPluginError(new PairedHostPackageError(reason)).code).toBe(code)
  })

  it("explains a Host that kept a package it could not start", () => {
    expect(
      classifyPluginError("plugin_restart_required: demo: the package was replaced but …").code
    ).toBe("hostRestartRequired")
  })

  it("honours an error that carries its own code", () => {
    const error = Object.assign(new Error("whatever"), { pluginErrorCode: "notFound" })
    expect(classifyPluginError(error).code).toBe("notFound")
  })

  it("leaves an unknown message unclassified", () => {
    expect(classifyPluginError(new Error("disk full"))).toEqual({
      code: null,
      message: "disk full",
      values: {},
    })
  })
})

describe("usePluginErrorMessage", () => {
  it("sends a paired device to a new install, not to a switch the Host never reads", () => {
    const untrusted = new Error(
      'Cannot load plugin "a": it runs un-sandboxed JavaScript in the renderer and comes from …'
    )
    const { result } = renderHook(() => usePluginErrorMessage())
    expect(result.current(untrusted)).toMatch(/Permissions section/)
    isMirrored.mockReturnValue(true)
    expect(result.current(untrusted)).toMatch(/Install it again from this device/)
    isMirrored.mockReturnValue(false)
  })

  it("renders the localized sentence for a known failure", () => {
    const { result } = renderHook(() => usePluginErrorMessage())
    expect(result.current(new Error("Plugin not found: x"))).toBe("It's no longer installed.")
  })

  it("falls back to the raw message for an unknown failure", () => {
    const { result } = renderHook(() => usePluginErrorMessage())
    expect(result.current(new Error("disk full"))).toBe("disk full")
  })
})
