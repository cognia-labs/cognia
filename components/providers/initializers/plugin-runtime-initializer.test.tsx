import { StrictMode } from "react"
import { render, waitFor } from "@testing-library/react"

import { PluginRuntimeInitializer } from "./plugin-runtime-initializer"
import { detectPlatform } from "@/lib/platform/detect"
import { requestPluginNavigation } from "@/lib/plugin/api/navigation-request"
import { setActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"

jest.mock("@/lib/runtime/document-navigation", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/runtime/document-navigation"),
}))

// Preserve the real module's other exports (isTauri/isCapacitor/…) so any
// transitive importer keeps working; only `detectPlatform` is driven per-test.
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "web"),
}))

jest.mock("@cognia/logging", () => ({
  ...jest.requireActual("@cognia/logging"),
  loggers: {
    ...jest.requireActual("@cognia/logging").loggers,
    plugin: { debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
  },
}))

const mockResolveBootstrap = jest.fn()
jest.mock("@/lib/plugin/core/bootstrap", () => ({
  resolvePluginRuntimeBootstrap: (...args: unknown[]) => mockResolveBootstrap(...args),
}))

jest.mock("@/lib/plugin/auth/connection-manager", () => ({
  sweepTombstoned: jest.fn(async () => {}),
}))
import { sweepTombstoned } from "@/lib/plugin/auth/connection-manager"

const mockBeginStartupBoot = jest.fn()
const mockMarkPluginActivation = jest.fn()
const mockFinishStartupBoot = jest.fn()
jest.mock("@/lib/tauri/recovery", () => ({
  beginStartupBoot: (...args: unknown[]) => mockBeginStartupBoot(...args),
  markPluginActivation: (...args: unknown[]) => mockMarkPluginActivation(...args),
  finishStartupBoot: (...args: unknown[]) => mockFinishStartupBoot(...args),
}))

const mockSeedBundledPluginsOnHost = jest.fn()
jest.mock("@/lib/plugin/distribution/seed-bundled-plugins", () => ({
  seedBundledPluginsOnHost: (currentOwner: () => boolean) =>
    mockSeedBundledPluginsOnHost(currentOwner),
}))

const mockInitializeManager = jest.fn()
const mockRecordClaimedStartupDecision = jest.fn()
jest.mock("@/hooks/recovery/use-startup-policy", () => ({
  recordClaimedStartupDecision: (...args: unknown[]) => mockRecordClaimedStartupDecision(...args),
}))
jest.mock("@/lib/plugin/core/manager", () => ({
  initializePluginManager: (...args: unknown[]) => mockInitializeManager(...args),
}))

const mockInstallPackWarningRefreshWiring = jest.fn()
jest.mock("@/lib/plugin/character-pack/warning-refresh-wiring", () => ({
  installPackWarningRefreshWiring: () => mockInstallPackWarningRefreshWiring(),
}))

// Keep the initializer test at the existing lifecycle seam rather than loading
// the unrelated chat/execution runtime through the headless hook aggregator.
jest.mock("@/lib/plugin/messaging/start-plugin-hook-sources", () => ({
  startPluginHookSources: () => {
    const external = mockInstallExternalAgentConfigHookSource()
    const glance = mockInstallGlanceVisibilityHookSource()
    return () => {
      external()
      glance()
    }
  },
}))

const mockExternalAgentHookTeardown = jest.fn()
const mockInstallExternalAgentConfigHookSource = jest.fn(() => mockExternalAgentHookTeardown)
jest.mock("@/lib/plugin/messaging/external-agent-config-hook-source", () => ({
  installExternalAgentConfigHookSource: () => mockInstallExternalAgentConfigHookSource(),
}))

const mockGlanceHookTeardown = jest.fn()
const mockInstallGlanceVisibilityHookSource = jest.fn(() => mockGlanceHookTeardown)
jest.mock("@/lib/plugin/messaging/glance-visibility-hook-source", () => ({
  installGlanceVisibilityHookSource: () => mockInstallGlanceVisibilityHookSource(),
}))

const mockMarkBootCapabilityReady = jest.fn()
const mockMarkBootCapabilityFailed = jest.fn()
let mockPluginRuntimeRequested = true
jest.mock("@/lib/boot/capabilities", () => ({
  markBootCapabilityReady: (...args: unknown[]) => mockMarkBootCapabilityReady(...args),
  markBootCapabilityFailed: (...args: unknown[]) => mockMarkBootCapabilityFailed(...args),
  getBootCapabilitySnapshot: () => 1,
  subscribeBootCapabilities: () => () => {},
  isBootCapabilityRequested: () => mockPluginRuntimeRequested,
}))

jest.mock("@/lib/plugin/messaging/message-bus", () => ({
  SystemEvents: { APP_READY: "system:app:ready", APP_CLOSING: "system:app:closing" },
  emitSystemBusEvent: jest.fn(),
}))
import { emitSystemBusEvent } from "@/lib/plugin/messaging/message-bus"
const mockEmitBus = emitSystemBusEvent as jest.Mock

const mockDisposeMicrovmAdapters = jest.fn(async () => undefined)
jest.mock("@/lib/sandbox/microvm-bridge", () => ({
  disposeMicrovmAdapters: () => mockDisposeMicrovmAdapters(),
}))

const mockGetCurrentWindow = jest.fn()
jest.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mockGetCurrentWindow(),
}))

