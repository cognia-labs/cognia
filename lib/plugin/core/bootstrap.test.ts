// `describe` / `it` / `expect` are global in Jest (see `@types/jest`); we
// don't import from `@jest/globals` because that package isn't bundled.
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import { APP_VERSION } from "@/lib/app-version"
import {
  __resetBootCapabilitiesForTesting,
  getBootDiagnosticsSnapshot,
  markBootCapabilityFailed,
  markBootCapabilityReady,
} from "@/lib/boot/capabilities"
import {
  activatePluginRuntimeAccount,
  clearPluginRuntimeAccount,
} from "@/lib/plugin/security/account-runtime-gate"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { ensurePluginRuntimeReady, resolvePluginRuntimeBootstrap } from "./bootstrap"

describe("resolvePluginRuntimeBootstrap", () => {
  it("returns browser runtime bootstrap config outside Tauri main window requirements", () => {
    expect(
      resolvePluginRuntimeBootstrap({
        isTauri: false,
        windowLabel: null,
      })
    ).toEqual({
      shouldInitialize: true,
      config: {
        hostVersion: APP_VERSION,
        runtimeProfile: "browser",
        pluginDirectory: "",
        enablePython: false,
        lifecycleFeatures: {
          ledgerV2: true,
          runtimeServices: true,
          scopedRealms: true,
        },
      },
    })
  })

  it("returns the mobile runtime profile inside the Capacitor shell (non-Tauri + isMobile)", () => {
    expect(
      resolvePluginRuntimeBootstrap({
        isTauri: false,
        isMobile: true,
        windowLabel: null,
      })
    ).toEqual({
      shouldInitialize: true,
      config: {
        hostVersion: APP_VERSION,
        runtimeProfile: "mobile",
        pluginDirectory: "",
        enablePython: false,
        lifecycleFeatures: {
          ledgerV2: true,
          runtimeServices: true,
          scopedRealms: true,
        },
      },
    })
  })

  it("returns tauri runtime bootstrap config for the main window", () => {
    expect(
      resolvePluginRuntimeBootstrap({
        isTauri: true,
        windowLabel: "main",
        pluginDirectory: "/plugins",
      })
    ).toEqual({
      shouldInitialize: true,
      config: {
        hostVersion: APP_VERSION,
        runtimeProfile: "tauri",
        pluginDirectory: "/plugins",
        enablePython: true,
        lifecycleFeatures: {
          ledgerV2: true,
          runtimeServices: true,
          scopedRealms: true,
        },
      },
    })
  })

  it("skips initialization for non-main tauri windows", () => {
    expect(
      resolvePluginRuntimeBootstrap({
        isTauri: true,
        windowLabel: "assistant-bubble",
        pluginDirectory: "/plugins",
      })
    ).toEqual({
      shouldInitialize: false,
      reason: "non-main-window",
    })
  })
})

