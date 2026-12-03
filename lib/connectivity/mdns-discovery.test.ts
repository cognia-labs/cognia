/**
 * @jest-environment jsdom
 */
import { startBroadcast, stopBroadcast, subscribe, type DiscoveredService } from "./mdns-discovery"

describe("subscribe", () => {
  it("dispatches discovered services to handler", async () => {
    const remove = jest.fn()
    let registered: ((svc: DiscoveredService) => void) | null = null
    const startScan = jest.fn().mockResolvedValue(undefined)
    const stopScan = jest.fn().mockResolvedValue(undefined)
    const seen: DiscoveredService[] = []
    const unsub = await subscribe((s) => seen.push(s), {
      loader: async () => ({
        startScan,
        stopScan,
        // The scanner's `addListener` is overloaded per event; a plain test
        // double implements both through one signature.
        addListener: (async (event: string, h: (svc: DiscoveredService) => void) => {
          if (event === "serviceFound") registered = h
          return { remove }
        }) as never,
      }),
    })
    expect(startScan).toHaveBeenCalledWith({ serviceType: "_cognia._tcp" })
    registered!({
      name: "cognia-X",
      hostname: "cognia-X.local",
      ip: "192.168.1.10",
      port: 7891,
      txt: { ver: "0.1.0", fp: "abcd" },
    })
    expect(seen).toHaveLength(1)
    await unsub()
    expect(stopScan).toHaveBeenCalled()
    expect(remove).toHaveBeenCalled()
  })

  it("returns no-op unsub when plugin missing, and reports no error (unsupported is not a failure)", async () => {
    const onError = jest.fn()
    const unsub = await subscribe(jest.fn(), {
      loader: async () => {
        throw new Error("not native")
      },
      onError,
    })
    expect(typeof unsub).toBe("function")
    expect(onError).not.toHaveBeenCalled()
  })

  it("reports a start failure to onError and releases resources when startScan throws", async () => {
    const stopScan = jest.fn().mockResolvedValue(undefined)
    const remove = jest.fn()
    const onError = jest.fn()
    const unsub = await subscribe(jest.fn(), {
      loader: async () => ({
        startScan: jest.fn().mockRejectedValue(new Error("permission")),
        stopScan,
        addListener: async () => ({ remove }),
      }),
      onError,
    })
    expect(typeof unsub).toBe("function")
    expect(stopScan).toHaveBeenCalledTimes(1)
    // Both the service and the error listener are released.
    expect(remove).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledWith({ kind: "start-failed", message: "permission" })
  })

  it("forwards a scanner browse error to onError until unsubscribed", async () => {
    let browseError: ((error: { kind: "browse-failed"; message: string }) => void) | null = null
    const onError = jest.fn()
    const unsub = await subscribe(jest.fn(), {
      loader: async () => ({
        startScan: jest.fn().mockResolvedValue(undefined),
        stopScan: jest.fn().mockResolvedValue(undefined),
        addListener: async (event: string, h: never) => {
          if (event === "browseError") browseError = h
          return { remove: jest.fn() }
        },
      }),
      onError,
    })
    browseError!({ kind: "browse-failed", message: "NSNetServicesErrorCode" })
    expect(onError).toHaveBeenCalledTimes(1)
    await unsub()
    browseError!({ kind: "browse-failed", message: "late" })
    expect(onError).toHaveBeenCalledTimes(1)
  })
})

