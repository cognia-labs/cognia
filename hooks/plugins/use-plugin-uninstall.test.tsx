/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

jest.mock("@/lib/plugin/lifecycle/uninstall-plugin", () => ({
  uninstallPluginForHost: jest.fn(async () => {}),
}))
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: jest.fn(() => false),
}))
jest.mock("@/lib/plugin/lifecycle/paired-host-packages", () => ({
  pluginPackageRoute: jest.fn(() => ({ kind: "host" })),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

import { toast } from "sonner"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import { pluginPackageRoute } from "@/lib/plugin/lifecycle/paired-host-packages"
import { uninstallPluginForHost } from "@/lib/plugin/lifecycle/uninstall-plugin"
import { usePluginsStore } from "@/stores/plugins"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"

import { pluginUninstallBlockReason, usePluginUninstall } from "./use-plugin-uninstall"

beforeEach(() => {
  jest.clearAllMocks()
  ;(isMirroredPluginClient as jest.Mock).mockReturnValue(false)
  usePluginsStore.setState({ detailPluginId: null, selection: new Set() })
})

it("keeps the new Host's same-id detail and selection intact when the old uninstall returns", async () => {
  const pending = Promise.withResolvers<void>()
  jest.mocked(uninstallPluginForHost).mockReturnValueOnce(pending.promise)
  const { result } = renderHook(() => usePluginUninstall())
  const receipt = result.current({ pluginId: "p1", name: "Web Tools" })
  await act(async () => {
    await runRuntimeTargetTransition(async () => {})
    usePluginsStore.setState({ detailPluginId: "p1", selection: new Set(["p1"]) })
    pending.resolve()
    await receipt
  })
  expect(usePluginsStore.getState().detailPluginId).toBe("p1")
  expect([...usePluginsStore.getState().selection]).toEqual(["p1"])
  expect(toast.success).not.toHaveBeenCalled()
})

describe("pluginUninstallBlockReason", () => {
  it("blocks built-ins everywhere and asks nothing else of this host", () => {
    expect(pluginUninstallBlockReason({ source: "marketplace" })).toBeNull()
    expect(pluginUninstallBlockReason({ source: "marketplace", path: "builtin://x" })).toBe(
      "builtin"
    )
    expect(pluginUninstallBlockReason({ source: "builtin" })).toBe("builtin")
    expect(pluginPackageRoute).not.toHaveBeenCalled()
  })

  it("lets a paired client uninstall through its Host, and says why it cannot be asked", () => {
    ;(isMirroredPluginClient as jest.Mock).mockReturnValue(true)
    expect(pluginUninstallBlockReason({ source: "marketplace" })).toBeNull()
    expect(pluginUninstallBlockReason({ source: "builtin" })).toBe("builtin")
    ;(pluginPackageRoute as jest.Mock).mockReturnValueOnce({
      kind: "blocked",
      reason: "hostOffline",
    })
    expect(pluginUninstallBlockReason({ source: "marketplace" })).toBe("hostOffline")
    expect(pluginPackageRoute).toHaveBeenCalledWith("uninstall")
  })
})

describe("usePluginUninstall", () => {
  it("closes the open detail and drops the plugin from the selection on success", async () => {
    usePluginsStore.setState({ detailPluginId: "p1", selection: new Set(["p1", "p2"]) })
    const { result } = renderHook(() => usePluginUninstall())
    let ok = false
    await act(async () => {
      ok = await result.current({ pluginId: "p1", name: "Web Tools" })
    })
    expect(ok).toBe(true)
    expect(uninstallPluginForHost).toHaveBeenCalledWith("p1", {})
    expect(usePluginsStore.getState().detailPluginId).toBeNull()
    expect([...usePluginsStore.getState().selection]).toEqual(["p2"])
    expect(toast.success).toHaveBeenCalledWith("Web Tools uninstalled")
  })

  it("says nothing when the approval was called off", async () => {
    ;(uninstallPluginForHost as jest.Mock).mockRejectedValueOnce(new PluginInstallCancelledError())
    const { result } = renderHook(() => usePluginUninstall())
    let ok = true
    await act(async () => {
      ok = await result.current({ pluginId: "p1", name: "Web Tools" })
    })
    expect(ok).toBe(false)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("toasts a localized reason with a View details action on failure", async () => {
    usePluginsStore.setState({ detailPluginId: "p1", selection: new Set(["p1"]) })
    ;(uninstallPluginForHost as jest.Mock).mockRejectedValueOnce(
      new Error('Cannot stop plugin "p1": required by "p2"')
    )
    const { result } = renderHook(() => usePluginUninstall())
    let ok = true
    await act(async () => {
      ok = await result.current({ pluginId: "p1", name: "Web Tools" })
    })
    expect(ok).toBe(false)
    expect(toast.error).toHaveBeenCalledWith(
      "Couldn't uninstall Web Tools",
      expect.objectContaining({
        description: "Other plugins depend on it: p2. Disable or uninstall them first.",
        action: expect.objectContaining({ label: "View details" }),
      })
    )
    // Nothing was removed, so nothing that points at it is cleared.
    expect(usePluginsStore.getState().detailPluginId).toBe("p1")
    expect(usePluginsStore.getState().selection.has("p1")).toBe(true)
  })
})
