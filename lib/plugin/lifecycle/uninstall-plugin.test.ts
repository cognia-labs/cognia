/** @jest-environment node */

import { mirrorViolations } from "@/lib/plugin/lifecycle/contract"

const mockRemoveTables = jest.fn()
jest.mock("@/lib/plugin/dexie/bridge", () => ({
  removePluginTables: (...args: unknown[]) => mockRemoveTables(...args),
}))
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: jest.fn(),
}))
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: jest.fn(() => false),
}))
const mockUninstallOnHost = jest.fn(async (_id: string, _purge: boolean) => {})
jest.mock("./paired-host-packages", () => ({
  uninstallPluginOnHost: (id: string, purge: boolean) => mockUninstallOnHost(id, purge),
}))
jest.mock("@/lib/plugin/bridge/scheduled-task-bridge", () => ({
  unregisterScheduledTasksForPlugin: jest.fn(async () => {}),
}))
jest.mock("@/lib/db/plugins", () => ({
  deletePlugin: jest.fn(async () => {}),
  getPlugin: jest.fn(),
}))
const mockScope = { assertActive: jest.fn() }
jest.mock("@/lib/db/schema", () => ({
  getDb: jest.fn(),
  captureDatabaseScope: jest.fn(() => mockScope),
}))
jest.mock("@/lib/plugin/api/storage-api", () => ({
  purgePluginStoredValues: jest.fn(async () => {}),
}))
jest.mock("@/stores/plugin-runtime/plugin-store", () => ({
  usePluginStore: { getState: jest.fn() },
}))
jest.mock("@/lib/plugin/telemetry/recorder", () => ({
  deletePluginTelemetryData: jest.fn(async () => 0),
}))
jest.mock("@/lib/plugin/security/audit-log-store", () => ({
  deletePluginAuditLog: jest.fn(async () => 0),
}))

import { deletePlugin, getPlugin } from "@/lib/db/plugins"
import { getDb } from "@/lib/db/schema"
import { unregisterScheduledTasksForPlugin } from "@/lib/plugin/bridge/scheduled-task-bridge"
import { purgePluginStoredValues } from "@/lib/plugin/api/storage-api"
import { getPluginManager } from "@/lib/plugin/core/manager"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { deletePluginAuditLog } from "@/lib/plugin/security/audit-log-store"
import { deletePluginTelemetryData } from "@/lib/plugin/telemetry/recorder"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

import { uninstallPluginForHost } from "./uninstall-plugin"
import { PluginInstallCancelledError } from "./install-cancellation"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"

const uninstallPlugin = jest.fn(async (_id: string, _opts?: { purgeData?: boolean }) => {})
const purgeUnregisteredPlugin = jest.fn(async (_id: string) => {})
const permissionsDelete = jest.fn(async () => 0)
const analyticsDelete = jest.fn(async () => 0)

