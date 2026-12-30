import {
  registerMobileHostBindingController,
  restartMobileHostBindings,
} from "./mobile-host-binding-lifecycle"

it("coalesces concurrent restarts into one ordered stop/start", async () => {
  const order: string[] = []
  let releaseStop: (() => void) | undefined
  const unregister = registerMobileHostBindingController({
    stop: async () => {
      order.push("stop")
      await new Promise<void>((resolve) => {
        releaseStop = resolve
      })
    },
    start: async () => {
      order.push("start")
    },
  })

  const first = restartMobileHostBindings()
  const second = restartMobileHostBindings()
  expect(second).toBe(first)
  expect(order).toEqual(["stop"])

  releaseStop?.()
  await Promise.all([first, second])
  expect(order).toEqual(["stop", "start"])
  unregister()
})

it("coalesces queued mode changes without losing the latest selection during startup", async () => {
  const release = Promise.withResolvers<void>()
  const firstStarted = Promise.withResolvers<void>()
  const start = jest.fn(async () => {
    firstStarted.resolve()
    await release.promise
  })
  const stop = jest.fn(async () => undefined)
  const unsubscribe = registerMobileHostBindingController({ start, stop })
  try {
    const initial = restartMobileHostBindings()
    await firstStarted.promise
    const accountId = "acct_phone"
    const next = restartMobileHostBindings({ accountId, mode: "paired" })
    const latest = restartMobileHostBindings({ accountId, mode: "standalone" })
    expect(next).toBe(latest)
    expect(next).not.toBe(initial)
    expect(restartMobileHostBindings()).toBe(latest)
    release.resolve()
    await Promise.all([initial, latest])
    expect(start).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledTimes(2)
    expect(start).toHaveBeenLastCalledWith({ accountId, mode: "standalone" })
  } finally {
    release.resolve()
    unsubscribe()
  }
})

it("does not start a controller that was unregistered during teardown", async () => {
  let releaseStop: (() => void) | undefined
  const start = jest.fn().mockResolvedValue(undefined)
  const unregister = registerMobileHostBindingController({
    stop: () =>
      new Promise<void>((resolve) => {
        releaseStop = resolve
      }),
    start,
  })

  const restarting = restartMobileHostBindings()
  unregister()
  releaseStop?.()
  await restarting

  expect(start).not.toHaveBeenCalled()
})

it("gives a controller registered during another Host's restart its own start", async () => {
  let releaseOldStop: (() => void) | undefined
  const oldStart = jest.fn().mockResolvedValue(undefined)
  const unregisterOld = registerMobileHostBindingController({
    stop: () =>
      new Promise<void>((resolve) => {
        releaseOldStop = resolve
      }),
    start: oldStart,
  })
  const oldRestart = restartMobileHostBindings()

  // The provider remounts for Host B while Host A is still tearing down.
  unregisterOld()
  const newStop = jest.fn().mockResolvedValue(undefined)
  const newStart = jest.fn().mockResolvedValue(undefined)
  const unregisterNew = registerMobileHostBindingController({ stop: newStop, start: newStart })
  const newRestart = restartMobileHostBindings()
  expect(newRestart).not.toBe(oldRestart)
  expect(newStart).not.toHaveBeenCalled()

  releaseOldStop?.()
  await Promise.all([oldRestart, newRestart])
  expect(oldStart).not.toHaveBeenCalled()
  expect(newStop).toHaveBeenCalledTimes(1)
  expect(newStart).toHaveBeenCalledTimes(1)
  unregisterNew()
})

it("still restarts the new controller when the old restart failed", async () => {
  const unregisterOld = registerMobileHostBindingController({
    stop: () => Promise.reject(new Error("old teardown failed")),
    start: jest.fn().mockResolvedValue(undefined),
  })
  const oldRestart = restartMobileHostBindings()
  unregisterOld()
  const newStart = jest.fn().mockResolvedValue(undefined)
  const unregisterNew = registerMobileHostBindingController({
    stop: jest.fn().mockResolvedValue(undefined),
    start: newStart,
  })
  const newRestart = restartMobileHostBindings()

  await expect(oldRestart).rejects.toThrow("old teardown failed")
  await newRestart
  expect(newStart).toHaveBeenCalledTimes(1)
  unregisterNew()
})
