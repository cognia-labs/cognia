/** @jest-environment jsdom */
const routing = {
  active: false,
  endpoint: null as { remoteHost: { id: string }; accountId: string; deviceId: string } | null,
  listeners: new Set<() => void>(),
}
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: () => routing.active,
  getActiveRemoteTransport: () => routing.endpoint && transports.current,
  getActiveRemoteEndpoint: () => routing.endpoint,
  subscribeActiveRemoteTransport: (listener: () => void) => {
    routing.listeners.add(listener)
    return () => routing.listeners.delete(listener)
  },
}))
const profileState = { value: "desktop" as string }
const pairing = {
  config: { baseUrl: "https://host.test" } as {
    baseUrl: string
    deviceId?: string
    accountId?: string
    targetId?: string
  } | null,
}
jest.mock("@/lib/tauri/transport-companion", () => ({
  loadCompanionConfig: () => pairing.config,
}))
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectHostProfile: () => profileState.value,
}))
const transports = { current: {}, handlers: new Set<() => void>() }
jest.mock("@/lib/tauri/transport-instance", () => ({
  get transport() {
    return transports.current
  },
  onTransportChange: (listener: () => void) => {
    transports.handlers.add(listener)
    return () => transports.handlers.delete(listener)
  },
}))
const callMock = jest.fn()
jest.mock("@/lib/tauri", () => ({ transport: { call: (...a: unknown[]) => callMock(...a) } }))

import {
  __resetSchedulerHostTargetForTesting,
  __resetSchedulerTargetHostCacheForTesting,
  defaultSchedulerHostTarget,
  describeSchedulerTargetHost,
  getEffectiveSchedulerHostTarget,
  getPreferredSchedulerHostTarget,
  pairedSchedulerHostIdentity,
  schedulerManagementIdentity,
  schedulerPairingKey,
  isPairedSchedulerHostAvailable,
  setPreferredSchedulerHostTarget,
  showScheduleOf,
  subscribeSchedulerHostTarget,
  subscribeSchedulerManagement,
} from "./scheduler-host-target"

beforeEach(() => {
  __resetSchedulerHostTargetForTesting()
  __resetSchedulerTargetHostCacheForTesting()
  routing.active = false
  routing.endpoint = null
  profileState.value = "desktop"
  pairing.config = { baseUrl: "https://host.test" }
  callMock.mockReset()
})

