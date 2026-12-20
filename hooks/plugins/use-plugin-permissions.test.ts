/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"
import { useMemo } from "react"
import { resetPermissionGuard, getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { usePluginPermissions } from "./use-plugin-permissions"
import {
  isPluginGatewayAvailable,
  grantPluginPermission,
  revokePluginPermission,
  listPluginPermissions,
} from "@/lib/plugin/core/transport"
import { recordSilentFailure } from "@/lib/plugin/contracts/diagnostics-store"
import {
  loadPermissionDecisions,
  recordRevocation,
  recordTierDecision,
} from "@/lib/plugin/security/permission-decisions"

jest.mock("@/lib/plugin/core/transport", () => ({
  ...jest.requireActual("@/lib/plugin/core/transport"),
  isPluginGatewayAvailable: jest.fn(() => false),
  grantPluginPermission: jest.fn().mockResolvedValue(undefined),
  revokePluginPermission: jest.fn().mockResolvedValue(undefined),
  listPluginPermissions: jest.fn().mockResolvedValue([]),
}))
jest.mock("@/lib/plugin/contracts/diagnostics-store", () => ({
  ...jest.requireActual("@/lib/plugin/contracts/diagnostics-store"),
  recordSilentFailure: jest.fn(),
}))
jest.mock("@/lib/plugin/security/permission-decisions", () => ({
  loadPermissionDecisions: jest.fn().mockResolvedValue({ revoked: new Set(), tiers: new Map() }),
  recordRevocation: jest.fn().mockResolvedValue(undefined),
  recordTierDecision: jest.fn().mockResolvedValue(undefined),
}))

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(grantPluginPermission).mockReset().mockResolvedValue(undefined)
  jest.mocked(revokePluginPermission).mockReset().mockResolvedValue(undefined)
  jest.mocked(listPluginPermissions).mockReset().mockResolvedValue([])
  jest.mocked(isPluginGatewayAvailable).mockReturnValue(false)
  jest.mocked(recordRevocation).mockReset().mockResolvedValue(undefined)
  jest.mocked(recordTierDecision).mockReset().mockResolvedValue(undefined)
  resetPermissionGuard()
})