describe("default native zeroconf adapter", () => {
  afterEach(() => {
    delete (window as { Capacitor?: unknown }).Capacitor
  })

  function plugin() {
    const callbacks: Array<(r?: unknown, error?: unknown) => void> = []
    const watch = jest.fn(async (_options, callback) => {
      callbacks.push(callback)
      callback()
      return "watch-id"
    })
    const unwatch = jest.fn(async () => {})
    ;(window as unknown as { Capacitor: unknown }).Capacitor = {
      Plugins: { ZeroConf: { watch, unwatch } },
    }
    return { watch, unwatch, callbacks }
  }
  const resolved = {
    action: "resolved",
    service: {
      name: "desktop",
      hostname: "desktop.local",
      ipv4Addresses: ["192.168.1.10"],
      port: 27890,
      txtRecord: { fp: "abcd" },
    },
  }

  it("uses the native watch callback and a fully qualified service type", async () => {
    const p = plugin()
    const handler = jest.fn()
    const stop = await subscribe(handler)
    expect(p.watch).toHaveBeenCalledWith(
      { type: "_cognia._tcp.", domain: "local." },
      expect.any(Function)
    )
    expect(handler).not.toHaveBeenCalled()
    p.callbacks[0]({ action: "added", service: {} })
    p.callbacks[0](resolved)
    expect(handler).toHaveBeenCalledWith({
      name: "desktop",
      hostname: "desktop.local",
      ip: "192.168.1.10",
      port: 27890,
      txt: { fp: "abcd" },
    })
    await stop()
    p.callbacks[0](resolved)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(p.unwatch).toHaveBeenCalledWith({ type: "_cognia._tcp.", domain: "local." })
  })

  it("shares one watch and keeps it alive until the final subscriber stops", async () => {
    const p = plugin()
    const first = jest.fn(),
      second = jest.fn()
    const [stopFirst, stopSecond] = await Promise.all([subscribe(first), subscribe(second)])
    expect(p.watch).toHaveBeenCalledTimes(1)
    await stopFirst()
    expect(p.unwatch).not.toHaveBeenCalled()
    p.callbacks[0](resolved)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    await stopSecond()
    expect(p.unwatch).toHaveBeenCalledTimes(1)
    const next = jest.fn()
    const stopNext = await subscribe(next)
    expect(p.watch).toHaveBeenCalledTimes(2)
    p.callbacks[0](resolved)
    expect(next).not.toHaveBeenCalled()
    p.callbacks[1](resolved)
    expect(next).toHaveBeenCalledTimes(1)
    await stopNext()
  })

  it("cleans a failed watch, reports it, and permits retry", async () => {
    const p = plugin()
    p.watch.mockRejectedValueOnce(new Error("cannot browse"))
    const onError = jest.fn()
    await subscribe(jest.fn(), { onError })
    expect(onError).toHaveBeenCalledWith({ kind: "start-failed", message: "cannot browse" })
    expect(p.unwatch).toHaveBeenCalledTimes(1)
    const stop = await subscribe(jest.fn())
    expect(p.watch).toHaveBeenCalledTimes(2)
    await stop()
  })

  it("surfaces an iOS didNotSearch callback error to every subscriber instead of dropping it", async () => {
    const p = plugin()
    const firstError = jest.fn()
    const secondError = jest.fn()
    const found = jest.fn()
    const [stopFirst, stopSecond] = await Promise.all([
      subscribe(found, { onError: firstError }),
      subscribe(jest.fn(), { onError: secondError }),
    ])
    expect(p.watch).toHaveBeenCalledTimes(1)
    // The iOS plugin rejects the kept watch call with the error dict's keys.
    p.callbacks[0](undefined, "NSNetServicesErrorCode, NSNetServicesErrorDomain")
    const expected = {
      kind: "browse-failed",
      message: "NSNetServicesErrorCode, NSNetServicesErrorDomain",
    }
    expect(firstError).toHaveBeenCalledWith(expected)
    expect(secondError).toHaveBeenCalledWith(expected)
    // The dead watch is released and stops delivering.
    await Promise.resolve()
    await Promise.resolve()
    expect(p.unwatch).toHaveBeenCalledTimes(1)
    p.callbacks[0](resolved)
    expect(found).not.toHaveBeenCalled()
    await stopFirst()
    await stopSecond()
    expect(p.unwatch).toHaveBeenCalledTimes(1)
    // A rescan starts a fresh browse rather than joining the dead one.
    const next = jest.fn()
    const stopNext = await subscribe(next)
    expect(p.watch).toHaveBeenCalledTimes(2)
    p.callbacks[1](resolved)
    expect(next).toHaveBeenCalledTimes(1)
    await stopNext()
  })
})

describe("startBroadcast / stopBroadcast", () => {
  it("invokes companion_mdns_start with full options", async () => {
    const invoke = jest.fn().mockResolvedValue("cognia-X._cognia._tcp.local.")
    const out = await startBroadcast(
      {
        port: 7891,
        appVersion: "0.1.0",
        tlsFingerprint: "deadbeef",
        instanceName: "cognia-X",
      },
      async () => ({ invoke })
    )
    expect(invoke).toHaveBeenCalledWith("companion_mdns_start", {
      port: 7891,
      appVersion: "0.1.0",
      tlsFingerprint: "deadbeef",
      instanceName: "cognia-X",
    })
    expect(out).toEqual({
      kind: "started",
      fullname: "cognia-X._cognia._tcp.local.",
    })
  })

  it("returns unsupported when not in Tauri", async () => {
    const out = await startBroadcast(
      { port: 1, appVersion: "0", tlsFingerprint: "x" },
      async () => null
    )
    expect(out).toEqual({ kind: "unsupported" })
  })

  it("returns error when invoke throws", async () => {
    const invoke = jest.fn().mockRejectedValue(new Error("rust panic"))
    const out = await startBroadcast(
      { port: 1, appVersion: "0", tlsFingerprint: "x" },
      async () => ({ invoke })
    )
    expect(out).toEqual({ kind: "error", message: "rust panic" })
  })

  it("stopBroadcast calls companion_mdns_stop", async () => {
    const invoke = jest.fn().mockResolvedValue(undefined)
    const out = await stopBroadcast(async () => ({ invoke }))
    expect(invoke).toHaveBeenCalledWith("companion_mdns_stop")
    expect(out).toEqual({ kind: "stopped" })
  })

  it("stopBroadcast returns unsupported on web", async () => {
    const out = await stopBroadcast(async () => null)
    expect(out).toEqual({ kind: "unsupported" })
  })
})
