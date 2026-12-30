import {
  getSettledRuntimeTargetRevision,
  runRuntimeTargetTransition,
  subscribeRuntimeTargetTransitions,
  registerRuntimeTargetCleanup,
  registerRuntimeTargetTransitionParticipant,
  registerRuntimeTargetSubscriptionStopper,
  runRuntimeTargetTransitionPhase,
  stopRuntimeTargetSubscriptions,
} from "./runtime-target-lifecycle"

it("publishes only the final owner when rebind and rollback overlap", async () => {
  const start = getSettledRuntimeTargetRevision()!
  const owners: (number | null)[] = []
  const dispose = subscribeRuntimeTargetTransitions(() =>
    owners.push(getSettledRuntimeTargetRevision())
  )
  const gate = Promise.withResolvers<void>()
  try {
    const transition = runRuntimeTargetTransition(async () => {
      await runRuntimeTargetTransition(async () => {
        expect(getSettledRuntimeTargetRevision()).toBeNull()
      })
      await gate.promise
      return "active"
    })
    const failure = new Error("could not bind")
    await expect(
      runRuntimeTargetTransition(async () => {
        throw failure
      })
    ).rejects.toBe(failure)
    expect(owners).toEqual([null])
    gate.resolve()
    await expect(transition).resolves.toBe("active")
    expect(owners).toEqual([null, start + 1])
  } finally {
    gate.resolve()
    dispose()
  }
})

it("tracks direct changes and hides intermediate routes during a transition", async () => {
  const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
    await import("./runtime-target-context")
  const revisions: (number | null)[] = []
  const dispose = subscribeRuntimeTargetTransitions(() =>
    revisions.push(getSettledRuntimeTargetRevision())
  )
  try {
    const start = getSettledRuntimeTargetRevision()!
    setActiveRuntimeTargetContext("acct_first", "host-a")
    const first = getSettledRuntimeTargetRevision()!
    expect(first).toBeGreaterThan(start)
    await runRuntimeTargetTransition(async () => {
      setActiveRuntimeTargetContext("acct_first", "host-b")
      setActiveRuntimeTargetContext("acct_first", "host-a")
    })
    const rebound = getSettledRuntimeTargetRevision()!
    expect(rebound).toBeGreaterThan(first)
    expect(revisions).toEqual([first, null, rebound])
    dispose()
    clearActiveRuntimeTargetContext()
    expect(revisions).toHaveLength(3)
  } finally {
    dispose()
    clearActiveRuntimeTargetContext()
  }
})

it("releases independent runtime owners alongside the Companion subscription slot", async () => {
  const evalCleanup = jest.fn()
  const otherCleanup = jest.fn()
  const companion = jest.fn()
  registerRuntimeTargetCleanup(evalCleanup)
  const unregister = registerRuntimeTargetCleanup(otherCleanup)
  registerRuntimeTargetSubscriptionStopper(companion)
  unregister()
  await stopRuntimeTargetSubscriptions()
  await stopRuntimeTargetSubscriptions()
  expect(evalCleanup).toHaveBeenCalledTimes(1)
  expect(companion).toHaveBeenCalledTimes(1)
  expect(otherCleanup).not.toHaveBeenCalled()
})

it("awaits every owner even if one cleanup fails, and propagates the failure", async () => {
  const failure = new Error("cleanup failed")
  const released: string[] = []
  registerRuntimeTargetCleanup(() => {
    throw failure
  })
  registerRuntimeTargetCleanup(async () => {
    released.push("eval")
  })
  registerRuntimeTargetSubscriptionStopper(async () => {
    released.push("companion")
  })
  await expect(stopRuntimeTargetSubscriptions()).rejects.toBe(failure)
  expect(released.sort()).toEqual(["companion", "eval"])
  await expect(stopRuntimeTargetSubscriptions()).resolves.toBeUndefined()
})

it("does not discard an owner registered while the previous scope is releasing", async () => {
  const nextCleanup = jest.fn()
  registerRuntimeTargetCleanup(() => {
    registerRuntimeTargetCleanup(nextCleanup)
  })
  await stopRuntimeTargetSubscriptions()
  expect(nextCleanup).not.toHaveBeenCalled()
  await stopRuntimeTargetSubscriptions()
  expect(nextCleanup).toHaveBeenCalledTimes(1)
})

