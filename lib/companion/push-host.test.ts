import type { CompanionHostRecord } from "./credential-book/types"
import {
  PUSH_DEVICE_ID_KEY,
  PUSH_DEVICE_META_KEY,
  matchPushHost,
  openOnPushHost,
  openNotificationRecord,
  pushDeviceIdOf,
  pushDeviceMeta,
  recordedPushDeviceId,
  registerPushTapRouter,
  routePushTapToItsHost,
  type PushHostTapDeps,
} from "./push-host"

function host(hostId: string, deviceId: string, label = hostId): CompanionHostRecord {
  return { hostId, deviceId, label, accountNamespace: "acct" } as CompanionHostRecord
}

function bookOf(hosts: CompanionHostRecord[], activeHostId: string | null) {
  const state = { activeHostId }
  return {
    state,
    list: jest.fn(async (_account?: string) => hosts),
    getActive: jest.fn(
      async (_account: string) => hosts.find((h) => h.hostId === state.activeHostId) ?? null
    ),
  }
}

describe("pushDeviceIdOf", () => {
  it("reads a non-empty string under the stamped key only", () => {
    expect(PUSH_DEVICE_ID_KEY).toBe("deviceId")
    expect(pushDeviceIdOf({ deviceId: "dev-a" })).toBe("dev-a")
    expect(pushDeviceIdOf({ deviceId: "" })).toBeNull()
    expect(pushDeviceIdOf({ deviceId: 7 })).toBeNull()
    expect(pushDeviceIdOf({})).toBeNull()
    expect(pushDeviceIdOf(undefined)).toBeNull()
  })
})

describe("matchPushHost", () => {
  const a = host("host-a", "dev-a")
  const b = host("host-b", "dev-b")

  it("tells the selected Host from another pairing and from none", async () => {
    const book = bookOf([a, b], "host-a")
    expect(await matchPushHost("dev-a", "acct", book)).toEqual({ kind: "current" })
    expect(await matchPushHost("dev-b", "acct", book)).toEqual({ kind: "other", host: b })
    expect(await matchPushHost("dev-gone", "acct", book)).toEqual({ kind: "unpaired" })
    expect(book.list).toHaveBeenCalledWith("acct")
    expect(book.getActive).toHaveBeenCalledWith("acct")
  })

  it("refuses to guess between two other pairings that share an id", async () => {
    const twin = host("host-c", "dev-b")
    expect(await matchPushHost("dev-b", "acct", bookOf([a, b, twin], "host-a"))).toEqual({
      kind: "ambiguous",
    })
    // The selected Host wins over a stale duplicate.
    expect(await matchPushHost("dev-b", "acct", bookOf([a, b, twin], "host-b"))).toEqual({
      kind: "current",
    })
  })
})

