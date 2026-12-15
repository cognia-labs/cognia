import {
  ONLINE_EVAL_DRAIN_BATCH,
  ONLINE_EVAL_DRAIN_INTERVAL_MS,
  startOnlineEvalScheduler,
  getOnlineEvalThroughput,
} from "./scheduler"

const emptyResult = {
  claimed: 0,
  claimMs: 0,
  maxQueueWaitMs: 0,
  evaluated: 0,
  processed: 0,
  measured: 0,
  partialFailures: 0,
  deferred: 0,
  skipped: 0,
  failed: 0,
  observations: 0,
  judgeDecisions: {},
  judge: { selected: 0, dispatched: 0, completed: 0, bookedUsd: 0, observations: 0 },
}

function harness(overrides: Record<string, unknown> = {}) {
  let tick: (() => void) | undefined
  const drain = jest.fn(async () => emptyResult)
  const refreshPolicies = jest.fn(async () => 1)
  const clearIntervalFn = jest.fn()
  const deps = {
    refreshPolicies,
    drain,
    setIntervalFn: ((fn: () => void) => {
      tick = fn
      return 1 as unknown as ReturnType<typeof setInterval>
    }) as unknown as typeof setInterval,
    clearIntervalFn: clearIntervalFn as unknown as typeof clearInterval,
    ...overrides,
  }
  return { deps, drain, refreshPolicies, clearIntervalFn, fire: () => tick?.() }
}

describe("startOnlineEvalScheduler", () => {
  it("uses browser timers without binding them to the dependency object", async () => {
    const { deps } = harness({
      setIntervalFn: function (this: unknown) {
        if (this !== undefined) throw new TypeError("Illegal invocation")
        return 7 as unknown as ReturnType<typeof setInterval>
      } as unknown as typeof setInterval,
    })

    await expect(startOnlineEvalScheduler(deps)).resolves.toBeInstanceOf(Function)
  })

  it("drains once at boot so work stranded by a previous session is picked up", async () => {
    // A row left `queued` by a closed session can never be pruned, because the
    // sweep only reaches settled rows.
    const { deps, drain } = harness()
    await startOnlineEvalScheduler(deps)
    expect(drain).toHaveBeenCalledWith(ONLINE_EVAL_DRAIN_BATCH)
  })

  it("settles stale work even after the last policy is disabled", async () => {
    const { deps, drain } = harness({ refreshPolicies: async () => 0 })
    await startOnlineEvalScheduler(deps)
    expect(drain).toHaveBeenCalledTimes(1)
  })

  it("refreshes the cache on every tick, so a policy added later takes effect", async () => {
    // Refreshing only at boot would mean a policy the user just created does
    // nothing until the next reload.
    const { deps, refreshPolicies, fire } = harness()
    await startOnlineEvalScheduler(deps)
    expect(refreshPolicies).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    fire()
    await Promise.resolve()
    await Promise.resolve()
    expect(refreshPolicies).toHaveBeenCalledTimes(2)
  })

  it("survives a failing drain rather than taking the app down", async () => {
    const { deps, fire } = harness({
      drain: jest.fn(async () => {
        throw new Error("dexie closed")
      }),
    })
    await expect(startOnlineEvalScheduler(deps)).resolves.toBeInstanceOf(Function)
    expect(() => fire()).not.toThrow()
  })

  it("returns a working unsubscribe", async () => {
    const { deps, clearIntervalFn } = harness()
    const unsubscribe = await startOnlineEvalScheduler(deps)
    unsubscribe()
    expect(clearIntervalFn).toHaveBeenCalled()
  })

  it("uses a slow interval — this is a background signal, not a live view", () => {
    expect(ONLINE_EVAL_DRAIN_INTERVAL_MS).toBeGreaterThanOrEqual(30_000)
  })
})

it("drains a 55-row burst and 30 new rows per tick without carrying backlog", async () => {
  let queue = 55
  let calls = 0
  const { deps, fire } = harness({
    drain: async (limit: number) => {
      calls++
      const claimed = Math.min(queue, limit)
      queue -= claimed
      return { ...emptyResult, claimed, evaluated: claimed, processed: claimed }
    },
  })
  const stop = await startOnlineEvalScheduler(deps)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(queue).toBe(0)
  for (let i = 0; i < 4; i++) {
    queue += 30
    fire()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(queue).toBe(0)
  }
  expect(calls).toBe(11)
  expect(getOnlineEvalThroughput()).toMatchObject({ completed: 175, retries: 0 })
  stop()
})

it("hands back teardown before a slow judge completes and never overlaps two sweeps", async () => {
  let release: () => void = () => {}
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  const drain = jest.fn(async () => {
    await wait
    return emptyResult
  })
  const { deps, fire } = harness({ drain })
  const started = startOnlineEvalScheduler(deps)
  const stop = await Promise.race([
    started,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 20)),
  ])
  fire()
  release()
  expect(stop).toBeInstanceOf(Function)
  expect(drain).toHaveBeenCalledTimes(1)
  stop?.()
})

it("does not spend the queue claim budget waiting for slow judges", async () => {
  let clock = 0,
    backlog = 55
  const now = jest.spyOn(performance, "now").mockImplementation(() => clock)
  const { deps, fire } = harness({
    drain: async (limit: number) => {
      const claimed = Math.min(limit, backlog)
      backlog -= claimed
      clock += 600 * claimed
      return { ...emptyResult, claimed, processed: claimed, evaluated: claimed, claimMs: 1 }
    },
  })
  const stop = await startOnlineEvalScheduler(deps)
  try {
    for (let tick = 0; tick < 5; tick++) {
      if (tick) {
        backlog += 30
        fire()
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(backlog).toBe(0)
    }
  } finally {
    stop()
    now.mockRestore()
  }
})