afterEach(async () => {
  await stopRuntimeTargetSubscriptions()
})

it("stops the active target subscriptions exactly once", async () => {
  const stop = jest.fn()
  registerRuntimeTargetSubscriptionStopper(stop)

  await stopRuntimeTargetSubscriptions()
  await stopRuntimeTargetSubscriptions()

  expect(stop).toHaveBeenCalledTimes(1)
})

it("does not let an old unregister callback remove a newer stopper", async () => {
  const stopOld = jest.fn()
  const stopCurrent = jest.fn()
  const unregisterOld = registerRuntimeTargetSubscriptionStopper(stopOld)
  registerRuntimeTargetSubscriptionStopper(stopCurrent)

  unregisterOld()
  await stopRuntimeTargetSubscriptions()

  expect(stopOld).not.toHaveBeenCalled()
  expect(stopCurrent).toHaveBeenCalledTimes(1)
})

it("leaves the next owner's subscriptions alone if the account changes between participants", async () => {
  const stop = jest.fn()
  const next = jest.fn()
  let valid = true
  const detach = registerRuntimeTargetSubscriptionStopper(stop)
  const disposeFirst = registerRuntimeTargetTransitionParticipant({
    id: "first-owner",
    phase: "release-subscriptions",
    priority: 1,
    run: async () => {
      valid = false
    },
  })
  const disposeNext = registerRuntimeTargetTransitionParticipant({
    id: "next-owner",
    phase: "release-subscriptions",
    priority: 2,
    run: next,
  })
  try {
    await expect(
      runRuntimeTargetTransitionPhase(
        "release-subscriptions",
        { accountId: "account-a", fromTargetId: "target-a", toTargetId: "target-b" },
        () => {
          if (!valid) throw new Error("profile changed")
        }
      )
    ).rejects.toThrow("profile changed")
    expect(next).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  } finally {
    disposeFirst()
    disposeNext()
    detach()
  }
})

it("runs composable participants in phase and priority order exactly once", async () => {
  const order: string[] = []
  const unregisterLate = registerRuntimeTargetTransitionParticipant({
    id: "late-capture",
    phase: "finalize-captures",
    priority: 20,
    run: async () => {
      order.push("capture-late")
    },
  })
  const unregisterEarly = registerRuntimeTargetTransitionParticipant({
    id: "early-capture",
    phase: "finalize-captures",
    priority: 10,
    run: async () => {
      order.push("capture-early")
    },
  })
  const unregisterRelease = registerRuntimeTargetTransitionParticipant({
    id: "release-perf",
    phase: "release-subscriptions",
    priority: 0,
    run: async () => {
      order.push("release")
    },
  })

  await runRuntimeTargetTransitionPhase("finalize-captures", {
    accountId: "account-a",
    fromTargetId: "target-a",
    toTargetId: "target-b",
  })
  await runRuntimeTargetTransitionPhase("release-subscriptions", {
    accountId: "account-a",
    fromTargetId: "target-a",
    toTargetId: "target-b",
  })

  expect(order).toEqual(["capture-early", "capture-late", "release"])
  unregisterLate()
  unregisterEarly()
  unregisterRelease()
})

it("keeps same-phase participants composable instead of replacing the previous one", async () => {
  const first = jest.fn()
  const second = jest.fn()
  const unregisterFirst = registerRuntimeTargetTransitionParticipant({
    id: "first",
    phase: "release-subscriptions",
    priority: 1,
    run: first,
  })
  const unregisterSecond = registerRuntimeTargetTransitionParticipant({
    id: "second",
    phase: "release-subscriptions",
    priority: 2,
    run: second,
  })

  await runRuntimeTargetTransitionPhase("release-subscriptions", {
    accountId: "account-a",
    fromTargetId: "target-a",
    toTargetId: "target-b",
  })

  expect(first).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledTimes(1)
  unregisterFirst()
  unregisterSecond()
})