describe("usePluginPermissions", () => {
  it("updates another permissions view after a grant or revocation", () => {
    const observer = renderHook(() => {
      const permissions = usePluginPermissions()
      return useMemo(() => permissions.getGranted("shared-view"), [permissions])
    })
    const actions = renderHook(() => usePluginPermissions())
    expect(observer.result.current).toEqual([])
    act(() => actions.result.current.grant("shared-view", "process:spawn"))
    expect(observer.result.current).toContain("process:spawn")
    act(() => actions.result.current.revoke("shared-view", "process:spawn"))
    expect(observer.result.current).not.toContain("process:spawn")
  })

  it("request preserves an existing expiring manifest grant without rewriting the host", async () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    const guard = getPermissionGuard()
    guard.grant("temporary", "process:spawn", { expiresIn: 1000, grantedBy: "manifest" })
    const { result } = renderHook(() => usePluginPermissions())
    let allowed = false
    await act(async () => {
      allowed = await result.current.request("temporary", "process:spawn")
    })
    expect(allowed).toBe(true)
    expect(grantPluginPermission).not.toHaveBeenCalled()
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 2000)
    expect(guard.check("temporary", "process:spawn")).toBe(false)
    clock.mockRestore()
  })

  it("keeps an existing grant when native writes are unavailable", async () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    jest.mocked(grantPluginPermission).mockRejectedValue(new Error("host unavailable"))
    getPermissionGuard().registerPlugin("existing", ["process:spawn"])
    const { result } = renderHook(() => usePluginPermissions())
    let allowed = false
    await act(async () => {
      allowed = await result.current.request("existing", "process:spawn")
    })
    expect(allowed).toBe(true)
    expect(result.current.getGranted("existing")).toContain("process:spawn")
    expect(grantPluginPermission).not.toHaveBeenCalled()
    expect(recordSilentFailure).not.toHaveBeenCalled()
  })

  it("enforces disabled runtime grants before writing to the native host", () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    getPermissionGuard({ allowRuntimeGrants: false })
    const { result } = renderHook(() => usePluginPermissions())
    expect(() => result.current.grant("native", "process:spawn")).toThrow(
      "Runtime permission grants are disabled"
    )
    expect(grantPluginPermission).not.toHaveBeenCalled()
  })

  it("rolls back a requested local grant when native persistence fails", async () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    jest.mocked(grantPluginPermission).mockRejectedValueOnce(new Error("host unavailable"))
    getPermissionGuard().setRequestHandler(async () => true)
    const { result } = renderHook(() => usePluginPermissions())
    let granted = true
    await act(async () => {
      granted = await result.current.request("native-request", "process:spawn")
    })
    expect(granted).toBe(false)
    expect(result.current.getGranted("native-request")).not.toContain("process:spawn")
  })
  it("confirms native revocation before showing permission as revoked", async () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    const guard = getPermissionGuard()
    guard.registerPlugin("native", ["process:spawn"])
    let finish!: () => void
    jest.mocked(revokePluginPermission).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const { result } = renderHook(() => usePluginPermissions())
    act(() => result.current.revoke("native", "process:spawn"))
    expect(revokePluginPermission).toHaveBeenCalledWith("native", "process:spawn")
    expect(result.current.getGranted("native")).toContain("process:spawn")
    await act(async () => {
      finish()
      await Promise.resolve()
    })
    expect(result.current.getGranted("native")).not.toContain("process:spawn")
  })

  it("keeps a failed native revocation visible instead of claiming success", async () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    jest.mocked(revokePluginPermission).mockRejectedValueOnce(new Error("disk write failed"))
    getPermissionGuard().registerPlugin("native", ["process:spawn"])
    const { result } = renderHook(() => usePluginPermissions())
    await act(async () => {
      result.current.revoke("native", "process:spawn")
    })
    expect(result.current.getGranted("native")).toContain("process:spawn")
    expect(recordSilentFailure).toHaveBeenCalled()
  })

  it("mirrors user grants to the native permission ledger", async () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    const { result } = renderHook(() => usePluginPermissions())
    await act(async () => {
      result.current.grant("native", "process:spawn")
    })
    expect(grantPluginPermission).toHaveBeenCalledWith("native", "process:spawn", "user", undefined)
    expect(result.current.getGranted("native")).toContain("process:spawn")
  })

  it("revokeAll includes permissions that exist only in the native ledger", async () => {
    jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    jest.mocked(listPluginPermissions).mockResolvedValueOnce(["process:spawn"])
    getPermissionGuard().registerPlugin("native", ["clipboard:read"])
    const { result } = renderHook(() => usePluginPermissions())
    await act(async () => {
      result.current.revokeAll("native")
    })
    expect(revokePluginPermission).toHaveBeenCalledWith("native", "process:spawn")
    expect(revokePluginPermission).toHaveBeenCalledWith("native", "clipboard:read")
    expect(result.current.getGranted("native")).toEqual([])
  })
  it("exposes static groups, dangerous, and descriptions tables", () => {
    const { result } = renderHook(() => usePluginPermissions())
    expect(result.current.groups.filesystem).toContain("filesystem:read")
    expect(result.current.dangerous).toContain("shell:execute")
    expect(result.current.descriptions["clipboard:read"]).toBeTruthy()
  })

  it("grant + revoke flow drives getGranted and getHolders", () => {
    const { result } = renderHook(() => usePluginPermissions())
    act(() => result.current.grant("plugin_a", "clipboard:read"))
    expect(result.current.getGranted("plugin_a")).toContain("clipboard:read")
    expect(result.current.getHolders("clipboard:read")).toContain("plugin_a")
    act(() => result.current.revoke("plugin_a", "clipboard:read"))
    expect(result.current.getGranted("plugin_a")).not.toContain("clipboard:read")
  })

  it("revokeAll empties the plugin's permission set", () => {
    const guard = getPermissionGuard()
    guard.registerPlugin("plugin_b", ["clipboard:read", "filesystem:read"])
    const { result } = renderHook(() => usePluginPermissions())
    expect(result.current.getGranted("plugin_b").length).toBe(2)
    act(() => result.current.revokeAll("plugin_b"))
    expect(result.current.getGranted("plugin_b")).toEqual([])
  })

  it("isDangerous reflects DANGEROUS_PERMISSIONS", () => {
    const { result } = renderHook(() => usePluginPermissions())
    expect(result.current.isDangerous("shell:execute")).toBe(true)
    expect(result.current.isDangerous("clipboard:read")).toBe(false)
  })

  it("request returns true when handler grants and false when handler denies", async () => {
    const guard = getPermissionGuard()
    const { result } = renderHook(() => usePluginPermissions())

    guard.setRequestHandler(async () => true)
    let r = false
    await act(async () => {
      r = await result.current.request("plugin_c", "filesystem:read", "test")
    })
    expect(r).toBe(true)
    expect(result.current.getGranted("plugin_c")).toContain("filesystem:read")

    guard.setRequestHandler(async () => false)
    let r2 = true
    await act(async () => {
      r2 = await result.current.request("plugin_d", "network:fetch", "test")
    })
    expect(r2).toBe(false)
    expect(result.current.getGranted("plugin_d")).not.toContain("network:fetch")
  })

  it("auditLog reflects grant / revoke actions", () => {
    const { result, rerender } = renderHook(() => usePluginPermissions())
    act(() => result.current.grant("plugin_e", "clipboard:write"))
    rerender()
    expect(
      result.current.auditLog.some((e) => e.pluginId === "plugin_e" && e.action === "grant")
    ).toBe(true)
  })

  it("streams background guard audit entries into auditLog live", async () => {
    const guard = getPermissionGuard()
    guard.registerPlugin("bg-plugin", ["clipboard:read"])
    const { result } = renderHook(() => usePluginPermissions())
    expect(result.current.auditLog.some((e) => e.pluginId === "bg-plugin")).toBe(false)

    act(() => {
      guard.check("bg-plugin", "clipboard:read", "background-read")
    })
    await waitFor(() =>
      expect(
        result.current.auditLog.some(
          (e) => e.pluginId === "bg-plugin" && e.context === "background-read"
        )
      ).toBe(true)
    )
  })

  describe("setPolicy", () => {
    beforeEach(() => {
      jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
    })

    it.each([
      ["ask", "confirm"],
      ["silent", "silent"],
    ] as const)(
      "grants back a revoked permission at %s, updating the native ledger only once",
      async (policy, tier) => {
        const guard = getPermissionGuard()
        guard.registerPlugin("policy", ["clipboard:read"])
        guard.revoke("policy", "clipboard:read")
        const { result } = renderHook(() => usePluginPermissions())
        await act(() => result.current.setPolicy("policy", "clipboard:read", policy))
        expect(loadPermissionDecisions).toHaveBeenCalledWith("policy")
        expect(result.current.getGranted("policy")).toContain("clipboard:read")
        expect(result.current.getTier("policy", "clipboard:read")).toBe(tier)
        expect(guard.isRevoked("policy", "clipboard:read")).toBe(false)
        expect(recordRevocation).toHaveBeenCalledWith("policy", ["clipboard:read"], false)
        expect(recordTierDecision).toHaveBeenCalledWith("policy", "clipboard:read", tier)
        expect(grantPluginPermission).toHaveBeenCalledTimes(policy === "silent" ? 1 : 0)
        expect(revokePluginPermission).toHaveBeenCalledTimes(policy === "ask" ? 1 : 0)
      }
    )

    it("waits for a blocked decision to reach the native ledger before resolving", async () => {
      getPermissionGuard().registerPlugin("policy", ["clipboard:read"])
      let accept!: () => void
      const native = new Promise<void>((resolve) => {
        accept = resolve
      })
      jest.mocked(revokePluginPermission).mockReturnValueOnce(native)
      const { result } = renderHook(() => usePluginPermissions())
      const settled = jest.fn()
      const pending = result.current.setPolicy("policy", "clipboard:read", "blocked").then(settled)
      await waitFor(() =>
        expect(revokePluginPermission).toHaveBeenCalledWith("policy", "clipboard:read")
      )
      expect(settled).not.toHaveBeenCalled()
      expect(result.current.getGranted("policy")).toContain("clipboard:read")
      await act(async () => {
        accept()
        await pending
      })
      expect(settled).toHaveBeenCalledTimes(1)
      expect(result.current.getGranted("policy")).toEqual([])
      expect(recordRevocation).toHaveBeenCalledWith("policy", ["clipboard:read"], true)
      expect(recordTierDecision).not.toHaveBeenCalled()
    })

    it.each(["silent", "ask", "blocked"] as const)(
      "rejects a refused native %s change without altering the live or saved decision",
      async (policy) => {
        const guard = getPermissionGuard()
        guard.registerPlugin("policy", ["clipboard:read"])
        guard.setTier("policy", "clipboard:read", "forbid")
        const write = policy === "silent" ? grantPluginPermission : revokePluginPermission
        jest.mocked(write).mockRejectedValueOnce(new Error("native refused"))
        const { result } = renderHook(() => usePluginPermissions())
        await expect(result.current.setPolicy("policy", "clipboard:read", policy)).rejects.toThrow(
          "native refused"
        )
        expect(result.current.getGranted("policy")).toContain("clipboard:read")
        expect(result.current.getTier("policy", "clipboard:read")).toBe("forbid")
        expect(recordSilentFailure).toHaveBeenCalledWith(
          "policy",
          expect.objectContaining({ site: "permission.uiHostMutation" }),
          expect.any(Error)
        )
        expect(recordRevocation).not.toHaveBeenCalled()
        expect(recordTierDecision).not.toHaveBeenCalled()
      }
    )

    it("respects disabled runtime grants before any host write", async () => {
      getPermissionGuard({ allowRuntimeGrants: false })
      const { result } = renderHook(() => usePluginPermissions())
      await expect(result.current.setPolicy("policy", "clipboard:read", "silent")).rejects.toThrow(
        "Runtime permission grants are disabled"
      )
      expect(grantPluginPermission).not.toHaveBeenCalled()
      expect(recordTierDecision).not.toHaveBeenCalled()
    })

    it.each(["confirm", "forbid"] as const)(
      "restores a grant without raising its %s tier",
      async (tier) => {
        const guard = getPermissionGuard()
        guard.registerPlugin("policy", ["clipboard:read"])
        guard.setTier("policy", "clipboard:read", tier)
        guard.revoke("policy", "clipboard:read")
        const { result } = renderHook(() => usePluginPermissions())
        await act(async () => {
          result.current.grant("policy", "clipboard:read", { grantedBy: "user" })
        })
        expect(result.current.getTier("policy", "clipboard:read")).toBe(tier)
        expect(result.current.getGranted("policy")).toContain("clipboard:read")
        expect(grantPluginPermission).not.toHaveBeenCalled()
        expect(revokePluginPermission).toHaveBeenCalledWith("policy", "clipboard:read")
      }
    )
  })

  describe("saved decisions (A12)", () => {
    it("saves a revocation and a grant-back so the next load keeps them", async () => {
      getPermissionGuard().registerPlugin("saved", ["clipboard:read"])
      const { result } = renderHook(() => usePluginPermissions())
      await act(async () => {
        result.current.revoke("saved", "clipboard:read")
      })
      expect(recordRevocation).toHaveBeenLastCalledWith("saved", ["clipboard:read"], true)
      await act(async () => {
        result.current.grant("saved", "clipboard:read")
      })
      expect(recordRevocation).toHaveBeenLastCalledWith("saved", ["clipboard:read"], false)
    })

    it("does not save a revocation the native ledger refused", async () => {
      jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
      jest.mocked(revokePluginPermission).mockRejectedValueOnce(new Error("disk write failed"))
      getPermissionGuard().registerPlugin("saved", ["clipboard:read"])
      const { result } = renderHook(() => usePluginPermissions())
      await act(async () => {
        result.current.revoke("saved", "clipboard:read")
      })
      expect(recordRevocation).not.toHaveBeenCalled()
    })

    it("saves revokeAll for every permission it took, including native-only ones", async () => {
      jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
      jest.mocked(listPluginPermissions).mockResolvedValueOnce(["process:spawn"])
      getPermissionGuard().registerPlugin("saved", ["clipboard:read"])
      const { result } = renderHook(() => usePluginPermissions())
      await act(async () => {
        result.current.revokeAll("saved")
      })
      expect(recordRevocation).toHaveBeenCalledTimes(1)
      const [pluginId, permissions, revoked] = jest.mocked(recordRevocation).mock.calls[0]
      expect(pluginId).toBe("saved")
      expect([...permissions].sort()).toEqual(["clipboard:read", "process:spawn"])
      expect(revoked).toBe(true)
    })

    it("saves a tier choice and keeps the native ledger to the silent tier", async () => {
      jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
      getPermissionGuard().registerPlugin("saved", ["shell:execute", "clipboard:read"])
      const { result } = renderHook(() => usePluginPermissions())

      await act(async () => {
        result.current.setTier("saved", "shell:execute", "silent")
      })
      expect(recordTierDecision).toHaveBeenLastCalledWith("saved", "shell:execute", "silent")
      expect(grantPluginPermission).toHaveBeenCalledWith("saved", "shell:execute", "user")

      await act(async () => {
        result.current.setTier("saved", "clipboard:read", "confirm")
      })
      expect(revokePluginPermission).toHaveBeenCalledWith("saved", "clipboard:read")

      await act(async () => {
        result.current.setTier("saved", "shell:execute", "forbid")
      })
      expect(revokePluginPermission).toHaveBeenCalledWith("saved", "shell:execute")
      expect(result.current.getTier("saved", "shell:execute")).toBe("forbid")
    })

    it("never grants natively a silent tier on a permission the plugin does not hold", async () => {
      jest.mocked(isPluginGatewayAvailable).mockReturnValue(true)
      getPermissionGuard().registerPlugin("saved", ["clipboard:read"])
      getPermissionGuard().revoke("saved", "clipboard:read")
      const { result } = renderHook(() => usePluginPermissions())
      await act(async () => {
        result.current.setTier("saved", "clipboard:read", "silent")
      })
      expect(grantPluginPermission).not.toHaveBeenCalled()
      expect(revokePluginPermission).toHaveBeenCalledWith("saved", "clipboard:read")
    })

    it("reports a decision that could not be saved", async () => {
      jest.mocked(recordTierDecision).mockRejectedValueOnce(new Error("quota"))
      getPermissionGuard().registerPlugin("saved", ["clipboard:read"])
      const { result } = renderHook(() => usePluginPermissions())
      await act(async () => {
        result.current.setTier("saved", "clipboard:read", "forbid")
      })
      await waitFor(() =>
        expect(recordSilentFailure).toHaveBeenCalledWith(
          "saved",
          expect.objectContaining({ site: "permission.saveDecision" }),
          expect.any(Error)
        )
      )
      // The live choice still holds for this session.
      expect(result.current.getTier("saved", "clipboard:read")).toBe("forbid")
    })
  })
})