const mockInvoke = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  ...jest.requireActual("@tauri-apps/api/core"),
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

const mockRouterPush = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockRouterPush }),
}))

const mockDetectPlatform = detectPlatform as jest.MockedFunction<typeof detectPlatform>
let mockUnlockedAccountId: string | null = "acct_test"
let mockAccountRevision = 1

jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      unlockedAccountId: mockUnlockedAccountId,
      accountRevision: mockAccountRevision,
    }),
}))

describe("PluginRuntimeInitializer", () => {
  const warningRefreshTeardown = jest.fn()
  const originalE2E = process.env.NEXT_PUBLIC_E2E

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(sweepTombstoned).mockResolvedValue(undefined)
    mockInitializeManager.mockResolvedValue(undefined)
    mockSeedBundledPluginsOnHost.mockResolvedValue({ seeded: [], upToDate: [], failed: {} })
    mockInstallPackWarningRefreshWiring.mockReturnValue(warningRefreshTeardown)
    mockPluginRuntimeRequested = true
    mockUnlockedAccountId = "acct_test"
    setActiveRuntimeTargetContext("acct_test", "local-host")
    mockAccountRevision = 1
    process.env.NEXT_PUBLIC_E2E = originalE2E
    delete (window as typeof window & { __cogniaPluginRuntimeReady?: boolean })
      .__cogniaPluginRuntimeReady
    window.history.replaceState({}, "", "/")
  })

  it("performs a plugin's ctx.ui.navigate request with the app router", () => {
    const { unmount } = render(<PluginRuntimeInitializer />)
    expect(requestPluginNavigation("acme", "/settings?section=mcp")).toBe(true)
    expect(mockRouterPush).toHaveBeenCalledWith("/settings?section=mcp")
    unmount()
    requestPluginNavigation("acme", "/plugins")
    expect(mockRouterPush).toHaveBeenCalledTimes(1)
  })

  it("keeps the pre-account E2E runtime off unrelated browser routes", () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    render(<PluginRuntimeInitializer onlyForPluginSurfaceE2E />)

    expect(mockInitializeManager).not.toHaveBeenCalled()
    expect(mockInstallPackWarningRefreshWiring).not.toHaveBeenCalled()
  })

  it("boots the plugin-surface E2E runtime without an account or boot request", async () => {
    process.env.NEXT_PUBLIC_E2E = "1"
    mockPluginRuntimeRequested = false
    mockUnlockedAccountId = null
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })
    window.history.replaceState({}, "", "/e2e/plugin-ui-surfaces")

    render(<PluginRuntimeInitializer onlyForPluginSurfaceE2E />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(mockInstallPackWarningRefreshWiring).toHaveBeenCalledTimes(1)
    expect(mockMarkBootCapabilityReady).toHaveBeenCalledWith("plugin-runtime")
  })

  it("does not enable the pre-account bypass outside an E2E build", () => {
    process.env.NEXT_PUBLIC_E2E = "0"
    mockUnlockedAccountId = null
    window.history.replaceState({}, "", "/e2e/plugin-ui-surfaces")

    render(<PluginRuntimeInitializer onlyForPluginSurfaceE2E />)

    expect(mockInitializeManager).not.toHaveBeenCalled()
    expect(mockInstallPackWarningRefreshWiring).not.toHaveBeenCalled()
  })

  it("boots the manager with the browser profile when not in Tauri", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })

    render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(mockResolveBootstrap).toHaveBeenCalledWith({
      isTauri: false,
      isMobile: false,
      windowLabel: null,
      pluginDirectory: undefined,
    })
    expect(mockInitializeManager).toHaveBeenCalledWith({
      runtimeProfile: "browser",
      pluginDirectory: "",
      enablePython: false,
    })
    expect(mockMarkBootCapabilityReady).toHaveBeenCalledWith("plugin-runtime")
    // The Tauri path/window APIs must not be touched in web mode.
    expect(mockGetCurrentWindow).not.toHaveBeenCalled()
    expect(mockInvoke).not.toHaveBeenCalledWith("plugin_get_directory")
  })

  it("does not boot while the LocalProfile is locked", () => {
    mockUnlockedAccountId = null
    render(<PluginRuntimeInitializer />)
    expect(mockInitializeManager).not.toHaveBeenCalled()
  })

  it("installs character-pack warning refresh wiring in the browser", () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })

    const { unmount } = render(<PluginRuntimeInitializer />)

    expect(mockInstallPackWarningRefreshWiring).toHaveBeenCalledTimes(1)
    unmount()
    expect(warningRefreshTeardown).toHaveBeenCalledTimes(1)
  })

  it("fires the external-agent config hook from one store feed for the runtime's lifetime", () => {
    const { unmount } = render(<PluginRuntimeInitializer />)

    expect(mockInstallExternalAgentConfigHookSource).toHaveBeenCalledTimes(1)
    expect(mockExternalAgentHookTeardown).not.toHaveBeenCalled()
    unmount()
    expect(mockExternalAgentHookTeardown).toHaveBeenCalledTimes(1)
  })

  it("does not install the external-agent config hook feed when the runtime is not requested", () => {
    mockPluginRuntimeRequested = false
    render(<PluginRuntimeInitializer />)

    expect(mockInstallExternalAgentConfigHookSource).not.toHaveBeenCalled()
  })

  it("installs the glance visibility hook feed with the runtime and removes it on unmount", () => {
    const { unmount } = render(<PluginRuntimeInitializer />)

    expect(mockInstallGlanceVisibilityHookSource).toHaveBeenCalledTimes(1)
    expect(mockGlanceHookTeardown).not.toHaveBeenCalled()
    unmount()
    expect(mockGlanceHookTeardown).toHaveBeenCalledTimes(1)
  })

  it("does not install the glance visibility hook feed when the runtime is not requested", () => {
    mockPluginRuntimeRequested = false
    render(<PluginRuntimeInitializer />)

    expect(mockInstallGlanceVisibilityHookSource).not.toHaveBeenCalled()
  })

  it("releases and reinstalls both shared hook feeds on a capability change", () => {
    const { rerender, unmount } = render(<PluginRuntimeInitializer />)
    mockPluginRuntimeRequested = false
    rerender(<PluginRuntimeInitializer />)
    expect(mockExternalAgentHookTeardown).toHaveBeenCalledTimes(1)
    expect(mockGlanceHookTeardown).toHaveBeenCalledTimes(1)

    mockPluginRuntimeRequested = true
    rerender(<PluginRuntimeInitializer />)
    expect(mockInstallExternalAgentConfigHookSource).toHaveBeenCalledTimes(2)
    expect(mockInstallGlanceVisibilityHookSource).toHaveBeenCalledTimes(2)
    unmount()
    expect(mockExternalAgentHookTeardown).toHaveBeenCalledTimes(2)
    expect(mockGlanceHookTeardown).toHaveBeenCalledTimes(2)
  })

  it("reinstalls character-pack warning refresh wiring after a StrictMode replay", () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })

    render(
      <StrictMode>
        <PluginRuntimeInitializer />
      </StrictMode>
    )

    expect(mockInstallPackWarningRefreshWiring).toHaveBeenCalledTimes(2)
    expect(warningRefreshTeardown).toHaveBeenCalledTimes(1)
  })

  it.each(["cancelled", "registry", "cleanup"])(
    "boots the original target after a %s pairing releases its manager",
    async (failure) => {
      const routing = await import("@/lib/runtime/runtime-target-context")
      const { registerRuntimeTargetCleanup } =
        await import("@/lib/runtime/runtime-target-lifecycle")
      const { registerCompanionRuntimeTarget } =
        await import("@/lib/runtime/account-runtime-target")
      const { act } = await import("@testing-library/react")
      mockDetectPlatform.mockReturnValue("mobile")
      mockResolveBootstrap.mockReturnValue({
        shouldInitialize: true,
        config: { runtimeProfile: "mobile", pluginDirectory: "", enablePython: false },
      })
      routing.setActiveRuntimeTargetContext("acct_test", "host-old")
      let current = true
      const released = jest.fn(() => {
        if (failure === "cancelled") current = false
        if (failure === "cleanup") throw new Error("cleanup failed")
      })
      const unregister = registerRuntimeTargetCleanup(released)
      const activateDatabase = jest.fn()
      const page = render(<PluginRuntimeInitializer />)
      try {
        await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
        await act(async () => {
          const registering = registerCompanionRuntimeTarget(
            {
              targetId: "host-new",
              baseUrl: "https://test.example",
              deviceId: "device",
              serverVersion: "2",
            },
            {
              getContext: routing.getActiveRuntimeTargetContext,
              registry: {
                upsertAndActivateCompanionTarget: async () => {
                  throw new Error("registry failed")
                },
              },
              activateDatabase,
              setContext: routing.setActiveRuntimeTargetContext,
            },
            () => current
          )
          if (failure === "cancelled") await expect(registering).resolves.toBeNull()
          else await expect(registering).rejects.toThrow(`${failure} failed`)
        })
        expect(released).toHaveBeenCalledTimes(1)
        expect(activateDatabase).not.toHaveBeenCalled()
        expect(routing.getActiveRuntimeTargetContext()?.targetId).toBe("host-old")
        expect(mockInitializeManager).toHaveBeenCalledTimes(2)
        expect(mockMarkBootCapabilityReady).toHaveBeenCalledTimes(2)
      } finally {
        unregister()
        page.unmount()
        routing.clearActiveRuntimeTargetContext()
      }
    }
  )

  it("holds the manager through a provisional route and boots only the rolled-back owner", async () => {
    const routing = await import("@/lib/runtime/runtime-target-context")
    const { runRuntimeTargetTransition } = await import("@/lib/runtime/runtime-target-lifecycle")
    const { act } = await import("@testing-library/react")
    mockDetectPlatform.mockReturnValue("mobile")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "mobile", pluginDirectory: "", enablePython: false },
    })
    routing.setActiveRuntimeTargetContext("acct_test", "host-old")
    const owners: (string | undefined)[] = []
    mockInitializeManager.mockImplementation(async () => {
      owners.push(routing.getActiveRuntimeTargetContext()?.targetId)
    })
    const page = render(<PluginRuntimeInitializer />)
    const gate = Promise.withResolvers<void>()
    try {
      await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
      let switching!: Promise<void>
      await act(async () => {
        switching = runRuntimeTargetTransition(async () => {
          routing.setActiveRuntimeTargetContext("acct_test", "host-provisional")
          await gate.promise
          routing.setActiveRuntimeTargetContext("acct_test", "host-old")
        })
      })
      const provisional = [...owners]
      await act(async () => {
        gate.resolve()
        await switching
      })
      expect(provisional).toEqual(["host-old"])
      expect(owners).toEqual(["host-old", "host-old"])
      expect(mockMarkBootCapabilityReady).toHaveBeenCalledTimes(2)
      await act(async () => {
        await runRuntimeTargetTransition(async () => routing.clearActiveRuntimeTargetContext())
      })
      expect(owners).toEqual(["host-old", "host-old"])
    } finally {
      gate.resolve()
      page.unmount()
      routing.clearActiveRuntimeTargetContext()
    }
  })

  it("boots the new target at the same account revision and ignores the obsolete boot result", async () => {
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    const { act } = await import("@testing-library/react")
    mockDetectPlatform.mockReturnValue("mobile")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "mobile", pluginDirectory: "", enablePython: false },
    })
    let release!: () => void
    mockInitializeManager.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve
      })
    )
    setActiveRuntimeTargetContext("acct_test", "mobile-companion")
    const page = render(<PluginRuntimeInitializer />)
    try {
      await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
      act(() => setActiveRuntimeTargetContext("acct_test", "host-next"))
      await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(mockMarkBootCapabilityReady).toHaveBeenCalledTimes(1))
      await act(async () => release())
      expect(mockMarkBootCapabilityReady).toHaveBeenCalledTimes(1)
      expect(mockMarkBootCapabilityFailed).not.toHaveBeenCalled()
    } finally {
      page.unmount()
      clearActiveRuntimeTargetContext()
    }
  })

  it("does not publish readiness when a pending boot loses its document", async () => {
    const { act } = await import("@testing-library/react")
    const navigation = await import("@/lib/runtime/document-navigation")
    const owner = new AbortController()
    const current = jest.spyOn(navigation, "getDocumentNavigation").mockReturnValue({
      signal: owner.signal,
      wait: () => undefined,
    })
    mockDetectPlatform.mockReturnValue("mobile")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "mobile", pluginDirectory: "", enablePython: false },
    })
    const started = Promise.withResolvers<void>()
    mockInitializeManager.mockReturnValueOnce(started.promise)
    const page = render(<PluginRuntimeInitializer />)
    try {
      await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
      owner.abort()
      await act(async () => started.resolve())
      expect(window.__cogniaPluginRuntimeReady).toBe(false)
      expect(mockMarkBootCapabilityReady).not.toHaveBeenCalled()
      expect(mockMarkBootCapabilityFailed).not.toHaveBeenCalled()
      expect(mockEmitBus).not.toHaveBeenCalledWith("system:app:ready", {})
    } finally {
      page.unmount()
      current.mockRestore()
    }
  })

  it("boots the manager with the mobile profile in the Capacitor shell", async () => {
    mockDetectPlatform.mockReturnValue("mobile")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "mobile", pluginDirectory: "", enablePython: false },
    })

    render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(mockResolveBootstrap).toHaveBeenCalledWith({
      isTauri: false,
      isMobile: true,
      windowLabel: null,
      pluginDirectory: undefined,
    })
    expect(mockInitializeManager).toHaveBeenCalledWith({
      runtimeProfile: "mobile",
      pluginDirectory: "",
      enablePython: false,
    })
    // Mobile has no Tauri bridge — the window/path APIs stay untouched.
    expect(mockGetCurrentWindow).not.toHaveBeenCalled()
    expect(mockInvoke).not.toHaveBeenCalledWith("plugin_get_directory")
  })

  it.each(["before", "during"])(
    "cancels a desktop boot whose target changes %s bundled seeding",
    async (phase) => {
      const { act } = await import("@testing-library/react")
      const { clearActiveRuntimeTargetContext } =
        await import("@/lib/runtime/runtime-target-context")
      mockDetectPlatform.mockReturnValue("tauri")
      mockGetCurrentWindow.mockReturnValue({ label: "main" })
      mockInvoke.mockResolvedValue("/data/cognia/plugins")
      const pending = Promise.withResolvers<void>()
      mockResolveBootstrap.mockImplementationOnce(() => {
        if (phase === "before")
          queueMicrotask(() => setActiveRuntimeTargetContext("acct_other", "local-host"))
        return {
          shouldInitialize: true,
          config: { runtimeProfile: "tauri", pluginDirectory: "/data/cognia/plugins" },
        }
      })
      if (phase === "during")
        mockSeedBundledPluginsOnHost.mockImplementationOnce(async () => {
          await pending.promise
          return { seeded: [], upToDate: [], failed: {} }
        })
      const page = render(<PluginRuntimeInitializer />)
      try {
        await waitFor(() => expect(mockResolveBootstrap).toHaveBeenCalledTimes(1))
        if (phase === "during") {
          await waitFor(() => expect(mockSeedBundledPluginsOnHost).toHaveBeenCalledTimes(1))
          act(() => setActiveRuntimeTargetContext("acct_other", "local-host"))
        }
        await act(async () => {
          pending.resolve()
        })
        expect(mockSeedBundledPluginsOnHost).toHaveBeenCalledTimes(phase === "before" ? 0 : 1)
        expect(mockBeginStartupBoot).not.toHaveBeenCalled()
        expect(mockInitializeManager).not.toHaveBeenCalled()
        expect(mockMarkBootCapabilityReady).not.toHaveBeenCalled()
        expect(mockMarkBootCapabilityFailed).not.toHaveBeenCalled()
      } finally {
        pending.resolve()
        page.unmount()
        clearActiveRuntimeTargetContext()
      }
    }
  )

  it("waits for the old install receipt before handing the directory to the next owner", async () => {
    const { act } = await import("@testing-library/react")
    const { runRuntimeTargetTransition, stopRuntimeTargetSubscriptions } =
      await import("@/lib/runtime/runtime-target-lifecycle")
    const { clearActiveRuntimeTargetContext } = await import("@/lib/runtime/runtime-target-context")
    mockDetectPlatform.mockReturnValue("tauri")
    mockGetCurrentWindow.mockReturnValue({ label: "main" })
    mockInvoke.mockResolvedValue("/data/cognia/plugins")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "tauri", pluginDirectory: "/data/cognia/plugins" },
    })
    const receipt = Promise.withResolvers<void>()
    const order: string[] = []
    mockSeedBundledPluginsOnHost.mockImplementationOnce(async () => {
      await receipt.promise
      order.push("receipt")
      return { seeded: [], upToDate: [], failed: {} }
    })
    const page = render(<PluginRuntimeInitializer />)
    try {
      await waitFor(() => expect(mockSeedBundledPluginsOnHost).toHaveBeenCalledTimes(1))
      const active = mockSeedBundledPluginsOnHost.mock.calls[0][0] as () => boolean
      expect(active()).toBe(true)
      await act(async () => {
        const switching = runRuntimeTargetTransition(async () => {
          await stopRuntimeTargetSubscriptions()
          order.push("handover")
          setActiveRuntimeTargetContext("acct_other", "local-host")
        })
        await new Promise((resolve) => setTimeout(resolve, 0))
        receipt.resolve()
        await switching
      })
      expect(order).toEqual(["receipt", "handover"])
      expect(active()).toBe(false)
      expect(mockBeginStartupBoot).not.toHaveBeenCalled()
    } finally {
      receipt.resolve()
      page.unmount()
      clearActiveRuntimeTargetContext()
    }
  })

  it("resolves window label + plugin directory on Tauri before booting", async () => {
    mockDetectPlatform.mockReturnValue("tauri")
    mockGetCurrentWindow.mockReturnValue({ label: "main" })
    mockInvoke.mockResolvedValue("C:\\Users\\u\\AppData\\Roaming\\cognia\\plugins")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: {
        runtimeProfile: "tauri",
        pluginDirectory: "C:\\Users\\u\\AppData\\Roaming\\cognia\\plugins",
        enablePython: true,
      },
    })

    render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(mockInvoke).toHaveBeenCalledWith("plugin_get_directory")
    expect(mockResolveBootstrap).toHaveBeenCalledWith({
      isTauri: true,
      isMobile: false,
      windowLabel: "main",
      pluginDirectory: "C:\\Users\\u\\AppData\\Roaming\\cognia\\plugins",
    })
  })

  it("claims the startup decision on Tauri and hands it to the manager (ADR-0260)", async () => {
    const decision = {
      bootId: "boot-1",
      revision: 2,
      mode: "safe",
      skipUserPlugins: true,
      plugins: [],
      replaysHeld: true,
    }
    mockBeginStartupBoot.mockResolvedValue(decision)
    mockDetectPlatform.mockReturnValue("tauri")
    mockGetCurrentWindow.mockReturnValue({ label: "main" })
    mockInvoke.mockResolvedValue("/data/cognia/plugins")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "tauri", pluginDirectory: "/data/cognia/plugins" },
    })

    render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(mockBeginStartupBoot).toHaveBeenCalledTimes(1)
    const config = mockInitializeManager.mock.calls[0][0] as {
      startupAdmission: {
        decision: unknown
        mark: (m: unknown) => unknown
        finish: (b: string) => unknown
      }
    }
    expect(config.startupAdmission.decision).toBe(decision)
    config.startupAdmission.mark({ bootId: "boot-1" })
    config.startupAdmission.finish("boot-1")
    expect(mockMarkPluginActivation).toHaveBeenCalledWith({ bootId: "boot-1" })
    expect(mockFinishStartupBoot).toHaveBeenCalledWith("boot-1")
    // The safe-boot banner reads what this start held from the same claim.
    expect(mockRecordClaimedStartupDecision).toHaveBeenCalledWith(decision)
  })

  it("claims no startup decision off the desktop", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })
    render(<PluginRuntimeInitializer />)
    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(mockBeginStartupBoot).not.toHaveBeenCalled()
    expect(mockInitializeManager.mock.calls[0][0].startupAdmission).toBeUndefined()
  })

  it("boots the manager even when seeding the bundled plugins throws", async () => {
    // The seeder resolves a bundle resource and calls into the host. Neither
    // is available in this suite, which is the point: a bundled plugin that
    // cannot be put on disk costs the user that plugin, and must never cost
    // them the plugin runtime. Removing the guard around it makes every Tauri
    // case in this file hang instead of failing here alone.
    mockSeedBundledPluginsOnHost.mockRejectedValueOnce(new Error("bundle resource unavailable"))
    mockDetectPlatform.mockReturnValue("tauri")
    mockGetCurrentWindow.mockReturnValue({ label: "main" })
    mockInvoke.mockResolvedValue("/data/cognia/plugins")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "tauri", pluginDirectory: "/data/cognia/plugins" },
    })

    render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(mockSeedBundledPluginsOnHost).toHaveBeenCalledTimes(1)
    expect(mockMarkBootCapabilityFailed).not.toHaveBeenCalled()
  })

  it("skips manager boot when the bootstrap resolution refuses", async () => {
    mockDetectPlatform.mockReturnValue("tauri")
    mockGetCurrentWindow.mockReturnValue({ label: "plugin-devtools" })
    mockInvoke.mockResolvedValue("/data/cognia/plugins")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: false,
      reason: "non-main-window",
    })

    render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockResolveBootstrap).toHaveBeenCalledTimes(1))
    expect(mockInitializeManager).not.toHaveBeenCalled()
    expect(mockMarkBootCapabilityReady).toHaveBeenCalledWith("plugin-runtime")
  })

  it("reports boot errors and retries after a fresh capability request", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })
    mockInitializeManager.mockRejectedValue(new Error("boom"))

    const { rerender } = render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    // No throw — the warn logger absorbed it (asserted via the mock).
    const { loggers } = jest.requireMock("@cognia/logging") as {
      loggers: { plugin: { warn: jest.Mock } }
    }
    await waitFor(() => expect(loggers.plugin.warn).toHaveBeenCalled())
    expect(mockMarkBootCapabilityFailed).toHaveBeenCalledWith("plugin-runtime", expect.any(Error))

    mockPluginRuntimeRequested = false
    rerender(<PluginRuntimeInitializer />)
    jest.mocked(sweepTombstoned).mockResolvedValue(undefined)
    mockInitializeManager.mockResolvedValue(undefined)
    mockPluginRuntimeRequested = true
    rerender(<PluginRuntimeInitializer />)
    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(2))
  })

  it("emits APP_READY on the plugin bus after the manager boots", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })

    render(<PluginRuntimeInitializer />)

    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mockEmitBus).toHaveBeenCalledWith("system:app:ready", {}))
  })

  it("publishes E2E readiness only after the manager boot settles", async () => {
    let release!: () => void
    mockInitializeManager.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })

    render(<PluginRuntimeInitializer />)
    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    expect(
      (window as typeof window & { __cogniaPluginRuntimeReady?: boolean })
        .__cogniaPluginRuntimeReady
    ).toBe(false)

    release()
    await waitFor(() =>
      expect(
        (window as typeof window & { __cogniaPluginRuntimeReady?: boolean })
          .__cogniaPluginRuntimeReady
      ).toBe(true)
    )
  })

  it("emits APP_CLOSING on the plugin bus on beforeunload", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })

    render(<PluginRuntimeInitializer />)
    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    mockEmitBus.mockClear()
    window.dispatchEvent(new Event("beforeunload"))
    expect(mockEmitBus).toHaveBeenCalledWith("system:app:closing", {})
    expect(mockDisposeMicrovmAdapters).toHaveBeenCalledTimes(1)
  })

  it("does not re-initialize on re-render", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser", pluginDirectory: "", enablePython: false },
    })

    const { rerender } = render(<PluginRuntimeInitializer />)
    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
    rerender(<PluginRuntimeInitializer />)
    await waitFor(() => expect(mockInitializeManager).toHaveBeenCalledTimes(1))
  })
  it("sweeps once after providers register, and cleanup failure does not fail boot", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser" },
    })
    const order: string[] = []
    mockInitializeManager.mockImplementationOnce(async () => {
      order.push("providers")
    })
    jest.mocked(sweepTombstoned).mockImplementationOnce(async () => {
      order.push("sweep")
      throw new Error("keyring locked")
    })
    const { rerender } = render(<PluginRuntimeInitializer />)
    await waitFor(() => expect(window.__cogniaPluginRuntimeReady).toBe(true))
    await waitFor(() => expect(order).toEqual(["providers", "sweep"]))
    rerender(<PluginRuntimeInitializer />)
    expect(sweepTombstoned).toHaveBeenCalledTimes(1)
    expect(mockMarkBootCapabilityFailed).not.toHaveBeenCalled()
  })
  it("does not hold plugin readiness on a slow tombstone sweep", async () => {
    mockDetectPlatform.mockReturnValue("web")
    mockResolveBootstrap.mockReturnValue({
      shouldInitialize: true,
      config: { runtimeProfile: "browser" },
    })
    // A vendor revoke that never answers.
    jest.mocked(sweepTombstoned).mockImplementationOnce(() => new Promise<void>(() => {}))
    render(<PluginRuntimeInitializer />)
    await waitFor(() => expect(window.__cogniaPluginRuntimeReady).toBe(true))
    await waitFor(() => expect(sweepTombstoned).toHaveBeenCalledTimes(1))
  })
})