describe("ensurePluginRuntimeReady", () => {
  const account = "acct_test_plugin_runtime"
  const openRenderer = () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true })
    activatePluginRuntimeAccount(account)
    setActiveRuntimeTargetContext(account, "host-a", 0)
  }

  afterEach(() => {
    clearPluginRuntimeAccount()
    clearActiveRuntimeTargetContext()
    Reflect.deleteProperty(globalThis, "window")
    __resetBootCapabilitiesForTesting("eager")
  })

  it("asks for the main profile on early slash dispatch before an account is bound", async () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true })
    await jest.isolateModulesAsync(async () => {
      const boot = await import("@/lib/boot/capabilities")
      const runtime = await import("./bootstrap")
      boot.__resetBootCapabilitiesForTesting("main")
      const attempt = runtime.ensurePluginRuntimeReady({ requestBeforeUnlock: true })
      expect(boot.getBootDiagnosticsSnapshot().pending).toEqual(["plugin-runtime"])
      boot.markBootCapabilityReady("plugin-runtime")
      await expect(attempt).resolves.toBeUndefined()
    })
  })

  it("does not let an explicitly locked renderer proceed with a prior account manager", async () => {
    openRenderer()
    clearPluginRuntimeAccount()
    await expect(ensurePluginRuntimeReady()).rejects.toMatchObject({ name: "AbortError" })
    expect(getBootDiagnosticsSnapshot().pending).toEqual([])
  })

  it.each(["main", "eager"] as const)("joins the %s renderer initialization", async (profile) => {
    __resetBootCapabilitiesForTesting(profile)
    openRenderer()
    const first = ensurePluginRuntimeReady()
    const second = ensurePluginRuntimeReady()
    expect(getBootDiagnosticsSnapshot().pending).toEqual(["plugin-runtime"])
    markBootCapabilityReady("plugin-runtime")
    await Promise.all([first, second])
    expect(getBootDiagnosticsSnapshot().ready).toContain("plugin-runtime")
  })

  it("does not expect a renderer initializer on a headless host", async () => {
    activatePluginRuntimeAccount(account)
    await ensurePluginRuntimeReady()
    expect(getBootDiagnosticsSnapshot().pending).toEqual([])
  })

  it.each(["missing", "other"])(
    "declines an unlocked profile when the target is %s",
    async (mode) => {
      openRenderer()
      if (mode === "other") setActiveRuntimeTargetContext("acct_different", "host-a", 0)
      else clearActiveRuntimeTargetContext()
      markBootCapabilityReady("plugin-runtime")
      await expect(ensurePluginRuntimeReady()).rejects.toMatchObject({ name: "AbortError" })
    }
  )

  it("releases an outstanding startup wait when the Host is removed before initialization", async () => {
    openRenderer()
    const pending = ensurePluginRuntimeReady()
    const observation = pending.then(
      () => "ready",
      (error) => error.name
    )
    await runRuntimeTargetTransition(async () => clearActiveRuntimeTargetContext())
    const beforeStartup = await Promise.race([
      observation,
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 0)),
    ])
    markBootCapabilityReady("plugin-runtime")
    await observation
    expect(beforeStartup).toBe("AbortError")
  })

  it("stops a pending startup immediately on lock without waiting for Host release", async () => {
    openRenderer()
    const pending = ensurePluginRuntimeReady().then(
      () => "ready",
      (error) => error.name
    )
    clearPluginRuntimeAccount()
    const beforeStartup = await Promise.race([
      pending,
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 0)),
    ])
    markBootCapabilityReady("plugin-runtime")
    await pending
    expect(beforeStartup).toBe("AbortError")
  })

  it("declines boot while the previous Host is releasing", async () => {
    openRenderer()
    markBootCapabilityReady("plugin-runtime")
    await runRuntimeTargetTransition(async () => {
      await expect(ensurePluginRuntimeReady()).rejects.toMatchObject({ name: "AbortError" })
    })
  })

  it("invalidates boot across a rebind to the same Host", async () => {
    openRenderer()
    const attempt = ensurePluginRuntimeReady()
    await runRuntimeTargetTransition(async () => {})
    markBootCapabilityReady("plugin-runtime")
    await expect(attempt).rejects.toMatchObject({ name: "AbortError" })
  })

  it("propagates an initializer failure", async () => {
    openRenderer()
    const attempt = ensurePluginRuntimeReady()
    markBootCapabilityFailed("plugin-runtime", new Error("startup failed"))
    await expect(attempt).rejects.toThrow("startup failed")
  })

  it.each(["account", "target"])("invalidates an intervening %s round trip", async (kind) => {
    openRenderer()
    const attempt = ensurePluginRuntimeReady()
    if (kind === "account") {
      activatePluginRuntimeAccount("acct_second_profile")
      activatePluginRuntimeAccount(account)
    } else {
      setActiveRuntimeTargetContext(account, "host-b", 0)
      setActiveRuntimeTargetContext(account, "host-a", 0)
    }
    markBootCapabilityReady("plugin-runtime")
    await expect(attempt).rejects.toMatchObject({ name: "AbortError" })
  })
})
