/** @jest-environment node */
import {
  createNativeNodePerformanceProvider,
  NodePerformanceHost,
  type NodePerformanceProvider,
} from "./node-host"

let wall = 1_000
let monotonic = 0
let cpu = 0

const provider: NodePerformanceProvider = {
  nowWallMs: () => wall,
  nowMonotonicMs: () => monotonic,
  logicalCpuCount: 1,
  processStartedAtWallMs: 400,
  collect: async () => ({
    cpuUserMicros: cpu,
    cpuSystemMicros: 0,
    rssBytes: 100,
    heapTotalBytes: 80,
    heapUsedBytes: 40,
    externalBytes: 4,
    arrayBuffersBytes: 2,
    eventLoopUtilization: 0.25,
    eventLoopDelayP95Ms: 3,
  }),
}

const request = (deviceId = "device-a", purpose: "live" | "capture" = "live") => ({
  clientId: `client-${deviceId}`,
  deviceId,
  targetId: "target-a",
  routingGeneration: 3,
  purpose,
  requestedCadenceMs: 500,
})

describe("NodePerformanceHost", () => {
  it("reactivates observers when the last lease is replaced during an in-flight collection", async () => {
    let resolveCollect!: (value: Awaited<ReturnType<NodePerformanceProvider["collect"]>>) => void
    const collecting = new Promise<Awaited<ReturnType<NodePerformanceProvider["collect"]>>>(
      (resolve) => {
        resolveCollect = resolve
      }
    )
    const setActive = jest.fn()
    const host = new NodePerformanceHost(
      { ...provider, setActive, collect: () => collecting },
      { emit: jest.fn() }
    )
    const first = await host.open(request())
    if (!first.accepted) throw new Error("expected lease")
    jest.advanceTimersByTime(500)
    await Promise.resolve()
    await host.close(first.lease.leaseId, "device-a")
    wall += 200
    const next = await host.open(request())
    expect(next.accepted).toBe(true)
    expect(setActive).toHaveBeenLastCalledWith(true)
    resolveCollect(await provider.collect())
    await Promise.resolve()
    await host.stop()
  })
  it("suspends expensive observers until a lease is accepted and after the final close", async () => {
    const setActive = jest.fn()
    const host = new NodePerformanceHost({ ...provider, setActive }, { emit: jest.fn() })
    expect(setActive).not.toHaveBeenCalledWith(true)
    const lease = await host.open(request())
    if (!lease.accepted) throw new Error("expected lease")
    expect(setActive).toHaveBeenLastCalledWith(true)
    await host.close(lease.lease.leaseId, "device-a")
    expect(setActive).toHaveBeenLastCalledWith(false)
    await host.stop()
  })
  beforeEach(() => {
    jest.useFakeTimers()
    wall = 1_000
    monotonic = 0
    cpu = 0
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it("reports CPU the way the Rust sampler does: raw per core, normalized per machine (audit F05)", async () => {
    const host = new NodePerformanceHost({ ...provider, logicalCpuCount: 8 }, { emit: jest.fn() })
    const opened = await host.open(request())
    if (!opened.accepted) throw new Error("expected lease")
    for (let index = 0; index < 2; index += 1) {
      wall += 500
      monotonic += 500
      // Two cores busy for the whole interval.
      cpu += 2 * 500_000
      await jest.advanceTimersByTimeAsync(500)
    }
    const main = (await host.snapshot(opened.lease.leaseId)).frames[1].processes[0]
    expect(main).toMatchObject({ cpuPctRaw: 200, cpuPct: 25 })
    expect(
      (await host.snapshot(opened.lease.leaseId)).frames[1].observations?.[
        "node.cpu.utilization.pct"
      ]
    ).toBe(25)
    await host.stop()
  })

  it("keeps one incarnation across clock adjustments and declares only what it measures", async () => {
    const host = new NodePerformanceHost(provider, { emit: jest.fn() })
    const opened = await host.open(request())
    if (!opened.accepted) throw new Error("expected lease")
    expect(opened.source.capabilities).not.toContain("host.system-memory-utilization")
    for (const skew of [500, 37, -1_250, 500]) {
      // The wall clock steps; the process did not restart.
      wall += skew
      monotonic += 500
      await jest.advanceTimersByTimeAsync(500)
    }
    const frames = (await host.snapshot(opened.lease.leaseId)).frames
    expect(frames).toHaveLength(4)
    expect(new Set(frames.map((frame) => frame.processes[0].incarnation))).toEqual(
      new Set([`${process.pid}:400`])
    )
    expect(frames.every((frame) => frame.systemMemory === null)).toBe(true)
    await host.stop()
  })

  it("enforces remote admission, ownership, and immediate close", async () => {
    const host = new NodePerformanceHost(provider, { emit: jest.fn() })
    await expect(host.open({ ...request(), requestedCadenceMs: 250 })).resolves.toMatchObject({
      accepted: false,
      code: "cadence-too-fast",
    })
    const opened = await host.open(request())
    expect(opened.accepted).toBe(true)
    if (!opened.accepted) throw new Error("expected lease")
    await expect(host.snapshot(opened.lease.leaseId, "device-b")).rejects.toThrow(
      /permission-denied/
    )
    await host.close(opened.lease.leaseId, "device-a")
    await expect(host.snapshot(opened.lease.leaseId)).rejects.toThrow(/lease-expired/)
  })

  it("samples only with demand and delivers every frame to every lease (audit F02)", async () => {
    const emit = jest.fn()
    const host = new NodePerformanceHost(provider, { emit })
    const fast = await host.open(request("fast"))
    wall += 200
    const slow = await host.open({ ...request("slow"), requestedCadenceMs: 1_000 })
    if (!fast.accepted || !slow.accepted) throw new Error("expected leases")

    for (let index = 0; index < 3; index += 1) {
      wall += 500
      monotonic += 500
      cpu += 50_000
      await jest.advanceTimersByTimeAsync(500)
    }

    // The host samples at its fastest lease's cadence and the slower lease
    // gets every frame too: its recorder merges them into 1 s intervals, so
    // a peak in a frame in between is not lost.
    const fastSnapshot = await host.snapshot(fast.lease.leaseId)
    const slowSnapshot = await host.snapshot(slow.lease.leaseId)
    expect(fastSnapshot.frames).toHaveLength(3)
    expect(slowSnapshot.frames.map((frame) => frame.sequence)).toEqual(
      fastSnapshot.frames.map((frame) => frame.sequence)
    )
    expect(fastSnapshot.frames[0].observations?.["node.cpu.utilization.pct"]).toBeNull()
    expect(fastSnapshot.frames[1].observations?.["node.cpu.utilization.pct"]).toBe(10)
    for (const device of ["fast", "slow"]) {
      const delivered = emit.mock.calls.filter(([target]) => target === device)
      expect(delivered).toHaveLength(3)
      for (const [, frame] of delivered) expect(frame).toMatchObject({ requestedIntervalMs: 500 })
    }
    await host.stop()
    expect(jest.getTimerCount()).toBe(0)
  })

  it("expires an abnormal disconnect after the 15 second TTL", async () => {
    const host = new NodePerformanceHost(provider, { emit: jest.fn() })
    const opened = await host.open(request())
    if (!opened.accepted) throw new Error("expected lease")
    wall += 15_000
    await expect(host.renew(opened.lease.leaseId)).rejects.toThrow(/lease-expired/)
    await host.stop()
  })

  it("lets a client reclaim the purpose it already holds instead of refusing it", async () => {
    const host = new NodePerformanceHost(provider, { emit: jest.fn() })
    const first = await host.open(request())
    if (!first.accepted) throw new Error("expected lease")
    wall += 200
    const reopened = await host.open({ ...request(), requestedCadenceMs: 1_000 })
    expect(reopened.accepted).toBe(true)
    if (!reopened.accepted) throw new Error("expected lease")
    expect(reopened.lease.leaseId).not.toBe(first.lease.leaseId)
    // Same scope, so the series continues rather than restarting.
    expect(reopened.lease.samplingSessionId).toBe(first.lease.samplingSessionId)
    await expect(host.renew(first.lease.leaseId, "device-a")).rejects.toThrow(/lease-expired/)
    await host.stop()
  })

  it("still refuses a second client on the same device until the holder's TTL ends", async () => {
    const host = new NodePerformanceHost(provider, { emit: jest.fn() })
    const held = await host.open(request())
    expect(held.accepted).toBe(true)
    wall += 200
    const otherWindow = { ...request(), clientId: "client-other-window" }
    await expect(host.open(otherWindow)).resolves.toMatchObject({
      accepted: false,
      code: "device-purpose-limit",
    })
    // The holder never renews — a dead window — and the TTL frees the device.
    wall += 15_000
    await expect(host.open(otherWindow)).resolves.toMatchObject({ accepted: true })
    await host.stop()
  })

  it("keeps the existing lease when a reclaiming re-open is refused", async () => {
    const host = new NodePerformanceHost(provider, { emit: jest.fn() })
    const own = await host.open(request())
    const neighbour = await host.open(request("device-b"))
    if (!own.accepted || !neighbour.accepted) throw new Error("expected leases")
    wall += 200
    await expect(host.open({ ...request(), targetId: "target-b" })).resolves.toMatchObject({
      accepted: false,
      code: "target-mismatch",
    })
    await expect(host.renew(own.lease.leaseId, "device-a")).resolves.toBeUndefined()
    await host.stop()
  })

  it("rate limits remote renewals without shortening the prior TTL", async () => {
    const host = new NodePerformanceHost(provider, { emit: jest.fn() })
    const opened = await host.open(request())
    if (!opened.accepted) throw new Error("expected lease")
    wall += 5_000
    await host.renew(opened.lease.leaseId, "device-a")
    wall += 50
    await expect(host.renew(opened.lease.leaseId, "device-a")).rejects.toThrow(/rate-limited/)
    wall += 100
    await expect(host.renew(opened.lease.leaseId, "device-a")).resolves.toBeUndefined()
    await host.stop()
  })
})

it("reads CPU capacity and memory from the native headless provider", async () => {
  const native = await createNativeNodePerformanceProvider()
  expect(native.logicalCpuCount).toBeGreaterThan(0)
  expect((await native.collect()).rssBytes).toBeGreaterThan(0)
})