function setRuntime(ids: string[]) {
  ;(usePluginStore.getState as jest.Mock).mockReturnValue({
    plugins: Object.fromEntries(ids.map((id) => [id, { id }])),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockScope.assertActive.mockReset()
  ;(isMirroredPluginClient as jest.Mock).mockReturnValue(false)
  ;(getPluginManager as jest.Mock).mockReturnValue({ uninstallPlugin, purgeUnregisteredPlugin })
  ;(getDb as jest.Mock).mockReturnValue({
    pluginPermissions: { where: () => ({ equals: () => ({ delete: permissionsDelete }) }) },
    pluginAnalytics: { where: () => ({ equals: () => ({ delete: analyticsDelete }) }) },
  })
  setRuntime(["p1"])
})

describe("uninstallPluginForHost", () => {
  it.each([{ source: "builtin" }, { source: "marketplace", path: "builtin://p1" }])(
    "refuses to remove bundled data before discovery (%j)",
    async (installed) => {
      setRuntime([])
      const removeUnregisteredPackage = jest.fn(async () => {})
      jest
        .mocked(getPlugin)
        .mockResolvedValueOnce({ id: "p1", ...installed } as NonNullable<
          Awaited<ReturnType<typeof getPlugin>>
        >)
      await expect(
        uninstallPluginForHost("p1", { cascade: true, removeUnregisteredPackage })
      ).rejects.toThrow(/Built-in/)
      expect(removeUnregisteredPackage).not.toHaveBeenCalled()
      expect(purgeUnregisteredPlugin).not.toHaveBeenCalled()
      expect(unregisterScheduledTasksForPlugin).not.toHaveBeenCalled()
      expect(deletePlugin).not.toHaveBeenCalled()
    }
  )
  it("keeps a delayed import from forwarding the old confirmation to a new Host", async () => {
    jest.mocked(isMirroredPluginClient).mockReturnValue(true)
    const pending = uninstallPluginForHost("p1", { cascade: true })
    await runRuntimeTargetTransition(async () => {})
    await expect(pending).rejects.toBeInstanceOf(PluginInstallCancelledError)
    expect(mockUninstallOnHost).not.toHaveBeenCalled()
  })

  it("does not drop tables or schedules after the active route changes during a purge", async () => {
    setRuntime([])
    purgeUnregisteredPlugin.mockImplementationOnce(async () => {
      await runRuntimeTargetTransition(async () => {})
    })
    await expect(uninstallPluginForHost("p1", { cascade: true })).rejects.toBeInstanceOf(
      PluginInstallCancelledError
    )
    expect(mockRemoveTables).not.toHaveBeenCalled()
    expect(unregisterScheduledTasksForPlugin).not.toHaveBeenCalled()
    expect(deletePlugin).not.toHaveBeenCalled()
  })
  it("finishes interrupted CLI cleanup after restart when the package is already absent", async () => {
    setRuntime([])
    const scanPlugins = jest.fn(async () => [])
    const hasUnresolvedActivationResources = jest
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValue(false)
    ;(getPluginManager as jest.Mock).mockReturnValue({
      scanPlugins,
      uninstallPlugin,
      purgeUnregisteredPlugin,
      hasUnresolvedActivationResources,
    })
    await expect(uninstallPluginForHost("p1", { fromCli: true, cascade: true })).rejects.toThrow(
      "Plugin cleanup is incomplete"
    )
    expect(mockRemoveTables).not.toHaveBeenCalled()
    expect(deletePlugin).not.toHaveBeenCalled()
    await expect(
      uninstallPluginForHost("p1", { fromCli: true, cascade: true, packagePresent: true })
    ).rejects.toThrow("could not be discovered")
    expect(mockRemoveTables).not.toHaveBeenCalled()
    expect(deletePlugin).not.toHaveBeenCalled()
    mockRemoveTables.mockRejectedValueOnce(new Error("data still present"))
    await expect(uninstallPluginForHost("p1", { cascade: true, fromCli: true })).rejects.toThrow(
      "data still present"
    )
    expect(deletePlugin).not.toHaveBeenCalled()
    await uninstallPluginForHost("p1", { cascade: true, fromCli: true })
    expect(scanPlugins).toHaveBeenCalledTimes(4)
    expect(mockRemoveTables).toHaveBeenCalledWith(expect.any(Function), "p1", "purge")
    expect(deletePlugin).toHaveBeenCalledWith("p1")
  })

  it("tears the runtime down through the manager before removing the row", async () => {
    const order: string[] = []
    uninstallPlugin.mockImplementationOnce(async () => {
      order.push("manager")
    })
    ;(unregisterScheduledTasksForPlugin as jest.Mock).mockImplementationOnce(async () => {
      order.push("scheduled")
    })
    ;(deletePlugin as jest.Mock).mockImplementationOnce(async () => {
      order.push("row")
    })
    await uninstallPluginForHost("p1")
    expect(uninstallPlugin).toHaveBeenCalledWith("p1", { purgeData: false })
    expect(order).toEqual(["manager", "scheduled", "row"])
    expect(permissionsDelete).not.toHaveBeenCalled()
    expect(deletePluginTelemetryData).not.toHaveBeenCalled()
    expect(deletePluginAuditLog).not.toHaveBeenCalled()
    expect(purgePluginStoredValues).not.toHaveBeenCalled()
  })

  it("deletes nothing from an account activated while the package was removed (D02)", async () => {
    uninstallPlugin.mockImplementationOnce(async () => {
      mockScope.assertActive.mockImplementation(() => {
        throw new Error("another account is active")
      })
    })
    await expect(uninstallPluginForHost("p1", { cascade: true })).rejects.toThrow("another account")
    for (const removal of [
      mockRemoveTables,
      deletePlugin,
      permissionsDelete,
      purgePluginStoredValues,
    ])
      expect(removal).not.toHaveBeenCalled()
  })

  it("purges plugin data and cascades the host rows when asked", async () => {
    await uninstallPluginForHost("p1", { cascade: true })
    expect(uninstallPlugin).toHaveBeenCalledWith("p1", { purgeData: true })
    expect(permissionsDelete).toHaveBeenCalled()
    expect(analyticsDelete).toHaveBeenCalled()
    expect(deletePluginTelemetryData).toHaveBeenCalledWith("p1")
    expect(deletePluginAuditLog).toHaveBeenCalledWith("p1")
    expect(purgePluginStoredValues).toHaveBeenCalledWith("p1")
  })

  it("keeps the row when the manager refuses", async () => {
    uninstallPlugin.mockRejectedValueOnce(new Error('Cannot stop plugin "p1": required by "p2"'))
    await expect(uninstallPluginForHost("p1")).rejects.toThrow(/required by/)
    expect(deletePlugin).not.toHaveBeenCalled()
  })

  it("removes a row the runtime never loaded without asking the manager", async () => {
    setRuntime([])
    await uninstallPluginForHost("draft")
    expect(uninstallPlugin).not.toHaveBeenCalled()
    expect(purgeUnregisteredPlugin).not.toHaveBeenCalled()
    expect(deletePlugin).toHaveBeenCalledWith("draft")
  })

  it("deletes the native data an earlier uninstall kept when asked to (N02)", async () => {
    setRuntime([])
    await uninstallPluginForHost("gone", { cascade: true })
    expect(purgeUnregisteredPlugin).toHaveBeenCalledWith("gone")
    expect(mockRemoveTables).toHaveBeenCalledWith(expect.any(Function), "gone", "purge")

    purgeUnregisteredPlugin.mockRejectedValueOnce(new Error("EBUSY"))
    ;(deletePlugin as jest.Mock).mockClear()
    await expect(uninstallPluginForHost("gone", { cascade: true })).rejects.toThrow("EBUSY")
    expect(deletePlugin).not.toHaveBeenCalled()
  })

  it("asks the Host from a mirrored client (ADR-0258 mirror clause replaces-nothing)", async () => {
    ;(isMirroredPluginClient as jest.Mock).mockReturnValue(true)
    await uninstallPluginForHost("p1")
    await uninstallPluginForHost("p2", { cascade: true })
    expect(mockUninstallOnHost.mock.calls).toEqual([
      ["p1", false],
      ["p2", true],
    ])
    mockUninstallOnHost.mockRejectedValueOnce(new Error("the Host refused"))
    await expect(uninstallPluginForHost("p1")).rejects.toThrow("the Host refused")
    expect(uninstallPlugin).not.toHaveBeenCalled()
    expect(deletePlugin).not.toHaveBeenCalled()
    expect(
      mirrorViolations({
        packageOperations:
          (uninstallPlugin as jest.Mock).mock.calls.length +
          (deletePlugin as jest.Mock).mock.calls.length,
        localRuntimeCalls: 0,
        reportedBeforeAnswer: "queued",
        readBackAfterAnswer: true,
      })
    ).not.toContain("replaces-nothing")
  })
})

describe("a package the runtime never registered", () => {
  it("is removed before its records, and never through the manager", async () => {
    setRuntime([])
    const order: string[] = []
    const removeUnregisteredPackage = jest.fn(async () => {
      order.push("package")
    })
    ;(deletePlugin as jest.Mock).mockImplementationOnce(async () => {
      order.push("row")
    })
    await uninstallPluginForHost("disk-only", { removeUnregisteredPackage })
    expect(uninstallPlugin).not.toHaveBeenCalled()
    expect(order).toEqual(["package", "row"])
    expect(unregisterScheduledTasksForPlugin).toHaveBeenCalledWith("disk-only")
  })

  it("keeps the row when the package cannot be removed, so a retry finishes the job", async () => {
    setRuntime([])
    const removeUnregisteredPackage = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error("EBUSY"))
      .mockResolvedValueOnce(undefined)
    await expect(
      uninstallPluginForHost("disk-only", { removeUnregisteredPackage })
    ).rejects.toThrow("EBUSY")
    expect(deletePlugin).not.toHaveBeenCalled()

    await uninstallPluginForHost("disk-only", { removeUnregisteredPackage })
    expect(deletePlugin).toHaveBeenCalledWith("disk-only")
  })

  it("is left alone when the plugin is registered: the manager removes it", async () => {
    const removeUnregisteredPackage = jest.fn(async () => {})
    await uninstallPluginForHost("p1", { removeUnregisteredPackage })
    expect(uninstallPlugin).toHaveBeenCalledWith("p1", { purgeData: false })
    expect(removeUnregisteredPackage).not.toHaveBeenCalled()
    expect(deletePlugin).toHaveBeenCalledWith("p1")
  })
})
