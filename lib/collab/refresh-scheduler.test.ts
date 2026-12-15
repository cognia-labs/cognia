import {
  COLLAB_REFRESH_INTERVAL_MS,
  COLLAB_REFRESH_MAX_BACKOFF_MS,
  collabRefreshDelay,
  collabRefreshInFlight,
  isCollabRefreshStale,
  getCollabRefreshState,
  installCollabRefreshScheduler,
  isCollabFeedLive,
  requestCollabRefresh,
  setCollabFeedLive,
} from "./refresh-scheduler"

describe("collaboration refresh scheduling", () => {
  it("deduplicates concurrent refreshes for one account", async () => {
    let resolve!: (value: never) => void
    const refresh = jest.fn(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const first = requestCollabRefresh("account-dedupe", refresh as never)
    const second = requestCollabRefresh("account-dedupe", refresh as never)
    expect(refresh).toHaveBeenCalledTimes(1)
    resolve({ status: "skipped", reason: "not-configured" } as never)
    await expect(Promise.all([first, second])).resolves.toHaveLength(2)
  })

  it("backs off exponentially and caps at fifteen minutes", () => {
    expect(collabRefreshDelay(0)).toBe(60_000)
    expect(collabRefreshDelay(2)).toBe(240_000)
    expect(collabRefreshDelay(20)).toBe(COLLAB_REFRESH_MAX_BACKOFF_MS)
  })
})

describe("the change feed and the timed poll (ADR-0206)", () => {
  function fakeWindow() {
    const listeners = new Map<string, () => void>()
    let pending: (() => void) | undefined
    return {
      fire: (name: string) => listeners.get(name)?.(),
      runTimer: () => {
        const fn = pending
        pending = undefined
        fn?.()
      },
      window: {
        addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
        removeEventListener: (name: string) => listeners.delete(name),
        setTimeout: (fn: () => void) => {
          pending = fn
          return 1
        },
        clearTimeout: () => {
          pending = undefined
        },
      } as never,
    }
  }
  const visible = {
    visibilityState: "visible",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as never

  it("tracks which profiles have a live feed", () => {
    setCollabFeedLive("acct-live", true)
    expect(isCollabFeedLive("acct-live")).toBe(true)
    setCollabFeedLive("acct-live", false)
    expect(isCollabFeedLive("acct-live")).toBe(false)
  })

  it("skips the timed refresh while the feed is live but still refreshes on focus", async () => {
    const refresh = jest.fn(async () => ({ status: "skipped", reason: "not-configured" }) as never)
    let live = true
    const win = fakeWindow()
    const stop = installCollabRefreshScheduler("acct-gated", {
      refresh,
      window: win.window,
      document: visible,
      feedLive: () => live,
    })
    win.runTimer()
    expect(refresh).not.toHaveBeenCalled()
    win.fire("focus")
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(1)
    live = false
    await new Promise((resolve) => setTimeout(resolve, 0))
    win.runTimer()
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(2)
    stop()
    expect(COLLAB_REFRESH_INTERVAL_MS).toBe(60_000)
  })

  it("exposes the refresh in flight so a later frame can wait it out", async () => {
    let resolve!: (value: never) => void
    const running = requestCollabRefresh(
      "acct-inflight",
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    expect(collabRefreshInFlight("acct-inflight")).toBeDefined()
    resolve({ status: "skipped", reason: "no-org" } as never)
    await running
    expect(collabRefreshInFlight("acct-inflight")).toBeUndefined()
  })
})

it("counts quiet failures, leaves skipped attempts neutral and resets after recovery", async () => {
  const account = "quiet-failure"
  for (let i = 0; i < 3; i++)
    await requestCollabRefresh(
      account,
      async () => null,
      () => 1
    )
  expect(getCollabRefreshState(account).failures).toBe(3)
  expect(isCollabRefreshStale(account, 2)).toBe(true)
  await requestCollabRefresh(account, async () => ({ status: "skipped", reason: "no-org" }))
  expect(getCollabRefreshState(account).failures).toBe(3)
  await requestCollabRefresh(
    account,
    async () => ({ status: "refreshed", orgId: "org", legs: ["issues"] }) as const as never,
    () => 3
  )
  expect(getCollabRefreshState(account)).toMatchObject({ failures: 0, lastSuccessAt: 3 })
  expect(isCollabRefreshStale(account, 4)).toBe(false)
  expect(isCollabRefreshStale(account, 4, { leg: "issues" })).toBe(false)
  expect(isCollabRefreshStale(account, 4, { workspaceId: "unread" })).toBe(true)
  expect(getCollabRefreshState(account, { leg: "activity" }).failures).toBe(3)
})

it("does not hide an offline refresh after only issues were initialized", async () => {
  const id = "only-issues"
  await requestCollabRefresh(
    id,
    async () => ({ status: "refreshed", orgId: "org", legs: ["issues"] }) as never
  )
  await requestCollabRefresh(id, async () => null)
  expect(isCollabRefreshStale(id, 0, { workspaceId: "first", orgId: "org" })).toBe(true)
  expect(getCollabRefreshState(id, { leg: "issues" }).failures).toBe(1)
  await requestCollabRefresh(
    id,
    async () =>
      ({
        status: "partial",
        orgId: "org",
        legs: ["workspaces", "issues"],
        failedLegs: ["issues"],
        rosters: { targeted: false, updated: ["first"], removed: [], failed: [] },
      }) as never
  )
  expect(isCollabRefreshStale(id, Date.now(), { workspaceId: "first" })).toBe(false)
  expect(getCollabRefreshState(id, { leg: "issues" }).failures).toBe(2)
  expect(getCollabRefreshState(id, { leg: "workspaces" }).failures).toBe(0)
})

it("tracks failed and recovered roster timestamps independently of issues and other rosters", async () => {
  const account = "rosters"
  const a = { orgId: "org", workspaceId: "a" }
  const b = { orgId: "org", workspaceId: "b" }
  const refresh = async (time: number, updated: string[], failed: string[], targeted = false) =>
    requestCollabRefresh(
      account,
      async () =>
        ({
          status: failed.length ? "partial" : "refreshed",
          orgId: "org",
          legs: ["workspaces"],
          rosters: { targeted, updated, failed, removed: [] },
        }) as never,
      () => time
    )
  await refresh(10, ["a", "b"], [])
  await refresh(20, ["a"], ["b"])
  expect(getCollabRefreshState(account)).toMatchObject({ failures: 1, lastSuccessAt: 10 })
  await requestCollabRefresh(
    account,
    async () => ({ status: "refreshed", orgId: "org", legs: ["issues"] }) as never,
    () => 25
  )
  expect(isCollabRefreshStale(account, 25, a)).toBe(false)
  expect(isCollabRefreshStale(account, 25, b)).toBe(true)
  expect(getCollabRefreshState(account, b).lastSuccessAt).toBe(10)
  await refresh(30, ["b"], [], true)
  expect(isCollabRefreshStale(account, 30, b)).toBe(false)
  expect(getCollabRefreshState(account, a).lastSuccessAt).toBe(20)
  expect(getCollabRefreshState(account, b).lastSuccessAt).toBe(30)
  expect(
    getCollabRefreshState(account, { orgId: "other", workspaceId: "b" }).lastSuccessAt
  ).toBeNull()
  expect(getCollabRefreshState(account, { leg: "issues" }).lastSuccessAt).toBe(25)
})
