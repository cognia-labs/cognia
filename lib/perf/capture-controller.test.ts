/** @jest-environment jsdom */
import { PerformanceCaptureController } from "./capture-controller"
import { PERF_WIRE_VERSION, type PerfFrame, type PerfSourceDescriptor } from "./backend/types"

const rendererListeners = new Set<(frame: PerfFrame) => void>()
const closeDemand = jest.fn()
const mockSource: PerfSourceDescriptor = {
  wireVersion: PERF_WIRE_VERSION,
  sourceId: "renderer:doc",
  kind: "renderer",
  hostInstanceId: "doc",
  runtimeKind: "browser",
  build: { version: "test", commit: null, profile: "development" },
  metricSchemaVersion: 1,
  capabilities: ["renderer.fps"],
  clock: { kind: "performance-time-origin", originWallMs: 0 },
  connection: { state: "live", changedAtMs: 0, detail: null },
}

jest.mock("./renderer-collector", () => ({
  getRendererPerformanceCollector: () => ({
    source: mockSource,
    setScope: jest.fn(),
    openDemand: jest.fn(() => "demand"),
    closeDemand,
    subscribe: (listener: (frame: PerfFrame) => void) => {
      rendererListeners.add(listener)
      return () => rendererListeners.delete(listener)
    },
  }),
}))

const frame = (sequence: number, overrides: Partial<PerfFrame> = {}): PerfFrame => ({
  wireVersion: PERF_WIRE_VERSION,
  sourceId: mockSource.sourceId,
  targetId: "target-a",
  routingGeneration: 4,
  hostInstanceId: mockSource.hostInstanceId,
  samplingSessionId: "session",
  sequence,
  requestedIntervalMs: 1000,
  actualIntervalMs: 1000,
  monotonicElapsedMs: 1000,
  wallStartMs: sequence * 1000,
  wallEndMs: sequence * 1000 + 1000,
  collectionDurationMs: 2,
  missedTicks: 0,
  flags: {
    reset: sequence === 1,
    discontinuity: false,
    counterReset: false,
    sourceRestarted: false,
  },
  processes: [],
  runtime: {
    workers: 0,
    aliveTasks: 0,
    globalQueueDepth: 0,
    blockingThreads: 0,
    blockingQueueDepth: 0,
    spawnedTasksCount: 0,
    budgetForcedYieldCount: 0,
    workerStealCount: 0,
    workerParkCount: 0,
    workerOverflowCount: 0,
    busyPct: 0,
    perWorkerBusyPct: [],
  },
  topSpans: [],
  systemMemory: null,
  managed: [],
  ...overrides,
})

const longTasks = (sequence: number, count: number) =>
  frame(sequence, {
    observations: { "renderer.long-task.count": count, "renderer.long-task.max.ms": count * 10 },
  })

function recordingController(session: { id: string; append: jest.Mock; appendGap: jest.Mock }) {
  const coordinator = {
    start: jest.fn().mockResolvedValue(session),
    stop: jest.fn().mockResolvedValue(undefined),
  }
  const controller = new PerformanceCaptureController({
    getDb: () => ({ name: "target-db" }) as never,
    getScope: () => ({ accountId: "account-a", targetId: "target-a", routingGeneration: 4 }),
    getAccountId: () => "account-a",
    loadKey: async () => new Uint8Array(32),
    createQuota: () => ({ close: jest.fn() }) as never,
    coordinator: () => coordinator as never,
    now: () => 123,
  })
  return { controller, coordinator }
}

const emitRenderer = (item: PerfFrame) => rendererListeners.forEach((listener) => listener(item))

