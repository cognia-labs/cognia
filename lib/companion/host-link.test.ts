import type { CompanionPlaneHealth } from "@/lib/tauri/transport-companion"
import {
  asPlaneHealthSource,
  onHostReachable,
  startHostLink,
  type HostLinkOptions,
} from "./host-link"

function makePlanes(initial: CompanionPlaneHealth) {
  let health = initial
  const listeners = new Set<(health: CompanionPlaneHealth) => void>()
  return {
    source: {
      getPlaneHealth: () => ({ ...health }),
      onPlaneHealthChange: (listener: (health: CompanionPlaneHealth) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    set(patch: Partial<CompanionPlaneHealth>) {
      health = { ...health, ...patch }
      for (const listener of [...listeners]) listener({ ...health })
    },
    listeners,
  }
}

const READY: CompanionPlaneHealth = { rpc: "ready", events: "ready" }

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function start(initial: CompanionPlaneHealth, overrides: Partial<HostLinkOptions> = {}) {
  const planes = makePlanes(initial)
  const states: string[] = []
  const loadManifest = jest.fn(async () => true)
  const catchUp = jest.fn(async () => undefined)
  const onOnline = jest.fn()
  const onRefused = jest.fn()
  const onUnauthenticated = jest.fn()
  const link = startHostLink({
    planes: planes.source,
    requiresEvents: true,
    loadManifest,
    catchUp,
    publish: (state) => {
      if (states.at(-1) !== state) states.push(state)
    },
    onOnline,
    onRefused,
    onUnauthenticated,
    random: () => 0.5,
    ...overrides,
  })
  return { planes, states, loadManifest, catchUp, onOnline, onRefused, onUnauthenticated, link }
}

const flush = () => jest.advanceTimersByTimeAsync(0)

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

describe("startHostLink", () => {
  it("goes online once this client has caught up, without reading the manifest twice", async () => {
    const { states, loadManifest, catchUp, onOnline, link } = start(READY)
    await flush()
    expect(states).toEqual(["online"])
    expect(loadManifest).not.toHaveBeenCalled()
    expect(catchUp).toHaveBeenCalledWith({ first: true })
    expect(onOnline).toHaveBeenCalledWith({ first: true })
    link.stop()
  })

  it("tracks a workspace-only Host by RPC and rechecks its grants when it answers again", async () => {
    let restricted = true
    const load = jest.fn(async () => {
      restricted = false
      return true
    })
    const { planes, states, catchUp, onOnline, link } = start(
      { rpc: "unknown", events: "idle" },
      { requiresEvents: false, isGrantScoped: () => restricted, loadManifest: load }
    )
    await flush()
    expect(states).toEqual(["online"])
    expect(catchUp).not.toHaveBeenCalled()
    expect(onOnline).not.toHaveBeenCalled()
    planes.set({ rpc: "ready" })
    planes.set({ rpc: "unavailable" })
    await jest.advanceTimersByTimeAsync(60000)
    expect(states.at(-1)).toBe("connecting")
    expect(load).not.toHaveBeenCalled()
    planes.set({ rpc: "ready" })
    await flush()
    expect(load).toHaveBeenCalledTimes(1)
    expect(onOnline).toHaveBeenCalledWith({ first: true })
    expect(catchUp).toHaveBeenCalledTimes(1)
    link.stop()
  })

  it("remembers a restricted RPC outage across an intermediate unknown state", async () => {
    const { planes, loadManifest, states, link } = start(READY, {
      requiresEvents: false,
      isGrantScoped: () => true,
    })
    await flush()
    planes.set({ rpc: "incompatible" })
    expect(states.at(-1)).toBe("offline")
    planes.set({ rpc: "unknown" })
    planes.set({ rpc: "ready" })
    await flush()
    expect(loadManifest).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toBe("online")
    link.stop()
  })

  it("waits for replay after a restricted web device gains Host grants", async () => {
    let restricted = true
    const load = jest.fn(async () => {
      restricted = false
      return true
    })
    const { planes, states, catchUp, link } = start(
      { rpc: "ready", events: "idle" },
      { isGrantScoped: () => restricted, loadManifest: load }
    )
    planes.set({ rpc: "unavailable" })
    planes.set({ rpc: "ready" })
    await flush()
    expect(load).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toBe("connecting")
    expect(catchUp).not.toHaveBeenCalled()
    planes.set({ events: "ready" })
    await flush()
    expect(catchUp).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toBe("online")
    link.stop()
  })

  it("does not resume mirror work after a restricted manifest", async () => {
    let restricted = false
    const load = jest.fn(async () => {
      restricted = true
      return true
    })
    const { planes, states, catchUp, onOnline, link } = start(READY, {
      requiresEvents: false,
      isGrantScoped: () => restricted,
      loadManifest: load,
    })
    await flush()
    planes.set({ events: "idle" })
    await flush()
    expect(load).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toBe("online")
    expect(catchUp).toHaveBeenCalledTimes(1)
    expect(onOnline).toHaveBeenCalledTimes(1)
    planes.set({ rpc: "incompatible" })
    expect(states.at(-1)).toBe("offline")
    link.stop()
  })

  it("checks for grant loss even when a web client can no longer open its stream", async () => {
    let restricted = false
    const load = jest.fn(async () => {
      restricted = true
      return true
    })
    const { planes, states, catchUp, link } = start(READY, {
      isGrantScoped: () => restricted,
      loadManifest: load,
    })
    await flush()
    planes.set({ events: "idle" })
    await flush()
    expect(load).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toBe("online")
    expect(catchUp).toHaveBeenCalledTimes(1)
    link.stop()
  })

  it.each(["idle", "replaying"] as const)(
    "checks grants on RPC recovery before the first event replay (%s)",
    async (events) => {
      let restricted = false
      const load = jest.fn(async () => {
        restricted = true
        return true
      })
      const { planes, states, catchUp, link } = start(
        { rpc: "ready", events },
        { isGrantScoped: () => restricted, loadManifest: load }
      )
      planes.set({ events: "connecting" })
      await flush()
      expect(load).not.toHaveBeenCalled()
      planes.set({ rpc: "unavailable" })
      planes.set({ rpc: "ready" })
      await flush()
      expect(load).toHaveBeenCalledTimes(1)
      expect(states.at(-1)).toBe("online")
      expect(catchUp).not.toHaveBeenCalled()
      link.stop()
    }
  )

  it("rechecks grants if the first web catch-up loses its stream", async () => {
    const sync = deferred()
    let restricted = false
    const load = jest.fn(async () => {
      restricted = true
      return true
    })
    const { planes, states, onOnline, link } = start(READY, {
      isGrantScoped: () => restricted,
      loadManifest: load,
      catchUp: () => sync.promise,
    })
    await flush()
    planes.set({ events: "idle" })
    await flush()
    expect(load).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toBe("online")
    sync.resolve()
    await flush()
    expect(onOnline).not.toHaveBeenCalled()
    link.stop()
  })

  it.each(["before", "after"] as const)(
    "rechecks grants if RPC recovers %s a stale manifest read finishes",
    async (timing) => {
      const first = deferred<boolean>()
      let restricted = false
      const load = jest.fn(async () => {
        restricted = true
        return true
      })
      load.mockReturnValueOnce(first.promise)
      const { planes, states, catchUp, link } = start(READY, {
        isGrantScoped: () => restricted,
        loadManifest: load,
      })
      await flush()
      planes.set({ events: "idle" })
      await flush()
      planes.set({ rpc: "unavailable" })
      if (timing === "before") planes.set({ rpc: "ready" })
      first.resolve(true)
      await flush()
      expect(load).toHaveBeenCalledTimes(1)
      expect(states.at(-1)).toBe("connecting")
      if (timing === "after") planes.set({ rpc: "ready" })
      await jest.advanceTimersByTimeAsync(250)
      expect(load).toHaveBeenCalledTimes(2)
      expect(states.at(-1)).toBe("online")
      expect(catchUp).toHaveBeenCalledTimes(1)
      link.stop()
    }
  )

  it("checks grants when RPC was already unavailable before the first event replay", async () => {
    const { planes, states, loadManifest, catchUp, link } = start(
      { rpc: "unavailable", events: "idle" },
      { isGrantScoped: () => false }
    )
    await flush()
    expect(loadManifest).not.toHaveBeenCalled()
    planes.set({ rpc: "ready" })
    await flush()
    expect(loadManifest).toHaveBeenCalledTimes(1)
    expect(catchUp).not.toHaveBeenCalled()
    expect(states).toEqual(["connecting"])
    planes.set({ events: "ready" })
    await flush()
    expect(loadManifest).toHaveBeenCalledTimes(1)
    expect(catchUp).toHaveBeenCalledTimes(1)
    link.stop()
  })

  it("refreshes grants before the first recovery from an unauthenticated boot", async () => {
    const { planes, states, loadManifest, catchUp, link } = start({
      rpc: "unauthenticated",
      events: "ready",
    })
    await flush()
    expect(states.at(-1)).toBe("offline")
    planes.set({ rpc: "ready" })
    await flush()
    expect(loadManifest).toHaveBeenCalledTimes(1)
    expect(catchUp).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toBe("online")
    link.stop()
  })

  it("waits for the event stream when the client reads its snapshots behind it", async () => {
    const { planes, states, catchUp, link } = start({ rpc: "ready", events: "replaying" })
    await flush()
    expect(states).toEqual(["connecting"])
    expect(catchUp).not.toHaveBeenCalled()
    planes.set({ events: "ready" })
    await flush()
    expect(states.at(-1)).toBe("online")
    link.stop()
  })

  it("does not call a Host online that refused the credential while catching up (C07)", async () => {
    const sync = deferred()
    const { planes, states, onOnline, onUnauthenticated, link } = start(READY, {
      catchUp: () => sync.promise,
    })
    await flush()
    planes.set({ rpc: "unauthenticated" })
    expect(states).toEqual(["offline"])
    expect(onUnauthenticated).toHaveBeenCalledTimes(1)
    sync.resolve()
    await flush()
    expect(states).toEqual(["offline"])
    expect(onOnline).not.toHaveBeenCalled()
    link.stop()
  })

  it("starts over when only the event stream went and came back mid-way (C07)", async () => {
    const syncs = [deferred(), deferred()]
    let calls = 0
    const { planes, states, link } = start(READY, { catchUp: () => syncs[calls++].promise })
    await flush()
    planes.set({ events: "connecting" })
    planes.set({ events: "ready" })
    await flush()
    expect(calls).toBe(2)
    syncs[0].resolve()
    await flush()
    expect(states).toEqual(["connecting"])
    syncs[1].resolve()
    await flush()
    expect(states).toEqual(["connecting", "online"])
    link.stop()
  })

  it("does not trust a catch-up during which the Host stopped answering", async () => {
    const first = deferred()
    let calls = 0
    const { planes, states, link } = start(READY, {
      catchUp: () => (calls++ === 0 ? first.promise : Promise.resolve()),
    })
    await flush()
    planes.set({ rpc: "unavailable" })
    planes.set({ rpc: "ready" })
    first.resolve()
    await flush()
    expect(states).toEqual([])
    await jest.advanceTimersByTimeAsync(250)
    expect(calls).toBe(2)
    expect(states).toEqual(["online"])
    link.stop()
  })

  it("keeps its wait when its own calls are what moved the plane", async () => {
    let planes: ReturnType<typeof makePlanes> | null = null
    const catchUp = jest.fn(async () => {
      planes?.set({ rpc: "unavailable" })
      throw new Error("no route")
    })
    const run = start(READY, {
      catchUp,
      loadManifest: async () => {
        planes?.set({ rpc: "ready" })
        return true
      },
    })
    planes = run.planes
    await flush()
    await jest.advanceTimersByTimeAsync(249)
    expect(catchUp).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(catchUp).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(999)
    expect(catchUp).toHaveBeenCalledTimes(2)
    run.link.stop()
  })

  it("takes online back when the link is lost, and re-reads the Host before saying it again (C08)", async () => {
    const { planes, states, loadManifest, catchUp, link } = start(READY)
    await flush()
    planes.set({ events: "idle" })
    expect(states.at(-1)).toBe("connecting")
    planes.set({ rpc: "unavailable" })
    planes.set({ rpc: "ready", events: "ready" })
    await flush()
    expect(states).toEqual(["online", "connecting", "online"])
    expect(loadManifest).toHaveBeenCalledTimes(1)
    expect(catchUp).toHaveBeenLastCalledWith({ first: false })
    link.stop()
  })

  describe("a client that works over calls alone", () => {
    it("asks at once when the stream goes, and stays online if the Host answers", async () => {
      const { planes, states, loadManifest, link } = start(READY, { requiresEvents: false })
      await flush()
      planes.set({ events: "connecting" })
      await flush()
      expect(states).toEqual(["online", "connecting", "online"])
      expect(loadManifest).toHaveBeenCalledTimes(1)
      // The socket's own retries say nothing new about the Host.
      for (const events of ["idle", "connecting", "idle", "connecting"] as const) {
        planes.set({ events })
      }
      await flush()
      expect(loadManifest).toHaveBeenCalledTimes(1)
      link.stop()
    })

    it("keeps asking while nothing answers, sooner once a carrier returns", async () => {
      let answers = true
      const loadManifest = jest.fn(async () => {
        if (!answers) throw new Error("no route")
        return true
      })
      const { planes, states, link } = start(READY, { requiresEvents: false, loadManifest })
      await flush()
      answers = false
      planes.set({ rpc: "unavailable", events: "idle" })
      await flush()
      // A call has just failed; asking again right away would tell nothing.
      expect(loadManifest).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(250 + 250 + 1_000)
      expect(states).toEqual(["online", "connecting"])
      const asked = loadManifest.mock.calls.length
      answers = true
      planes.set({ rpc: "ready", events: "ready" })
      await flush()
      expect(loadManifest).toHaveBeenCalledTimes(asked + 1)
      expect(states.at(-1)).toBe("online")
      link.stop()
    })
  })

  describe("re-reading the manifest (C09)", () => {
    const refusal = (init: { retryable: boolean; retryAfterMs?: number }) =>
      Object.assign(new Error("refused"), { code: "refused", ...init })

    async function reconnectInto(error: unknown) {
      const run = start(READY)
      await flush()
      run.loadManifest.mockRejectedValueOnce(error)
      run.planes.set({ events: "connecting" })
      run.planes.set({ events: "ready" })
      await flush()
      expect(run.loadManifest).toHaveBeenCalledTimes(1)
      return run
    }

    it("retries an ordinary failure on the shared schedule", async () => {
      const { loadManifest, states, link } = await reconnectInto(new Error("no route"))
      await jest.advanceTimersByTimeAsync(249)
      expect(loadManifest).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(loadManifest).toHaveBeenCalledTimes(2)
      expect(states.at(-1)).toBe("online")
      link.stop()
    })

    it("waits as long as the Host asked", async () => {
      const { loadManifest, link } = await reconnectInto(
        refusal({ retryable: true, retryAfterMs: 5_000 })
      )
      await jest.advanceTimersByTimeAsync(4_999)
      expect(loadManifest).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(1)
      expect(loadManifest).toHaveBeenCalledTimes(2)
      link.stop()
    })

    it("asks a Host that refused for good again only after the link came back", async () => {
      const { planes, loadManifest, states, onRefused, link } = await reconnectInto(
        refusal({ retryable: false })
      )
      expect(states.at(-1)).toBe("offline")
      expect(onRefused).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(120_000)
      expect(loadManifest).toHaveBeenCalledTimes(1)
      planes.set({ events: "connecting" })
      expect(loadManifest).toHaveBeenCalledTimes(1)
      planes.set({ events: "ready" })
      await flush()
      expect(loadManifest).toHaveBeenCalledTimes(2)
      expect(states.at(-1)).toBe("online")
      link.stop()
    })
  })

  it("never reads two manifests at once", async () => {
    const reads: Array<ReturnType<typeof deferred<boolean>>> = []
    const run = start(READY, {
      loadManifest: () => {
        const read = deferred<boolean>()
        reads.push(read)
        return read.promise
      },
    })
    await flush()
    for (let drop = 0; drop < 2; drop++) {
      run.planes.set({ events: "connecting" })
      run.planes.set({ events: "ready" })
      await flush()
    }
    expect(reads).toHaveLength(1)
    reads[0].resolve(true)
    await flush()
    expect(reads).toHaveLength(2)
    expect(run.states.at(-1)).toBe("connecting")
    reads[1].resolve(true)
    await flush()
    expect(run.states.at(-1)).toBe("online")
    run.link.stop()
  })

  it("publishes nothing after it is stopped", async () => {
    const sync = deferred()
    const { planes, states, link } = start(READY, { catchUp: () => sync.promise })
    await flush()
    link.stop()
    link.stop()
    sync.resolve()
    planes.set({ rpc: "unauthenticated" })
    await flush()
    expect(states).toEqual([])
    expect(planes.listeners.size).toBe(0)
  })
})

describe("onHostReachable", () => {
  it("fires for a Host that answers now, and each time it answers again (C02)", () => {
    const planes = makePlanes({ rpc: "unknown", events: "idle" })
    const handler = jest.fn()
    const stop = onHostReachable(planes.source, handler)
    expect(handler).not.toHaveBeenCalled()
    // Over the relay the socket never opens; an answered call is the evidence.
    planes.set({ rpc: "ready" })
    expect(handler).toHaveBeenCalledTimes(1)
    planes.set({ events: "connecting" })
    expect(handler).toHaveBeenCalledTimes(1)
    planes.set({ events: "ready" })
    expect(handler).toHaveBeenCalledTimes(2)
    planes.set({ rpc: "unavailable" })
    planes.set({ rpc: "ready" })
    expect(handler).toHaveBeenCalledTimes(3)
    stop()
    planes.set({ rpc: "unavailable" })
    planes.set({ rpc: "ready" })
    expect(handler).toHaveBeenCalledTimes(3)

    const now = jest.fn()
    onHostReachable(makePlanes(READY).source, now)
    expect(now).toHaveBeenCalledTimes(1)
    expect(handler.mock.calls).toEqual([["rpc"], ["events"], ["rpc"]])
  })

  it("reports the rebuilt event stream when RPC becomes ready after replay", () => {
    const planes = makePlanes(READY)
    const handler = jest.fn()
    const stop = onHostReachable(planes.source, handler)
    planes.set({ rpc: "unavailable", events: "replaying" })
    planes.set({ events: "ready" })
    expect(handler).toHaveBeenCalledTimes(1)
    planes.set({ rpc: "ready" })
    expect(handler).toHaveBeenLastCalledWith("events")
    planes.set({ rpc: "unavailable" })
    planes.set({ rpc: "ready" })
    expect(handler).toHaveBeenLastCalledWith("rpc")
    stop()
  })
})

describe("asPlaneHealthSource", () => {
  it("accepts only a transport that reports plane health", () => {
    expect(asPlaneHealthSource(makePlanes(READY).source)).not.toBeNull()
    expect(asPlaneHealthSource({ call: jest.fn() })).toBeNull()
    expect(asPlaneHealthSource(null)).toBeNull()
  })
})
