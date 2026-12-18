import {
  __resetAccountSwitchBarrierForTests,
  bumpAccountEpoch,
  executeAtomicAccountBarrier,
  getAccountEpoch,
  inspectActiveWorkloads,
  isCurrentAccountEpoch,
  registerAccountTeardownHook,
  registerActiveWorkloadProbe,
} from "./switch-barrier"

beforeEach(() => {
  __resetAccountSwitchBarrierForTests()
})

describe("5-step atomic account switch barrier (ADR-0272 P9-2)", () => {
  it("serializes concurrent account switches in strict FIFO order without interleaving", async () => {
    const trace: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const first = executeAtomicAccountBarrier(async () => {
      trace.push("first:start")
      await firstGate
      trace.push("first:end")
      return "a"
    })
    const second = executeAtomicAccountBarrier(async () => {
      trace.push("second:start")
      trace.push("second:end")
      return "b"
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(trace).toEqual(["first:start"])

    releaseFirst()
    const [r1, r2] = await Promise.all([first, second])
    expect(r1.result).toBe("a")
    expect(r2.result).toBe("b")
    expect(trace).toEqual(["first:start", "first:end", "second:start", "second:end"])
    expect(r2.epoch).toBeGreaterThan(r1.epoch)
  })

  it("runs all teardown hooks, bumps accountEpoch, and invalidates late callbacks", async () => {
    const events: string[] = []
    const detach1 = registerAccountTeardownHook("remote-desktop", () => {
      events.push("disconnect-desktop-stream")
    })
    const detach2 = registerAccountTeardownHook("runtime-snapshot", () => {
      events.push("clear-runtime-snapshot")
    })

    const capturedBefore = getAccountEpoch()
    expect(isCurrentAccountEpoch(capturedBefore)).toBe(true)

    const { epoch } = await executeAtomicAccountBarrier(async () => {
      events.push("close-db-and-switch")
      expect(isCurrentAccountEpoch(capturedBefore)).toBe(false)
      return true
    })

    expect(events).toEqual([
      "disconnect-desktop-stream",
      "clear-runtime-snapshot",
      "close-db-and-switch",
    ])
    expect(isCurrentAccountEpoch(capturedBefore)).toBe(false)
    expect(isCurrentAccountEpoch(epoch)).toBe(true)

    const next = bumpAccountEpoch()
    expect(isCurrentAccountEpoch(epoch)).toBe(false)
    expect(isCurrentAccountEpoch(next)).toBe(true)

    detach1()
    detach2()
  })

  it("aggregates active workload probes across desktop streams, subscriptions, and bg runs", () => {
    const d1 = registerActiveWorkloadProbe("desktop", () => ({
      activeDesktopStreams: 1,
      activeSubscriptions: 2,
    }))
    const d2 = registerActiveWorkloadProbe("runs", () => ({
      approvedBackgroundRuns: 2,
      activeSubscriptions: 1,
    }))
    const d3 = registerActiveWorkloadProbe("broken", () => {
      throw new Error("probe failure should not break switch")
    })

    expect(inspectActiveWorkloads()).toEqual({
      activeDesktopStreams: 1,
      activeSubscriptions: 3,
      approvedBackgroundRuns: 2,
    })
    d1()
    d2()
    d3()
  })
})