describe("PerformanceCaptureController", () => {
  it("stops a newly created session when scope changes during the final coordinator await", async () => {
    let targetId = "target-a"
    let finishStart!: (session: unknown) => void
    const pendingSession = new Promise((resolve) => {
      finishStart = resolve
    })
    const start = jest.fn(() => pendingSession)
    const stop = jest.fn(async () => undefined)
    const controller = new PerformanceCaptureController({
      getDb: () => ({ name: `db-${targetId}` }) as never,
      getScope: () => ({ accountId: "account-a", targetId, routingGeneration: 1 }),
      getAccountId: () => "account-a",
      loadKey: async () => new Uint8Array(32),
      createQuota: () => ({ close: jest.fn() }) as never,
      coordinator: () => ({ start, stop }) as never,
      now: Date.now,
    })
    const pending = controller.start({ sourceKind: "renderer", cadenceMs: 1000 })
    await Promise.resolve()
    expect(start).toHaveBeenCalledTimes(1)
    targetId = "target-b"
    finishStart({ id: "late-session" })
    await expect(pending).rejects.toThrow("target-mismatch")
    expect(stop).toHaveBeenCalledWith("target-switched")
    expect(controller.snapshot.active).toBe(false)
    controller.dispose()
  })
  it.each(["account", "target", "lock"])(
    "rejects pending starts invalidated by a %s transition and blocks concurrent starts",
    async (transition) => {
      let accountId = "account-a"
      let targetId = "target-a"
      let releaseKey!: (key: Uint8Array) => void
      const key = new Promise<Uint8Array>((resolve) => {
        releaseKey = resolve
      })
      const start = jest.fn()
      const controller = new PerformanceCaptureController({
        getDb: () => ({ name: `db-${targetId}` }) as never,
        getScope: () => ({ accountId, targetId, routingGeneration: 1 }),
        getAccountId: () => accountId,
        loadKey: () => key,
        createQuota: () => ({ close: jest.fn() }) as never,
        coordinator: () => ({ start, stop: jest.fn() }) as never,
        now: Date.now,
      })
      const pending = controller.start({ sourceKind: "renderer", cadenceMs: 1000 })
      await expect(controller.start({ sourceKind: "renderer", cadenceMs: 1000 })).rejects.toThrow(
        "already-active"
      )
      if (transition === "account") accountId = "account-b"
      if (transition === "target") targetId = "target-b"
      if (transition === "lock") {
        const { bumpPerformanceSecurityGeneration } = await import("./security-generation")
        bumpPerformanceSecurityGeneration(accountId, "account-locked")
      }
      releaseKey(new Uint8Array(32))
      await expect(pending).rejects.toThrow()
      expect(start).not.toHaveBeenCalled()
      expect(controller.snapshot.active).toBe(false)
      controller.dispose()
    }
  )
  beforeEach(() => {
    rendererListeners.clear()
    closeDemand.mockClear()
  })

  it("keeps an explicit capture alive independently of the performance page consumer", async () => {
    const session = {
      id: "capture-a",
      append: jest.fn().mockResolvedValue(undefined),
      appendGap: jest.fn().mockResolvedValue(undefined),
    }
    const coordinator = {
      start: jest.fn().mockResolvedValue(session),
      stop: jest.fn().mockResolvedValue(undefined),
    }
    const quota = { close: jest.fn() }
    const controller = new PerformanceCaptureController({
      getDb: () => ({ name: "target-db" }) as never,
      getScope: () => ({ accountId: "account-a", targetId: "target-a", routingGeneration: 4 }),
      getAccountId: () => "account-a",
      loadKey: async () => new Uint8Array(32),
      createQuota: () => quota as never,
      coordinator: () => coordinator as never,
      now: () => 123,
    })

    await expect(controller.start({ sourceKind: "renderer", cadenceMs: 1000 })).resolves.toBe(
      "capture-a"
    )
    rendererListeners.forEach((listener) => listener(frame(1)))
    await Promise.resolve()
    expect(session.append).toHaveBeenCalledWith(expect.objectContaining({ sequence: 1 }))
    expect(controller.snapshot).toMatchObject({ active: true, captureId: "capture-a" })

    await controller.stop()
    expect(coordinator.stop).toHaveBeenCalledWith("manual")
    expect(closeDemand).toHaveBeenCalledWith("demand")
    expect(quota.close).toHaveBeenCalled()
    controller.dispose()
  })

  it("records a visible gap and never coerces the missing interval to zero", async () => {
    const session = {
      id: "capture-gap",
      append: jest.fn().mockResolvedValue(undefined),
      appendGap: jest.fn().mockResolvedValue(undefined),
    }
    const controller = new PerformanceCaptureController({
      getDb: () => ({ name: "target-db" }) as never,
      getScope: () => ({ accountId: "account-a", targetId: "target-a", routingGeneration: 4 }),
      getAccountId: () => "account-a",
      loadKey: async () => new Uint8Array(32),
      createQuota: () => ({ close: jest.fn() }) as never,
      coordinator: () => ({ start: async () => session, stop: jest.fn() }) as never,
      now: Date.now,
    })
    await controller.start({ sourceKind: "renderer", cadenceMs: 1000 })
    rendererListeners.forEach((listener) => listener(frame(1)))
    rendererListeners.forEach((listener) => listener(frame(3)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(session.appendGap).toHaveBeenCalledWith(
      expect.objectContaining({ sequenceStart: 2, sequenceEnd: 2, recoverable: false })
    )
    expect(session.append).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it("merges 1 s source frames into 2 s intervals without losing a spike (audit F02)", async () => {
    const session = {
      id: "capture-merge",
      append: jest.fn().mockResolvedValue(undefined),
      appendGap: jest.fn().mockResolvedValue(undefined),
    }
    const { controller } = recordingController(session)
    await controller.start({ sourceKind: "renderer", cadenceMs: 2000 })
    ;[1, 10, 1, 10, 1].forEach((count, index) => emitRenderer(longTasks(index + 1, count)))
    await controller.stop()

    const written = session.append.mock.calls.map(([item]) => item as PerfFrame)
    expect(written.map((item) => item.observations?.["renderer.long-task.max.ms"])).toEqual([
      100, 100, 10,
    ])
    expect(written.map((item) => [item.sourceFrameCount, item.missedTicks])).toEqual([
      [2, 0],
      [2, 0],
      [1, 1],
    ])
    expect(session.appendGap).not.toHaveBeenCalled()
    controller.dispose()
  })

  it("writes the window before a sequence gap, then the gap, then the next frame", async () => {
    const order: string[] = []
    const session = {
      id: "capture-gap-order",
      append: jest.fn(async (item: PerfFrame) => {
        order.push(`frame:${item.sequence}`)
      }),
      appendGap: jest.fn(async (gap: { sequenceStart: number }) => {
        order.push(`gap:${gap.sequenceStart}`)
      }),
    }
    const { controller } = recordingController(session)
    await controller.start({ sourceKind: "renderer", cadenceMs: 2000 })
    emitRenderer(longTasks(1, 1))
    emitRenderer(longTasks(4, 1))
    emitRenderer(longTasks(5, 1))
    await controller.stop()
    expect(order).toEqual(["frame:1", "gap:2", "frame:5"])
    controller.dispose()
  })

  it("keeps a frame accepted in the same turn as stop and closes only after it is written (audit F03)", async () => {
    let releaseWrite: () => void = () => undefined
    const session = {
      id: "capture-stop",
      append: jest.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseWrite = resolve
          })
      ),
      appendGap: jest.fn().mockResolvedValue(undefined),
    }
    const { controller, coordinator } = recordingController(session)
    await controller.start({ sourceKind: "renderer", cadenceMs: 1000 })
    emitRenderer(frame(1))
    const stopping = controller.stop()
    // A frame arriving after stop began is not recorded.
    emitRenderer(frame(2))
    await Promise.resolve()
    expect(session.append).toHaveBeenCalledTimes(1)
    expect(coordinator.stop).not.toHaveBeenCalled()
    releaseWrite()
    await stopping
    expect(coordinator.stop).toHaveBeenCalledWith("manual")
    expect(session.append).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it("publishes inactive state when the session ends automatically", async () => {
    const session = {
      id: "capture-auto-stop",
      append: jest.fn().mockResolvedValue(undefined),
      appendGap: jest.fn().mockResolvedValue(undefined),
    }
    let onDemandEnd: (() => void) | undefined
    let onStopped: (() => void) | undefined
    const coordinator = {
      start: jest.fn(async (options: { onDemandEnd?: () => void; onStopped?: () => void }) => {
        onDemandEnd = options.onDemandEnd
        onStopped = options.onStopped
        return session
      }),
      stop: jest.fn().mockResolvedValue(undefined),
    }
    const quota = { close: jest.fn() }
    const controller = new PerformanceCaptureController({
      getDb: () => ({ name: "target-db" }) as never,
      getScope: () => ({ accountId: "account-a", targetId: "target-a", routingGeneration: 4 }),
      getAccountId: () => "account-a",
      loadKey: async () => new Uint8Array(32),
      createQuota: () => quota as never,
      coordinator: () => coordinator as never,
      now: () => 123,
    })

    await controller.start({ sourceKind: "renderer", cadenceMs: 1000 })
    onDemandEnd?.()

    expect(controller.snapshot.active).toBe(false)
    expect(closeDemand).toHaveBeenCalledWith("demand")
    expect(quota.close).not.toHaveBeenCalled()
    await expect(controller.start({ sourceKind: "renderer", cadenceMs: 1000 })).rejects.toThrow(
      "already-active"
    )
    onStopped?.()
    expect(quota.close).toHaveBeenCalled()
    await expect(controller.start({ sourceKind: "renderer", cadenceMs: 1000 })).resolves.toBe(
      "capture-auto-stop"
    )
    controller.dispose()
  })

  it("drops duplicate sequences and keeps the final partial frame on auto-stop via onBeforeStop (audit UI21/UI22)", async () => {
    const append = jest.fn<Promise<void>, [PerfFrame]>(async () => undefined)
    const appendGap = jest.fn(async () => undefined)
    let onBeforeStop: (() => Promise<void> | void) | undefined
    const session = { id: "capture-ui21-22", append, appendGap }
    const coordinator = {
      start: jest.fn(async (options: { onBeforeStop?: () => Promise<void> | void }) => {
        onBeforeStop = options.onBeforeStop
        return session
      }),
      stop: jest.fn(async () => {
        await onBeforeStop?.()
      }),
    }
    const controller = new PerformanceCaptureController({
      getDb: () => ({ name: "target-db" }) as never,
      getScope: () => ({ accountId: "account-a", targetId: "target-a", routingGeneration: 4 }),
      getAccountId: () => "account-a",
      loadKey: async () => new Uint8Array(32),
      createQuota: () => ({ close: jest.fn() }) as never,
      coordinator: () => coordinator as never,
      now: () => 123,
    })

    // 2 s capture cadence over 1 s source frames.
    await controller.start({ sourceKind: "renderer", cadenceMs: 2000 })
    emitRenderer(frame(2))
    emitRenderer(frame(2)) // duplicate must be dropped (UI21)
    emitRenderer(frame(3)) // closes first 2 s window [2, 3]
    emitRenderer(frame(3)) // duplicate must be dropped (UI21)
    emitRenderer(frame(4)) // partial second window [4]

    // Auto-stop (duration-limit / target-switched) calls coordinator.stop → onBeforeStop.
    await coordinator.stop()
    expect(append).toHaveBeenCalledTimes(2)
    expect(append.mock.calls[0]?.[0]?.sequence).toBe(3)
    expect(append.mock.calls[1]?.[0]?.sequence).toBe(4)
    expect(appendGap).not.toHaveBeenCalled()
    controller.dispose()
  })
})
