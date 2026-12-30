/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

jest.mock("@/lib/plugin/core/set-plugin-enabled-for-host", () => ({
  isMirroredPluginClient: jest.fn(() => false),
}))
jest.mock("./use-plugin-runtime-profile", () => ({
  usePluginRuntimeProfile: jest.fn(() => "browser"),
}))

import { isMirroredPluginClient } from "@/lib/plugin/core/set-plugin-enabled-for-host"

import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"

import {
  evaluatePluginEnableGate,
  useEffectivePluginRuntimeProfile,
  usePluginEnableGate,
} from "./use-plugin-enable-gate"
import { usePluginRuntimeProfile } from "./use-plugin-runtime-profile"

const desktopOnly = {
  id: "desk",
  runtimeCompatibility: {
    tauri: { availability: "supported" },
    browser: { availability: "unsupported", reason: "Needs the native shell" },
  },
}
const everywhere = {
  id: "all",
  runtimeCompatibility: {
    tauri: { availability: "supported" },
    browser: { availability: "supported" },
    mobile: { availability: "supported" },
  },
}

afterEach(() => __resetRuntimeSnapshotForTesting())
beforeEach(() => {
  jest.clearAllMocks()
  ;(isMirroredPluginClient as jest.Mock).mockReturnValue(false)
  ;(usePluginRuntimeProfile as jest.Mock).mockReturnValue("browser")
})

describe("evaluatePluginEnableGate", () => {
  it("blocks a plugin whose manifest refuses the profile, with the author's reason", () => {
    const gate = evaluatePluginEnableGate(desktopOnly, "browser")
    expect(gate.blocked).toBe(true)
    expect(gate.authorReason).toBe("Needs the native shell")
  })

  it("inherits the browser reason on mobile when mobile is undeclared", () => {
    expect(evaluatePluginEnableGate(desktopOnly, "mobile").authorReason).toBe(
      "Needs the native shell"
    )
  })

  it("inherits the reason on a Host without a screen by the rule that blocks it", () => {
    const gate = evaluatePluginEnableGate({ ...desktopOnly, type: "frontend" }, "headless")
    expect(gate.blocked).toBe(true)
    expect(gate.authorReason).toBe("Needs the native shell")
  })

  it("never blocks on the desktop profile", () => {
    expect(evaluatePluginEnableGate(desktopOnly, "tauri").blocked).toBe(false)
  })

  it("allows a supported plugin and an absent manifest", () => {
    expect(evaluatePluginEnableGate(everywhere, "browser").blocked).toBe(false)
    expect(evaluatePluginEnableGate(undefined, "browser").blocked).toBe(false)
  })
})

describe("usePluginEnableGate", () => {
  it("translates a declared reason and an auth requirement derived by the runtime", () => {
    const reason = "confidential-exchange-unavailable"
    const { result, rerender } = renderHook(
      (manifest: Record<string, unknown>) => usePluginEnableGate({ manifest }),
      {
        initialProps: {
          id: "feishu-calendar",
          runtimeCompatibility: { browser: { availability: "blocked", reason } },
        } as Record<string, unknown>,
      }
    )
    expect(result.current.authorReason).toBe("Confidential exchange requires a trusted Host.")
    rerender({
      id: "auth-declared",
      runtimeCompatibility: { browser: { availability: "supported" } },
      authProviders: [{ id: "example", label: "Example", methods: ["oauth-confidential"] }],
    })
    expect(result.current.blocked).toBe(true)
    expect(result.current.authorReason).toBe("Confidential exchange requires a trusted Host.")
  })

  it("gives a localized reason when blocked on this host", () => {
    const { result } = renderHook(() => usePluginEnableGate({ manifest: desktopOnly }))
    expect(result.current.blocked).toBe(true)
    expect(result.current.runsOnHost).toBe(false)
    expect(result.current.reason).toContain("browser runtime")
    expect(result.current.authorReason).toBe("Needs the native shell")
  })

  it("updates the explanation when a mounted client pairs, changes Host, then unpairs", () => {
    const manifest = { ...desktopOnly, type: "frontend" }
    const { result } = renderHook(() => usePluginEnableGate({ manifest }))
    expect(result.current.explanation).toBe("Needs the native shell")
    try {
      act(() => {
        jest.mocked(isMirroredPluginClient).mockReturnValue(true)
        setActiveRuntimeTargetContext("locale-user", "desktop")
      })
      expect(result.current.profile).toBe("tauri")
      expect(result.current.blocked).toBe(false)
      expect(result.current.explanation).toBeNull()

      act(() => {
        setActiveRuntimeTargetContext("locale-user", "server")
        setRuntimeSnapshot({
          target: { id: "server", kind: "companion", platform: "web" } as never,
          vaultState: "unlocked",
          connectionState: "online",
          host: { compatible: true, operations: [], platform: "headless" },
        })
      })
      expect(result.current.profile).toBe("headless")
      expect(result.current.explanation).toContain("server Host")
      expect(result.current.explanation).toContain("Needs the native shell")
    } finally {
      act(() => {
        jest.mocked(isMirroredPluginClient).mockReturnValue(false)
        clearActiveRuntimeTargetContext()
      })
    }
    expect(result.current.profile).toBe("browser")
    expect(result.current.explanation).toBe("Needs the native shell")
  })

  it("judges a mirrored client against its server Host's profile", () => {
    ;(isMirroredPluginClient as jest.Mock).mockReturnValue(true)
    setRuntimeSnapshot({
      target: { id: "h", kind: "companion", platform: "web" } as never,
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: [], platform: "headless" },
    })
    const { result } = renderHook(() =>
      usePluginEnableGate({ manifest: { ...desktopOnly, type: "frontend" } })
    )
    expect(result.current.profile).toBe("headless")
    expect(result.current.blocked).toBe(true)
    expect(result.current.reason).toContain("server Host")
  })

  it("judges a mirrored client against the desktop profile and says so", () => {
    ;(isMirroredPluginClient as jest.Mock).mockReturnValue(true)
    ;(usePluginRuntimeProfile as jest.Mock).mockReturnValue("mobile")
    const { result } = renderHook(() => usePluginEnableGate({ manifest: desktopOnly }))
    expect(result.current.blocked).toBe(false)
    expect(result.current.reason).toBeNull()
    expect(result.current.runsOnHost).toBe(true)
    expect(result.current.profile).toBe("tauri")
  })
})

describe("useEffectivePluginRuntimeProfile", () => {
  it("is this host's profile on an authority host", () => {
    ;(usePluginRuntimeProfile as jest.Mock).mockReturnValue("mobile")
    const { result } = renderHook(() => useEffectivePluginRuntimeProfile())
    expect(result.current).toBe("mobile")
  })
})
