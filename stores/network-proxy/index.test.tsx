/**
 * @jest-environment jsdom
 */

import { render } from "@testing-library/react"
import { DEFAULT_NETWORK_PROXY_SETTINGS } from "@/types/network/proxy"
import { applyProxyPasswordMutation } from "@/lib/network/proxy-credentials"

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(),
}))

jest.mock("@/lib/platform/window-role", () => ({
  isMainAppWindow: jest.fn(),
}))

jest.mock("@/lib/network/proxy-credentials", () => ({
  applyProxyPasswordMutation: jest.fn().mockResolvedValue(true),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const tauriCore = require("@tauri-apps/api/core") as { invoke: jest.Mock }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const tauri = require("@/lib/tauri") as { isTauri: jest.Mock }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const windowRole = require("@/lib/platform/window-role") as { isMainAppWindow: jest.Mock }

const { useSettingsStore } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("@/stores/settings/settings-store") as typeof import("@/stores/settings/settings-store")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const proxyStore = require("./index") as typeof import("./index")

const baseSettings = (np: Partial<typeof DEFAULT_NETWORK_PROXY_SETTINGS> = {}) => ({
  id: "singleton" as const,
  permissionMode: "default" as const,
  alwaysAllowTools: [],
  builtinTools: {
    fileExtras: true,
    git: true,
    process: false,
    environment: true,
    shellAdvanced: false,
  },
  networkProxy: { ...DEFAULT_NETWORK_PROXY_SETTINGS, ...np },
})

beforeEach(() => {
  jest.clearAllMocks()
  windowRole.isMainAppWindow.mockReturnValue(true)
  jest.spyOn(console, "warn").mockImplementation(() => {})
  jest.spyOn(console, "debug").mockImplementation(() => {})
  useSettingsStore.setState({ settings: null, loaded: false })
  proxyStore.resetApplyProxyDedupeForTesting()
})

afterEach(() => {
  // `clearMocks: true` (jest.config.ts:16) only clears call history. Without this teardown
  // the console.warn / console.debug spies installed in beforeEach leak into other suites
  // running in the same Jest worker — the pattern mirrors stores/settings/settings-store.test.ts:80-82.
  jest.restoreAllMocks()
})

describe("getNetworkProxy", () => {
  it("returns defaults when settings are unloaded", () => {
    expect(proxyStore.getNetworkProxy()).toEqual(DEFAULT_NETWORK_PROXY_SETTINGS)
  })

  it("returns the persisted networkProxy", () => {
    useSettingsStore.setState({
      settings: baseSettings({ mode: "manual", host: "10.0.0.1", port: 1080 }),
      loaded: true,
    })
    expect(proxyStore.getNetworkProxy().host).toBe("10.0.0.1")
    expect(proxyStore.getNetworkProxy().port).toBe(1080)
  })
})

describe("applyProxyToRust", () => {
  it.each(["off", "manual"] as const)(
    "applies %s without a frontend keyring lookup",
    async (mode) => {
      tauri.isTauri.mockReturnValue(true)
      tauriCore.invoke.mockResolvedValue(undefined)

      await proxyStore.applyProxyToRust({
        ...DEFAULT_NETWORK_PROXY_SETTINGS,
        mode,
        host: "127.0.0.1",
        port: 7890,
      })

      expect(applyProxyPasswordMutation).not.toHaveBeenCalled()
      expect(tauriCore.invoke).toHaveBeenCalledWith(
        "proxy_apply",
        expect.objectContaining({ input: expect.objectContaining({ mode }) })
      )
    }
  )

  it("preserves native credential failures and retries the authenticated policy", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockRejectedValueOnce(new Error("PROXY_CREDENTIAL_UNAVAILABLE"))
    tauriCore.invoke.mockResolvedValueOnce(undefined)
    const settings = {
      ...DEFAULT_NETWORK_PROXY_SETTINGS,
      mode: "manual" as const,
      host: "proxy.corp",
      port: 8080,
      username: "alice",
    }

    await expect(proxyStore.applyProxyToRust(settings)).rejects.toThrow(
      "PROXY_CREDENTIAL_UNAVAILABLE"
    )
    await expect(proxyStore.applyProxyToRust(settings)).resolves.toBeUndefined()

    expect(tauriCore.invoke).toHaveBeenCalledTimes(2)
    for (const [, args] of tauriCore.invoke.mock.calls) {
      expect(args.input).toMatchObject({ mode: "manual", username: "alice" })
    }
  })

  it("is a no-op outside Tauri", async () => {
    tauri.isTauri.mockReturnValue(false)
    await proxyStore.applyProxyToRust()
    expect(tauriCore.invoke).not.toHaveBeenCalled()
  })

  it("does not invoke proxy_apply from a least-privilege secondary window", async () => {
    tauri.isTauri.mockReturnValue(true)
    windowRole.isMainAppWindow.mockReturnValue(false)

    await proxyStore.applyProxyToRust()

    expect(tauriCore.invoke).not.toHaveBeenCalled()
  })

  it("invokes proxy_apply with a sanitized payload in Tauri", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({
        mode: "manual",
        host: "127.0.0.1",
        port: 7890,
        username: "alice",
      }),
      loaded: true,
    })
    await proxyStore.applyProxyToRust()
    expect(tauriCore.invoke).toHaveBeenCalledWith("proxy_apply", {
      input: expect.objectContaining({
        mode: "manual",
        protocol: "http",
        host: "127.0.0.1",
        port: 7890,
        username: "alice",
        proxy_websockets: true,
      }),
    })
    expect(JSON.stringify(tauriCore.invoke.mock.calls[0])).not.toContain("password")
  })

  it("signals live WebViews only after native policy is applied", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockResolvedValue(undefined)
    const listener = jest.fn()
    window.addEventListener("cognia:network-proxy-applied", listener)

    await proxyStore.applyProxyToRust(DEFAULT_NETWORK_PROXY_SETTINGS)

    expect(listener).toHaveBeenCalledTimes(1)
    window.removeEventListener("cognia:network-proxy-applied", listener)
  })

  it("dedupes consecutive identical pushes", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ mode: "manual", host: "127.0.0.1", port: 7890 }),
      loaded: true,
    })
    await proxyStore.applyProxyToRust()
    await proxyStore.applyProxyToRust()
    expect(tauriCore.invoke).toHaveBeenCalledTimes(1)
  })

  it("re-pushes when config changes", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockResolvedValue(undefined)
    useSettingsStore.setState({
      settings: baseSettings({ mode: "manual", host: "127.0.0.1", port: 7890 }),
      loaded: true,
    })
    await proxyStore.applyProxyToRust()
    useSettingsStore.setState({
      settings: baseSettings({ mode: "manual", host: "10.0.0.1", port: 7890 }),
      loaded: true,
    })
    await proxyStore.applyProxyToRust()
    expect(tauriCore.invoke).toHaveBeenCalledTimes(2)
  })

  it("pushes the earlier policy again after the one in between was refused", async () => {
    tauri.isTauri.mockReturnValue(true)
    const on = (port: number) => ({
      ...DEFAULT_NETWORK_PROXY_SETTINGS,
      mode: "manual" as const,
      host: "127.0.0.1",
      port,
    })
    const refused = jest.fn()
    window.addEventListener("cognia:network-proxy-refused", refused)
    tauriCore.invoke.mockResolvedValueOnce(undefined)
    await proxyStore.applyProxyToRust(on(8080))
    tauriCore.invoke.mockRejectedValueOnce(new Error("PROXY_INVALID_CONFIG"))
    await expect(proxyStore.applyProxyToRust(on(0))).rejects.toThrow("PROXY_INVALID_CONFIG")
    expect(refused).toHaveBeenCalledTimes(1)
    tauriCore.invoke.mockResolvedValueOnce(undefined)
    await proxyStore.applyProxyToRust(on(8080))

    expect(tauriCore.invoke.mock.calls.map(([, args]) => args.input.port)).toEqual([8080, 0, 8080])
    expect(refused).toHaveBeenCalledTimes(1)
    window.removeEventListener("cognia:network-proxy-refused", refused)
  })

  it("hands policies over in the order they were saved, however slow the first is", async () => {
    tauri.isTauri.mockReturnValue(true)
    let finishFirst: () => void = () => {}
    tauriCore.invoke
      .mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve)))
      .mockResolvedValue(undefined)
    const first = proxyStore.applyProxyToRust({ ...DEFAULT_NETWORK_PROXY_SETTINGS, port: 1 })
    const second = proxyStore.applyProxyToRust({ ...DEFAULT_NETWORK_PROXY_SETTINGS, port: 2 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(tauriCore.invoke).toHaveBeenCalledTimes(1)
    finishFirst()
    await Promise.all([first, second])
    expect(tauriCore.invoke.mock.calls.map(([, args]) => args.input.port)).toEqual([1, 2])
  })

  it("surfaces errors so callers can block unsafe outbound traffic", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockRejectedValue(new Error("boom"))
    await expect(proxyStore.applyProxyToRust()).rejects.toThrow("boom")
  })

  it("logs the empty-config branch when proxy is inactive but Tauri is on", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockResolvedValue(undefined)
    // No host/port — `isProxyActive` returns false but we still push to Rust.
    useSettingsStore.setState({
      settings: baseSettings({ mode: "off" }),
      loaded: true,
    })
    await proxyStore.applyProxyToRust()
    expect(tauriCore.invoke).toHaveBeenCalledWith(
      "proxy_apply",
      expect.objectContaining({ input: expect.objectContaining({ mode: "off" }) })
    )
  })

  it("explicit cfg argument overrides the live settings snapshot", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockResolvedValue(undefined)
    // Live settings are off; the explicit cfg should still be sent.
    useSettingsStore.setState({
      settings: baseSettings({ mode: "off" }),
      loaded: true,
    })
    await proxyStore.applyProxyToRust({
      ...DEFAULT_NETWORK_PROXY_SETTINGS,
      mode: "manual",
      host: "10.10.10.10",
      port: 8888,
    })
    expect(tauriCore.invoke).toHaveBeenCalledWith(
      "proxy_apply",
      expect.objectContaining({
        input: expect.objectContaining({ host: "10.10.10.10", port: 8888 }),
      })
    )
  })
})

