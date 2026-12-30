import { RustDaemonTimingDriver } from "./rust-daemon-driver"
import { armTask, disarmTask, listenTaskDue } from "../daemon-bridge"

jest.mock("../daemon-bridge", () => ({
  armTask: jest.fn().mockResolvedValue(17),
  disarmTask: jest.fn().mockResolvedValue(undefined),
  listenTaskDue: jest.fn(),
}))

const mockedArm = armTask as jest.MockedFunction<typeof armTask>
const mockedDisarm = disarmTask as jest.MockedFunction<typeof disarmTask>
const mockedListen = listenTaskDue as jest.MockedFunction<typeof listenTaskDue>

describe("RustDaemonTimingDriver", () => {
  let driver: RustDaemonTimingDriver
  let emit: (
    taskId: string,
    firedAtMs: number,
    scheduledForMs?: number,
    generation?: number
  ) => void
  const unlisten = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    mockedListen.mockImplementation(async (handler) => {
      emit = (taskId, firedAtMs, scheduledForMs = firedAtMs, generation = 17) =>
        handler({ taskId, firedAtMs, scheduledForMs, generation })
      return unlisten
    })
    driver = new RustDaemonTimingDriver()
  })

  it("T083 refuses foreign, cancelled and duplicate alarms", async () => {
    const due = jest.fn()
    driver.onDue(due)
    await driver.start()
    emit("foreign", 1200)
    await driver.arm("cancelled", 1200)
    await driver.disarm("cancelled")
    emit("cancelled", 1200)
    await driver.arm("current", 1200)
    emit("current", 1300, 1200)
    emit("current", 1301, 1200)
    expect(due.mock.calls).toEqual([["current", 1200]])
  })

  it.each([false, true])(
    "T083 waits for the native receipt before dispatch (stopped=%s)",
    async (stopped) => {
      const due = jest.fn()
      driver.onDue(due)
      await driver.start()
      let release!: (generation: number) => void
      const ack = new Promise<number>((resolve) => {
        release = resolve
      })
      mockedArm.mockReturnValueOnce(ack)
      const pending = driver.arm("pending", 1200)
      await Promise.resolve()
      await Promise.resolve()
      emit("pending", 1500, 1200, 9)
      emit("pending", 1500, 1200, 10)
      const before = due.mock.calls.length
      if (stopped) driver.stop()
      release(10)
      await pending
      expect(before).toBe(0)
      expect(due.mock.calls).toEqual(stopped ? [] : [["pending", 1200]])
    }
  )

  it("T086 re-arms the original slot if the wall clock rolls back in transit", async () => {
    const due = jest.fn()
    const now = jest.spyOn(Date, "now").mockReturnValue(1500)
    try {
      driver.onDue(due)
      await driver.start()
      mockedArm.mockResolvedValueOnce(42).mockResolvedValueOnce(43)
      await driver.arm("moving", 2000)
      emit("moving", 2001, 2000, 42)
      await Promise.resolve()
      await Promise.resolve()
      expect(due).not.toHaveBeenCalled()
      expect(mockedArm.mock.calls).toEqual([
        ["moving", 2000],
        ["moving", 2000],
      ])
      now.mockReturnValue(2000)
      emit("moving", 2000, 2000, 43)
      await driver.disarm("moving")
      expect(due.mock.calls).toEqual([["moving", 2000]])
    } finally {
      now.mockRestore()
      driver.stop()
    }
  })

  it.each(["lost", "stopped", "replaced"] as const)(
    "T086 a failed rollback registration reports only the still-current alarm (%s)",
    async (state) => {
      const due = jest.fn()
      const lost = jest.fn()
      const now = jest.spyOn(Date, "now").mockReturnValue(1000)
      try {
        driver.onDue(due)
        driver.onRestoreFailure(lost)
        await driver.start()
        await driver.arm("clock", 2000)
        let fail!: () => void
        mockedArm.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              fail = () => reject(new Error("native timer unavailable"))
            })
        )
        emit("clock", 2001, 2000)
        await Promise.resolve()
        await Promise.resolve()
        if (state === "stopped") driver.stop()
        const replaced = state === "replaced" ? driver.arm("clock", 3000) : undefined
        fail()
        await replaced
        if (replaced) await driver.disarm("clock")
        await driver.waitUntilDisarmed()
        expect(due).not.toHaveBeenCalled()
        expect(lost.mock.calls).toEqual(state === "lost" ? [["clock", 2000]] : [])
      } finally {
        driver.stop()
        now.mockRestore()
      }
    }
  )

  it("does not support leader election (single native authority)", () => {
    expect(driver.supportsLeaderElection).toBe(false)
  })

  it("arm pushes to the daemon and disarm removes", async () => {
    await driver.arm("task_1", 1700000000000)
    expect(mockedArm).toHaveBeenCalledWith("task_1", 1700000000000)
    await driver.disarm("task_1")
    expect(mockedDisarm).toHaveBeenCalledWith("task_1", 17)
  })

  it.each([1000, 2000])(
    "disarms only the old driver's generation after another driver arms %s",
    async (replacement) => {
      let acknowledgeFirst!: (generation: number) => void
      const first = new Promise<number>((resolve) => {
        acknowledgeFirst = resolve
      })
      let active: number | undefined
      mockedArm
        .mockImplementationOnce(async () => {
          active = 0
          return first
        })
        .mockImplementationOnce(async () => {
          active = 1
          return active
        })
      mockedDisarm.mockImplementationOnce(async (_taskId, generation) => {
        if (generation === undefined || generation === active) active = undefined
      })
      const pending = driver.arm("task_1", 1000)
      await Promise.resolve()
      await Promise.resolve()
      driver.stop()
      const fresh = new RustDaemonTimingDriver()
      await fresh.start()
      await fresh.arm("task_1", replacement)
      acknowledgeFirst(0)
      await pending
      await Promise.resolve()
      await Promise.resolve()
      expect(mockedDisarm).toHaveBeenCalledWith("task_1", 0)
      expect(active).toBe(1)
      await fresh.disarm("task_1")
      fresh.stop()
    }
  )

  it("serializes disarm behind an in-flight arm for the same task", async () => {
    let resolveArm!: (generation: number) => void
    mockedArm.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveArm = resolve
        })
    )

    const arm = driver.arm("task_1", 1700000000000)
    const disarm = driver.disarm("task_1")
    await Promise.resolve()
    await Promise.resolve()
    expect(mockedDisarm).not.toHaveBeenCalled()

    resolveArm(19)
    await Promise.all([arm, disarm])
    expect(mockedDisarm).toHaveBeenCalledWith("task_1", 19)
  })

  it("disarms every daemon entry when stopped", async () => {
    await driver.arm("task_1", 1700000000000)
    await driver.arm("task_2", 1700000001000)

    driver.stop()
    await Promise.resolve()
    await Promise.resolve()

    expect(mockedDisarm).toHaveBeenCalledWith("task_1", 17)
    expect(mockedDisarm).toHaveBeenCalledWith("task_2", 17)
  })

  it("reports the slot the daemon fired, not when it got to it", async () => {
    const due = jest.fn()
    driver.onDue(due)
    await driver.start()

    await driver.arm("task_1", 1700000000000)
    // The laptop slept through the slot; the daemon fires it two hours late.
    emit("task_1", 1700007200000, 1700000000000)

    expect(due).toHaveBeenCalledWith("task_1", 1700000000000)
  })

  it("keeps a re-arm that landed between the fire and the listener", async () => {
    const due = jest.fn()
    driver.onDue(due)
    await driver.start()

    await driver.arm("task_1", 1700000000000)
    await driver.arm("task_1", 1700000060000)
    emit("task_1", 1700000000050, 1700000000000)
    expect(due).not.toHaveBeenCalled()

    // The newer arm is still tracked, so stopping disarms it.
    driver.stop()
    await Promise.resolve()
    await Promise.resolve()
    expect(mockedDisarm).toHaveBeenCalledWith("task_1", 17)
  })

  it("retains a replacement when a previous generation fires for the same instant", async () => {
    const due = jest.fn()
    driver.onDue(due)
    await driver.start()
    mockedArm.mockResolvedValueOnce(17).mockResolvedValueOnce(18)
    await driver.arm("same", 5000)
    await driver.arm("same", 5000)
    emit("same", 5050, 5000, 17)
    expect(due).not.toHaveBeenCalled()
    driver.stop()
    await Promise.resolve()
    await Promise.resolve()
    expect(mockedDisarm).toHaveBeenCalledWith("same", 18)
  })

  it("start is idempotent and stop unlistens", async () => {
    await driver.start()
    await driver.start()
    expect(mockedListen).toHaveBeenCalledTimes(1)
    driver.stop()
    expect(unlisten).toHaveBeenCalled()
  })

  it("shares one listener registration across concurrent starts", async () => {
    await Promise.all([driver.start(), driver.start()])
    expect(mockedListen).toHaveBeenCalledTimes(1)
  })

  it("cancels a listener that finishes starting after stop", async () => {
    const due = jest.fn()
    let resolveListen!: (stop: () => void) => void
    mockedListen.mockImplementationOnce(
      (handler) =>
        new Promise((resolve) => {
          emit = (taskId, firedAtMs, scheduledForMs = firedAtMs, generation = 17) =>
            handler({ taskId, firedAtMs, scheduledForMs, generation })
          resolveListen = resolve
        })
    )
    driver.onDue(due)

    const startPromise = driver.start()
    driver.stop()
    resolveListen(unlisten)
    await startPromise

    expect(unlisten).toHaveBeenCalledTimes(1)
    emit("stale-task", 1700000000099)
    expect(due).not.toHaveBeenCalled()
  })

  it("can start cleanly after an in-flight start was stopped", async () => {
    let resolveFirstListen!: (stop: () => void) => void
    mockedListen.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstListen = resolve
        })
    )

    const firstStart = driver.start()
    driver.stop()
    resolveFirstListen(unlisten)
    await firstStart
    await driver.start()

    expect(mockedListen).toHaveBeenCalledTimes(2)
  })

  it("restarts while the old listener is still being installed", async () => {
    const due = jest.fn()
    const staleUnlisten = jest.fn()
    let finish!: (stop: () => void) => void
    mockedListen.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    driver.onDue(due)
    const stale = driver.start()
    driver.stop()
    const fresh = driver.start()
    finish(staleUnlisten)
    await Promise.all([stale, fresh])
    expect(mockedListen).toHaveBeenCalledTimes(2)
    expect(staleUnlisten).toHaveBeenCalledTimes(1)
    expect(unlisten).not.toHaveBeenCalled()
    await driver.arm("active", 2_000)
    emit("active", 2_000)
    expect(due).toHaveBeenCalledWith("active", 2_000)
    driver.stop()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })
  it("reports a failed arm without retaining a phantom daemon entry", async () => {
    mockedArm.mockRejectedValueOnce(new Error("ipc down"))
    await expect(driver.arm("failed", 1700000000000)).rejects.toThrow("ipc down")
    driver.stop()
    expect(mockedDisarm).not.toHaveBeenCalled()
  })

  it("rejects an arm without a daemon receipt", async () => {
    mockedArm.mockResolvedValueOnce(undefined)
    await expect(driver.arm("unavailable", 1000)).rejects.toThrow()
    await driver.disarm("unavailable")
    expect(mockedDisarm).not.toHaveBeenCalled()
  })

  it("drops a superseded queued arm before sending it to the daemon", async () => {
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const pending = new Promise<void>((resolve) => {
      entered = resolve
    })
    mockedArm
      .mockImplementationOnce(async () => {
        entered()
        await blocked
        return 1
      })
      .mockResolvedValueOnce(2)
    const fresh = new RustDaemonTimingDriver()
    await driver.start()
    const first = driver.arm("shared", 1000)
    await pending
    const queued = driver.arm("shared", 1500)
    driver.stop()
    try {
      await fresh.start()
      await fresh.arm("shared", 2000)
      release()
      await Promise.allSettled([first, queued])
      await driver.disarm("shared")
      expect(mockedArm.mock.calls).toEqual([
        ["shared", 1000],
        ["shared", 2000],
      ])
      expect(mockedDisarm).toHaveBeenCalledWith("shared", 1)
      expect(mockedDisarm).not.toHaveBeenCalledWith("shared", 2)
    } finally {
      release()
      fresh.stop()
    }
  })

  it("consumes an event raised before its pending arm receipt arrives", async () => {
    await driver.start()
    mockedArm.mockImplementationOnce(async (taskId, at) => {
      emit(taskId, at, at, 29)
      return 29
    })
    await driver.arm("due", 1000)
    await driver.disarm("due")
    expect(mockedDisarm).not.toHaveBeenCalled()
  })

  it("keeps the last acknowledged generation cancellable after a failed replacement", async () => {
    await driver.arm("retry", 1000)
    mockedArm.mockRejectedValueOnce(new Error("invalid time"))
    const replacement = driver.arm("retry", 2000)
    const disarm = driver.disarm("retry")
    await expect(replacement).rejects.toThrow("invalid time")
    await disarm
    expect(mockedDisarm).toHaveBeenCalledWith("retry", 17)
  })

  it("allows retrying a failed cancellation on the same generation", async () => {
    await driver.arm("retry", 1000)
    mockedDisarm.mockRejectedValueOnce(new Error("ipc down"))
    await expect(driver.disarm("retry")).rejects.toThrow("ipc down")
    await driver.disarm("retry")
    expect(mockedDisarm).toHaveBeenCalledTimes(2)
    expect(mockedDisarm).toHaveBeenLastCalledWith("retry", 17)
  })

  it("T083 waits for native cancellation after stop, including a pending arm", async () => {
    await driver.start()
    let acknowledge!: (generation: number) => void
    let cancel!: () => void
    const armed = new Promise<number>((resolve) => {
      acknowledge = resolve
    })
    const released = new Promise<void>((resolve) => {
      cancel = resolve
    })
    mockedArm.mockReturnValueOnce(armed)
    mockedDisarm.mockReturnValueOnce(released)
    const work = driver.arm("closing", 1000)
    await Promise.resolve()
    await Promise.resolve()
    expect(mockedArm).toHaveBeenCalledWith("closing", 1000)
    driver.stop()
    const done = jest.fn()
    const stopped = driver.waitUntilDisarmed().then(done)
    acknowledge(94)
    await work
    await Promise.resolve()
    await Promise.resolve()
    expect(done).not.toHaveBeenCalled()
    cancel()
    await stopped
    expect(done).toHaveBeenCalledTimes(1)
    expect(mockedDisarm).toHaveBeenCalledWith("closing", 94)
  })

  it("T083 reports unconfirmed cleanup and retains the generation for another attempt", async () => {
    await driver.start()
    await driver.arm("restore", 1234)
    expect(driver.alarmGeneration("restore")).toBe(17)
    mockedDisarm.mockRejectedValueOnce(new Error("offline"))
    driver.stop()
    await expect(driver.waitUntilDisarmed()).rejects.toThrow()
    expect(driver.alarmGeneration("restore")).toBe(17)
    await driver.disarm("restore")
    await driver.waitUntilDisarmed()
    expect(driver.alarmGeneration("restore")).toBeUndefined()
    expect(mockedDisarm.mock.calls).toEqual([
      ["restore", 17],
      ["restore", 17],
    ])
  })

  it("can retry native subscription after a visible initialization failure", async () => {
    mockedListen.mockRejectedValueOnce(new Error("no event api"))
    await expect(driver.start()).rejects.toThrow("no event api")
    await driver.start()
    expect(mockedListen).toHaveBeenCalledTimes(2)
    driver.stop()
  })

  it("retains a successful same-time replacement after the earlier arm fails", async () => {
    let rejectFirst!: (error: Error) => void
    let started!: () => void
    const pending = new Promise<void>((resolve) => {
      started = resolve
    })
    mockedArm.mockImplementationOnce(
      () =>
        new Promise<number>((_, reject) => {
          rejectFirst = reject
          started()
        })
    )
    const first = driver.arm("same-slot", 1700000000000)
    await pending
    const second = driver.arm("same-slot", 1700000000000)
    const rejected = expect(first).rejects.toThrow("first arm failed")
    rejectFirst(new Error("first arm failed"))
    await rejected
    await second
    driver.stop()
    await Promise.resolve()
    await Promise.resolve()
    expect(mockedDisarm).toHaveBeenCalledWith("same-slot", 17)
  })
})