describe("routePushTapToItsHost", () => {
  const a = host("host-a", "dev-a", "Studio Mac")
  const b = host("host-b", "dev-b", "Cloud box")

  function deps(overrides: Partial<PushHostTapDeps> & { book?: PushHostTapDeps["book"] } = {}) {
    const controller = new AbortController()
    const base: PushHostTapDeps = {
      localAccountId: () => "acct",
      subscribeAccount: () => () => undefined,
      book: bookOf([a, b], "host-a"),
      bootSettled: Promise.resolve(),
      switchHost: jest.fn(async () => undefined),
      signal: controller.signal,
    }
    return { controller, deps: { ...base, ...overrides } }
  }

  it("drops a late lookup after switching accounts", async () => {
    let account = "acct"
    const { deps: d } = deps({ localAccountId: () => account })
    const pending = routePushTapToItsHost("dev-b", d)
    account = "other"
    expect(await pending).toEqual({ kind: "dropped" })
    expect(d.switchHost).not.toHaveBeenCalled()
  })

  it("opens on the selected Host without switching", async () => {
    const { deps: d } = deps()
    expect(await routePushTapToItsHost("dev-a", d)).toEqual({ kind: "open" })
    expect(d.switchHost).not.toHaveBeenCalled()
  })

  it("switches to the Host that sent the push, after the boot settled", async () => {
    let settle!: () => void
    const bootSettled = new Promise<void>((resolve) => (settle = resolve))
    const { deps: d } = deps({ bootSettled })
    const routed = routePushTapToItsHost("dev-b", d)
    await Promise.resolve()
    await Promise.resolve()
    expect(d.switchHost).not.toHaveBeenCalled()
    settle()
    expect(await routed).toEqual({ kind: "switched", label: "Cloud box" })
    expect(d.switchHost).toHaveBeenCalledWith({ localAccountId: "acct", hostId: "host-b" })
  })

  it("opens without switching when the Host became selected while the boot settled", async () => {
    const book = bookOf([a, b], "host-a")
    let settle!: () => void
    const bootSettled = new Promise<void>((resolve) => (settle = resolve))
    const { deps: d } = deps({ book, bootSettled })
    const routed = routePushTapToItsHost("dev-b", d)
    await new Promise((resolve) => setTimeout(resolve, 0))
    book.state.activeHostId = "host-b"
    settle()
    expect(await routed).toEqual({ kind: "open" })
    expect(d.switchHost).not.toHaveBeenCalled()
  })

  it("refuses a Host that is no longer paired, or an ambiguous id", async () => {
    const { deps: d } = deps()
    expect(await routePushTapToItsHost("dev-removed", d)).toEqual({ kind: "unpaired" })
    const twin = host("host-c", "dev-b")
    const { deps: d2 } = deps({ book: bookOf([a, b, twin], "host-a") })
    expect(await routePushTapToItsHost("dev-b", d2)).toEqual({ kind: "ambiguous" })
    expect(d.switchHost).not.toHaveBeenCalled()
    expect(d2.switchHost).not.toHaveBeenCalled()
  })

  it("reports a failed switch or an unreadable book without opening", async () => {
    const error = new Error("Host unreachable")
    const { deps: d } = deps({ switchHost: jest.fn(async () => Promise.reject(error)) })
    expect(await routePushTapToItsHost("dev-b", d)).toEqual({
      kind: "failed",
      label: "Cloud box",
      error,
    })
    const broken = {
      list: jest.fn(async () => Promise.reject(new Error("secure storage locked"))),
      getActive: jest.fn(async () => null),
    }
    const { deps: d2 } = deps({ book: broken })
    expect(await routePushTapToItsHost("dev-b", d2)).toMatchObject({ kind: "failed" })
  })

  it("waits for the account to unlock, then routes", async () => {
    let unlocked: string | null = null
    let listener: (() => void) | null = null
    const unsubscribe = jest.fn()
    const { deps: d } = deps({
      localAccountId: () => unlocked,
      subscribeAccount: (next) => {
        listener = next
        return unsubscribe
      },
    })
    const routed = routePushTapToItsHost("dev-b", d)
    await Promise.resolve()
    listener!() // a profile change that is not an unlock
    unlocked = "acct"
    listener!()
    expect(await routed).toEqual({ kind: "switched", label: "Cloud box" })
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("drops a tap the account never unlocked for", async () => {
    jest.useFakeTimers()
    try {
      const unsubscribe = jest.fn()
      const { deps: d } = deps({
        localAccountId: () => null,
        subscribeAccount: () => unsubscribe,
        unlockWaitMs: 1000,
      })
      const routed = routePushTapToItsHost("dev-b", d)
      jest.advanceTimersByTime(1000)
      expect(await routed).toEqual({ kind: "dropped" })
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      expect(d.switchHost).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("drops a tap superseded while it waited, at any step", async () => {
    const waiting = deps({ localAccountId: () => null, subscribeAccount: () => () => undefined })
    const routed = routePushTapToItsHost("dev-b", waiting.deps)
    waiting.controller.abort()
    expect(await routed).toEqual({ kind: "dropped" })

    let settle!: () => void
    const bootSettled = new Promise<void>((resolve) => (settle = resolve))
    const booting = deps({ bootSettled })
    const routedAfterBoot = routePushTapToItsHost("dev-b", booting.deps)
    await new Promise((resolve) => setTimeout(resolve, 0))
    booting.controller.abort()
    settle()
    expect(await routedAfterBoot).toEqual({ kind: "dropped" })
    expect(booting.deps.switchHost).not.toHaveBeenCalled()

    const switching = deps()
    switching.deps.switchHost = jest.fn(async () => {
      switching.controller.abort()
    })
    expect(await routePushTapToItsHost("dev-b", switching.deps)).toEqual({ kind: "dropped" })
  })
})

describe("recorded pushes", () => {
  it("never marks a same-id record read in the target Host after a switch", async () => {
    const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
      await import("@/lib/runtime/runtime-target-context")
    setActiveRuntimeTargetContext("local_acct_a", "host-b")
    const markRead = jest.fn()
    const navigate = jest.fn()
    const dispose = registerPushTapRouter((_device, open) => {
      setActiveRuntimeTargetContext("local_acct_a", "host-a")
      open()
    })
    try {
      openNotificationRecord(
        { id: "n1", href: "/session", meta: { pushDeviceId: "device-a" } },
        markRead,
        navigate
      )
      expect(markRead).not.toHaveBeenCalled()
      expect(navigate).toHaveBeenCalledWith("/session")
    } finally {
      dispose()
      clearActiveRuntimeTargetContext()
    }
  })

  it("keeps the device id in the record's meta and reads it back", () => {
    expect(PUSH_DEVICE_META_KEY).toBe("pushDeviceId")
    expect(pushDeviceMeta({ deviceId: "dev-b", href: "/x" })).toEqual({ pushDeviceId: "dev-b" })
    expect(pushDeviceMeta({ href: "/x" })).toBeUndefined()
    expect(pushDeviceMeta(undefined)).toBeUndefined()
    expect(recordedPushDeviceId({ pushDeviceId: "dev-b", other: 1 })).toBe("dev-b")
    expect(recordedPushDeviceId({ pushDeviceId: "" })).toBeNull()
    expect(recordedPushDeviceId({ deviceId: "dev-b" })).toBeNull()
    expect(recordedPushDeviceId(undefined)).toBeNull()
  })
})

describe("openOnPushHost", () => {
  it("opens at once without a device id or without a registered router", () => {
    const open = jest.fn()
    openOnPushHost(null, open)
    openOnPushHost("dev-b", open)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it("hands an addressed push to the registered router until it is uninstalled", () => {
    const router = jest.fn()
    const open = jest.fn()
    const uninstall = registerPushTapRouter(router)
    openOnPushHost("dev-b", open)
    expect(router).toHaveBeenCalledWith("dev-b", open)
    expect(open).not.toHaveBeenCalled()
    openOnPushHost(null, open)
    expect(open).toHaveBeenCalledTimes(1)
    expect(router).toHaveBeenCalledTimes(1)

    const newer = jest.fn()
    const uninstallNewer = registerPushTapRouter(newer)
    uninstall() // an older router's uninstall leaves the newer one in place
    openOnPushHost("dev-b", open)
    expect(newer).toHaveBeenCalledTimes(1)
    uninstallNewer()
    openOnPushHost("dev-b", open)
    expect(open).toHaveBeenCalledTimes(2)
  })
})