describe("maybeAutoDetectProxy", () => {
  it("is a no-op outside Tauri", async () => {
    tauri.isTauri.mockReturnValue(false)
    await proxyStore.maybeAutoDetectProxy()
    expect(tauriCore.invoke).not.toHaveBeenCalled()
  })

  it("does not invoke proxy detection from a least-privilege secondary window", async () => {
    tauri.isTauri.mockReturnValue(true)
    windowRole.isMainAppWindow.mockReturnValue(false)
    useSettingsStore.setState({
      settings: baseSettings({ mode: "auto" }),
      loaded: true,
    })

    await proxyStore.maybeAutoDetectProxy()

    expect(tauriCore.invoke).not.toHaveBeenCalled()
  })

  it("is a no-op when mode is not auto", async () => {
    tauri.isTauri.mockReturnValue(true)
    useSettingsStore.setState({
      settings: baseSettings({ mode: "manual", host: "127.0.0.1", port: 7890 }),
      loaded: true,
    })
    await proxyStore.maybeAutoDetectProxy()
    expect(tauriCore.invoke).not.toHaveBeenCalled()
  })

  /** A store whose `save` really merges, and an IPC that answers per command. */
  function setUp(np: Partial<typeof DEFAULT_NETWORK_PROXY_SETTINGS>, candidates: object[]) {
    tauri.isTauri.mockReturnValue(true)
    const patches: unknown[] = []
    useSettingsStore.setState({
      settings: baseSettings(np),
      loaded: true,
      save: async (change) => {
        const current = useSettingsStore.getState().settings!
        const patch = typeof change === "function" ? change(current) : change
        patches.push(patch)
        const next = { ...current, ...patch }
        useSettingsStore.setState({ settings: next })
        if (patch.networkProxy) await proxyStore.applyProxyToRust(next.networkProxy).catch(() => {})
      },
    })
    tauriCore.invoke.mockImplementation(async (command: string) =>
      command === "proxy_detect" ? candidates : undefined
    )
    return patches
  }
  const local = (patch: object = {}) => ({
    kind: "http",
    protocol: "http",
    host: "127.0.0.1",
    port: 7890,
    label: "local",
    verified: true,
    ...patch,
  })

  it.each([
    ["another port", { port: 1111, protocol: "http" as const }, local()],
    // What a brand was found as says nothing about what it speaks.
    [
      "another protocol on the same address",
      { port: 7891, protocol: "http" as const },
      local({ kind: "clash", protocol: "socks5", port: 7891 }),
    ],
  ])("adopts an endpoint with %s", async (_, stored, candidate) => {
    setUp({ mode: "auto", host: "127.0.0.1", ...stored }, [candidate])
    await expect(proxyStore.maybeAutoDetectProxy()).resolves.toBe(true)
    expect(proxyStore.getNetworkProxy()).toMatchObject({
      mode: "auto",
      protocol: candidate.protocol,
      port: candidate.port,
      lastDetectedAt: expect.any(Number),
    })
  })

  it("stays with the stored endpoint while it answers, whatever else does", async () => {
    const patches = setUp({ mode: "auto", host: "localhost", port: 7890 }, [
      local({ port: 8080 }),
      local(),
    ])
    await expect(proxyStore.maybeAutoDetectProxy()).resolves.toBe(false)
    expect(patches).toEqual([])
  })

  it("adopts only proven endpoints, and keeps a stored one that asks for credentials", async () => {
    const locked = local({ verified: false, authRequired: true })
    const unproven = local({ port: 3128, verified: false })
    const patches = setUp({ mode: "auto", host: "1.2.3.4", port: 9 }, [locked, unproven])
    await expect(proxyStore.maybeAutoDetectProxy()).resolves.toBe(false)
    expect(patches).toEqual([])

    setUp({ mode: "auto", host: "127.0.0.1", port: 7890, username: "alice" }, [
      local({ port: 8080 }),
      locked,
    ])
    await expect(proxyStore.maybeAutoDetectProxy()).resolves.toBe(false)
    expect(proxyStore.getNetworkProxy().port).toBe(7890)
  })

  it("leaves what the user saved during a slow scan alone", async () => {
    setUp({ mode: "auto", host: "127.0.0.1", port: 1111 }, [])
    let answer: (candidates: object[]) => void = () => {}
    tauriCore.invoke.mockImplementation((command: string) =>
      command === "proxy_detect"
        ? new Promise((resolve) => (answer = resolve))
        : Promise.resolve(undefined)
    )
    const scan = proxyStore.maybeAutoDetectProxy()
    await proxyStore.saveNetworkProxy({ mode: "off", bypass: ["mine.test"] })
    answer([local()])
    await expect(scan).resolves.toBe(false)
    expect(proxyStore.getNetworkProxy()).toMatchObject({
      mode: "off",
      port: 1111,
      bypass: ["mine.test"],
    })

    // An edit that is not about the endpoint survives next to the new endpoint.
    await proxyStore.saveNetworkProxy({ mode: "auto" })
    const second = proxyStore.maybeAutoDetectProxy()
    await proxyStore.saveNetworkProxy({ bypass: ["later.test"] })
    answer([local()])
    await expect(second).resolves.toBe(true)
    expect(proxyStore.getNetworkProxy()).toMatchObject({ port: 7890, bypass: ["later.test"] })
  })

  it("swallows detection errors so the caller never throws", async () => {
    setUp({ mode: "auto" }, [])
    tauriCore.invoke.mockRejectedValue(new Error("boom"))
    await expect(proxyStore.maybeAutoDetectProxy()).resolves.toBe(false)
  })

  describe("enableAutoProxy", () => {
    it("stores the mode together with the endpoint it found", async () => {
      const patches = setUp({}, [local()])
      await expect(proxyStore.enableAutoProxy()).resolves.toBe("detected")
      expect(patches).toHaveLength(1)
      expect(proxyStore.getNetworkProxy()).toMatchObject({ mode: "auto", port: 7890 })
      expect(tauriCore.invoke).toHaveBeenCalledWith("proxy_apply", expect.anything())
    })

    it("changes nothing without an endpoint, and keeps a usable stored one", async () => {
      const patches = setUp({}, [])
      await expect(proxyStore.enableAutoProxy()).resolves.toBe("not-found")
      expect(patches).toEqual([])

      setUp({ mode: "manual", host: "10.0.0.1", port: 3128 }, [])
      await expect(proxyStore.enableAutoProxy()).resolves.toBe("kept")
      expect(proxyStore.getNetworkProxy()).toMatchObject({ mode: "auto", host: "10.0.0.1" })
    })

    it("gives way to a later choice, and rejects when the scan failed", async () => {
      setUp({}, [local()])
      await expect(proxyStore.enableAutoProxy(() => false)).resolves.toBe("superseded")
      expect(proxyStore.getNetworkProxy().mode).toBe("off")
      tauriCore.invoke.mockRejectedValue(new Error("ipc"))
      await expect(proxyStore.enableAutoProxy()).rejects.toThrow("ipc")
      expect(proxyStore.getNetworkProxy().mode).toBe("off")
    })
  })

  it("tells a policy in force from one that was only stored", async () => {
    setUp({}, [])
    await expect(proxyStore.saveNetworkProxy({ mode: "off" })).resolves.toBe(true)
    tauriCore.invoke.mockRejectedValue(new Error("PROXY_INVALID_CONFIG"))
    await expect(proxyStore.saveNetworkProxy({ mode: "manual" })).resolves.toBe(false)
    expect(proxyStore.getNetworkProxy().mode).toBe("manual")
  })
})