describe("scheduler host target", () => {
  it("listens to both target and desktop routing changes until released", () => {
    const observe = jest.fn()
    const unsubscribe = subscribeSchedulerManagement(observe)
    setPreferredSchedulerHostTarget("local")
    routing.listeners.forEach((listener) => listener())
    expect(observe).toHaveBeenCalledTimes(2)
    unsubscribe()
    expect(routing.listeners.size).toBe(0)
    expect(transports.handlers.size).toBe(0)
    setPreferredSchedulerHostTarget("paired")
    expect(observe).toHaveBeenCalledTimes(2)
  })

  // D08: the page kept showing this device's own schedule for a task of the Host.
  it("shows the schedule a link is about, and leaves the choice alone when it does already", () => {
    routing.active = true
    setPreferredSchedulerHostTarget("local")
    const observe = jest.fn()
    const unsubscribe = subscribeSchedulerHostTarget(observe)
    showScheduleOf("paired")
    expect(getEffectiveSchedulerHostTarget()).toBe("paired")
    expect(observe).toHaveBeenCalledTimes(1)
    showScheduleOf("paired")
    expect(observe).toHaveBeenCalledTimes(1)
    showScheduleOf("local")
    expect(getEffectiveSchedulerHostTarget()).toBe("local")
    unsubscribe()
  })

  it("invalidates a managed read after a companion account round trip on one connection", () => {
    const before = schedulerManagementIdentity()
    const unsubscribe = subscribeSchedulerHostTarget(schedulerManagementIdentity)
    try {
      const original = pairing.config
      pairing.config = { ...original!, accountId: "other" }
      window.dispatchEvent(new Event("cognia:companion-config-changed"))
      pairing.config = original
      window.dispatchEvent(new Event("cognia:companion-config-changed"))
      expect(schedulerManagementIdentity()).not.toBe(before)
    } finally {
      unsubscribe()
    }
  })

  it("separates management sessions without changing the same device's action key", () => {
    profileState.value = "mobile-companion"
    setPreferredSchedulerHostTarget("paired")
    const read = schedulerManagementIdentity()
    const action = schedulerPairingKey()
    setPreferredSchedulerHostTarget("paired")
    expect(schedulerManagementIdentity()).toBe(read)
    setPreferredSchedulerHostTarget("local")
    setPreferredSchedulerHostTarget("paired")
    expect(schedulerManagementIdentity()).not.toBe(read)
    expect(schedulerPairingKey()).toBe(action)
  })

  it("groups retries by pairing while invalidating reads for each new connection", () => {
    pairing.config = {
      baseUrl: "https://a.test",
      targetId: "host",
      deviceId: "client",
      accountId: "user",
    }
    const host = pairedSchedulerHostIdentity()
    const key = schedulerPairingKey()
    transports.current = {}
    expect(pairedSchedulerHostIdentity()).not.toBe(host)
    expect(schedulerPairingKey()).toBe(key)
    pairing.config.accountId = "other"
    expect(schedulerPairingKey()).not.toBe(key)
    routing.endpoint = { remoteHost: { id: "host" }, deviceId: "client", accountId: "user" }
    const desktop = schedulerPairingKey()
    expect(desktop).not.toBe(key)
    transports.current = {}
    expect(schedulerPairingKey()).toBe(desktop)
    routing.endpoint.remoteHost.id = "other"
    expect(schedulerPairingKey()).not.toBe(desktop)
  })

  it("uses the local schedule on an unpaired phone and restores the paired preference after pairing", () => {
    profileState.value = "mobile-companion"
    pairing.config = null
    setPreferredSchedulerHostTarget("paired")
    expect(isPairedSchedulerHostAvailable()).toBe(false)
    expect(getEffectiveSchedulerHostTarget()).toBe("local")
    pairing.config = { baseUrl: "https://host.test" }
    expect(getEffectiveSchedulerHostTarget()).toBe("paired")
  })

  it("defaults to local on a plain desktop and paired on companions / while driving a remote host", () => {
    expect(isPairedSchedulerHostAvailable()).toBe(false)
    expect(defaultSchedulerHostTarget()).toBe("local")
    expect(getEffectiveSchedulerHostTarget()).toBe("local")
    routing.active = true
    expect(defaultSchedulerHostTarget()).toBe("paired")
    routing.active = false
    profileState.value = "cloud-companion"
    expect(getEffectiveSchedulerHostTarget()).toBe("paired")
    profileState.value = "mobile-companion"
    expect(getEffectiveSchedulerHostTarget()).toBe("paired")
    profileState.value = "web-standalone"
    expect(getEffectiveSchedulerHostTarget()).toBe("local")
  })

  it("remembers the preference in localStorage and notifies subscribers", () => {
    const listener = jest.fn()
    const unsubscribe = subscribeSchedulerHostTarget(listener)
    profileState.value = "cloud-companion"
    setPreferredSchedulerHostTarget("local")
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getPreferredSchedulerHostTarget()).toBe("local")
    expect(getEffectiveSchedulerHostTarget()).toBe("local")
    expect(localStorage.getItem("cognia.scheduler.hostTarget.v1")).toBe("local")
    setPreferredSchedulerHostTarget(null)
    expect(localStorage.getItem("cognia.scheduler.hostTarget.v1")).toBeNull()
    expect(getEffectiveSchedulerHostTarget()).toBe("paired")
    unsubscribe()
    setPreferredSchedulerHostTarget("paired")
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("degrades a remembered paired preference while no paired host is reachable", () => {
    setPreferredSchedulerHostTarget("paired")
    expect(getEffectiveSchedulerHostTarget()).toBe("local")
    routing.active = true
    expect(getEffectiveSchedulerHostTarget()).toBe("paired")
  })

  it("reads a stored preference on first access and ignores junk", () => {
    localStorage.setItem("cognia.scheduler.hostTarget.v1", "junk")
    __resetSchedulerHostTargetForTesting()
    localStorage.setItem("cognia.scheduler.hostTarget.v1", "junk")
    expect(getPreferredSchedulerHostTarget()).toBeNull()
    __resetSchedulerHostTargetForTesting()
    localStorage.setItem("cognia.scheduler.hostTarget.v1", "paired")
    expect(getPreferredSchedulerHostTarget()).toBe("paired")
  })
})

type RpcCall = <T>(name: string, args?: Record<string, unknown>) => Promise<T>
const rpc = (fn: jest.Mock) => fn as unknown as RpcCall

describe("describeSchedulerTargetHost", () => {
  it("returns the local descriptor for local and asks the paired host via host_capabilities", async () => {
    const local = await describeSchedulerTargetHost("local")
    expect(local.platform).toBe("web")
    const call = jest.fn(async () => ({ platform: "headless", capabilities: ["shell", "sidecar"] }))
    let now = 1_000
    const paired = await describeSchedulerTargetHost("paired", { call: rpc(call), now: () => now })
    expect(paired).toEqual({ platform: "headless", capabilities: ["shell", "sidecar"] })
    // Cached within the TTL, refreshed after it.
    await describeSchedulerTargetHost("paired", { call: rpc(call), now: () => now + 1_000 })
    expect(call).toHaveBeenCalledTimes(1)
    now += 120_000
    await describeSchedulerTargetHost("paired", { call: rpc(call), now: () => now })
    expect(call).toHaveBeenCalledTimes(2)
  })

  it("keeps outstanding and cached requests bound to their paired host", async () => {
    let release!: (value: unknown) => void
    const call = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve
          })
      )
      .mockResolvedValue({ platform: "tauri", capabilities: ["shell"] })
    const old = describeSchedulerTargetHost("paired", { call: rpc(call) })
    const duplicate = describeSchedulerTargetHost("paired", { call: rpc(call) })
    expect(call).toHaveBeenCalledTimes(1)
    pairing.config = { baseUrl: "https://replacement.test" }
    expect((await describeSchedulerTargetHost("paired", { call: rpc(call) })).capabilities).toEqual(
      ["shell"]
    )
    release({ platform: "headless", capabilities: ["sidecar"] })
    await Promise.all([old, duplicate])
    expect((await describeSchedulerTargetHost("paired", { call: rpc(call) })).capabilities).toEqual(
      ["shell"]
    )
    expect(call).toHaveBeenCalledTimes(2)
  })

  it("refuses incomplete and offline capability responses without guessing what the host runs", async () => {
    const weird = jest.fn(async () => ({ platform: "mobile", capabilities: "nope" }))
    await expect(describeSchedulerTargetHost("paired", { call: rpc(weird) })).rejects.toThrow()
    __resetSchedulerTargetHostCacheForTesting()
    const failing = jest.fn(async () => {
      throw new Error("offline")
    })
    await expect(describeSchedulerTargetHost("paired", { call: rpc(failing) })).rejects.toThrow(
      "offline"
    )
    // Default `call` goes through the process transport.
    __resetSchedulerTargetHostCacheForTesting()
    callMock.mockResolvedValue({ platform: "tauri", capabilities: ["shell"] })
    expect(await describeSchedulerTargetHost("paired")).toEqual({
      platform: "tauri",
      capabilities: ["shell"],
    })
    expect(callMock).toHaveBeenCalledWith("host_capabilities", undefined)
  })
})

it("publishes a companion swap once, clears capabilities on same-URL device/account changes and detaches", async () => {
  profileState.value = "mobile-companion"
  const observe = jest.fn()
  const off = subscribeSchedulerHostTarget(observe)
  const call = jest.fn().mockResolvedValue({ platform: "headless", capabilities: ["shell"] })
  await describeSchedulerTargetHost("paired", { call: rpc(call) })
  for (const change of [{ deviceId: "second" }, { targetId: "other" }, { accountId: "changed" }]) {
    pairing.config = { ...pairing.config!, ...change }
    window.dispatchEvent(new Event("cognia:companion-config-changed"))
    await describeSchedulerTargetHost("paired", { call: rpc(call) })
  }
  transports.current = {}
  transports.handlers.forEach((listener) => listener())
  window.dispatchEvent(new Event("cognia:companion-config-changed"))
  await describeSchedulerTargetHost("paired", { call: rpc(call) })
  expect(observe).toHaveBeenCalledTimes(4)
  expect(call).toHaveBeenCalledTimes(5)
  off()
  expect(transports.handlers.size).toBe(0)
  pairing.config = null
  window.dispatchEvent(new Event("cognia:companion-config-changed"))
  expect(observe).toHaveBeenCalledTimes(4)
})