describe("updateProxyPassword", () => {
  const change = jest.mocked(applyProxyPasswordMutation)

  it("reports the keyring and the policy as two facts", async () => {
    tauri.isTauri.mockReturnValue(true)
    tauriCore.invoke.mockResolvedValue(undefined)
    change.mockResolvedValueOnce(true)
    await expect(proxyStore.updateProxyPassword({ kind: "replace", value: "x" })).resolves.toEqual({
      configured: true,
      applied: true,
    })
    // The settings did not change, but the credential did.
    expect(tauriCore.invoke).toHaveBeenCalledTimes(1)

    change.mockResolvedValueOnce(false)
    tauriCore.invoke.mockRejectedValue(new Error("PROXY_CREDENTIAL_UNAVAILABLE"))
    await expect(proxyStore.updateProxyPassword({ kind: "clear" })).resolves.toEqual({
      configured: false,
      applied: false,
    })
  })

  it("rejects when the keyring did, and where there is none to change", async () => {
    tauri.isTauri.mockReturnValue(true)
    change.mockRejectedValueOnce(new Error("locked"))
    await expect(proxyStore.updateProxyPassword({ kind: "clear" })).rejects.toThrow("locked")
    expect(tauriCore.invoke).not.toHaveBeenCalled()

    tauri.isTauri.mockReturnValue(false)
    await expect(proxyStore.updateProxyPassword({ kind: "clear" })).rejects.toThrow()
    await expect(proxyStore.hasProxyPassword()).resolves.toBe(false)
  })
})

describe("useNetworkProxy hook", () => {
  function HookProbe({ onValue }: { onValue: (v: unknown) => void }) {
    const value = proxyStore.useNetworkProxy()
    onValue(value)
    return null
  }

  it("returns DEFAULT_NETWORK_PROXY_SETTINGS when settings are not loaded", () => {
    const seen: unknown[] = []
    render(<HookProbe onValue={(v) => seen.push(v)} />)
    expect(seen[0]).toEqual(DEFAULT_NETWORK_PROXY_SETTINGS)
  })

  it("returns the persisted networkProxy when settings are loaded", () => {
    useSettingsStore.setState({
      settings: baseSettings({ mode: "manual", host: "1.2.3.4", port: 9999 }),
      loaded: true,
    })
    const seen: unknown[] = []
    render(<HookProbe onValue={(v) => seen.push(v)} />)
    expect(seen[0]).toMatchObject({ host: "1.2.3.4", port: 9999 })
  })
})
