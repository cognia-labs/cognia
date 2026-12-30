import { GithubPausedError } from "@/lib/github/rate-limit"
import type { GithubDeliveryCatchUp, IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  reconcileGithubAppDeliveries,
  type GithubDeliveryRecoveryDependencies,
} from "./github-delivery-recovery"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const START = Date.parse("2026-12-20T00:00:00Z")

interface Attempt {
  id: number
  guid: string
  status_code: number
  delivered_at: string
  redelivery: boolean
  installation_id: number | null
}

/** One App's delivery log, paged by cursor the way GitHub pages it. */
class FakeApp {
  attempts: Attempt[] = []
  pages: Array<string | null> = []
  posts: string[] = []
  /** How GitHub answers the next requests, before it does its normal work. */
  answers: Array<{ status: number; headers?: Record<string, string> } | undefined> = []
  constructor(readonly clock: { now: number }) {}

  add(guid: string, status: number, over: Partial<Attempt> = {}): Attempt {
    const attempt = {
      id: this.attempts.length + 1,
      guid,
      status_code: status,
      delivered_at: new Date(this.clock.now).toISOString(),
      redelivery: this.attempts.some((entry) => entry.guid === guid),
      installation_id: 42,
      ...over,
    }
    this.attempts.push(attempt)
    return attempt
  }

  request = async (_session: string, path: string, init?: { method?: string }) => {
    const answer = this.answers.shift()
    const url = new URL(path, "https://api.github.com")
    if (init?.method === "POST") this.posts.push(url.pathname.split("/")[4])
    else this.pages.push(url.searchParams.get("cursor"))
    if (answer) return { headers: {}, data: {}, ...answer }
    if (init?.method === "POST") return { status: 202, headers: {}, data: {} }
    const size = Number(url.searchParams.get("per_page"))
    const log = [...this.attempts].reverse()
    const cursor = url.searchParams.get("cursor")
    const from = cursor ? log.findIndex((entry) => `c${entry.id}` === cursor) : 0
    const next = log[from + size]
    return {
      status: 200,
      headers: next
        ? {
            link: `<https://api.github.com/app/hook/deliveries?per_page=${size}&cursor=c${next.id}>; rel="next"`,
          }
        : ({} as Record<string, string>),
      data: log.slice(from, from + size),
    }
  }
}

function account(over: Partial<IntegrationAccountRow> = {}): IntegrationAccountRow {
  return {
    id: "a42",
    pluginId: "github-delivery",
    integrationId: "github",
    providerId: "github-app",
    authSessionId: "s42",
    remoteAccountId: "42",
    label: "GitHub",
    enabled: true,
    health: "degraded",
    status: { health: "degraded", code: "installation_suspended", checkedAt: "x" },
    ingressEndpoint: { enabled: true } as IntegrationAccountRow["ingressEndpoint"],
    createdAt: new Date(START - DAY).toISOString(),
    updatedAt: new Date(START).toISOString(),
    ...over,
  }
}

function setup(accounts = [account()]) {
  const clock = { now: START }
  const app = new FakeApp(clock)
  const apps: Record<string, FakeApp> = { app }
  const audit = jest.fn(async () => undefined)
  const deps: GithubDeliveryRecoveryDependencies = {
    listAccounts: async () => accounts,
    appKey: async (session) => (session.startsWith("other") ? "other" : "app"),
    request: ((session: string, path: string, init?: { method?: string }) =>
      apps[session.startsWith("other") ? "other" : "app"].request(
        session,
        path,
        init
      )) as GithubDeliveryRecoveryDependencies["request"],
    save: async (ids, progress) => {
      for (const row of accounts) if (ids.includes(row.id)) row.deliveryCatchUp = progress
    },
    appendAudit: audit as GithubDeliveryRecoveryDependencies["appendAudit"],
    now: () => clock.now,
  }
  const pass = async (later = 15 * MINUTE) => {
    await reconcileGithubAppDeliveries(deps)
    clock.now += later
    return accounts[0].deliveryCatchUp as GithubDeliveryCatchUp
  }
  return { app, apps, audit, clock, deps, pass, accounts }
}

describe("reconcileGithubAppDeliveries", () => {
  it("follows the cursor to a failure behind the first page, and then reads only what is new", async () => {
    const { app, pass } = setup()
    app.add("lost", 503)
    for (let index = 0; index < 100; index++) app.add(`ok${index}`, 200)
    const progress = await pass()
    expect(app.pages).toEqual([null, "c1"])
    expect(app.posts).toEqual(["1"])
    expect(progress).toMatchObject({ newestId: "101", unread: [] })
    await pass()
    expect(app.pages).toHaveLength(3)
  })

  it.each([
    ["the page budget ends", undefined],
    ["GitHub fails halfway", { status: 502 }],
  ])("goes on where it stopped when %s", async (_why, answer) => {
    const { app, pass } = setup()
    app.add("lost", 503)
    for (let index = 0; index < 2_100; index++) app.add(`ok${index}`, 200)
    if (answer) app.answers = [undefined, undefined, answer]
    const stopped = await pass()
    expect(app.posts).toEqual([])
    expect(stopped.newestId).toBe("2101")
    expect(stopped.unread).toEqual([{ cursor: answer ? "c1901" : "c101" }])
    let finished = await pass()
    while (finished.unread.length) finished = await pass()
    expect(app.posts).toEqual(["1"])
    expect(app.pages.length).toBeLessThan(26)
  })

  it("leaves the position alone when the first page cannot be read", async () => {
    const { app, pass } = setup()
    app.add("a", 200)
    await pass()
    app.add("lost", 503)
    app.answers = [{ status: 500 }]
    expect(await pass()).toMatchObject({ newestId: "1", unread: [], error: { status: 500 } })
    const recovered = await pass()
    expect(app.posts).toEqual(["2"])
    expect(recovered.error).toBeUndefined()
  })

  it("starts a stretch over when GitHub no longer knows its cursor", async () => {
    const { app, pass } = setup()
    app.add("lost", 503)
    for (let index = 0; index < 150; index++) app.add(`ok${index}`, 200)
    app.answers = [undefined, { status: 502 }]
    await pass()
    app.answers = [undefined, { status: 422 }]
    expect((await pass()).unread).toEqual([])
    expect(app.posts).toEqual(["1"])
  })

  it("asks for nothing once any attempt of the event succeeded, wherever it was read", async () => {
    const { app, pass } = setup()
    app.add("event", 503)
    app.add("event", 503)
    for (let index = 0; index < 2_100; index++) app.add(`ok${index}`, 200)
    app.add("event", 200)
    // The success is read in the first pass, the failures only in the second.
    expect((await pass()).settledGuids).toEqual(["event"])
    const progress = await pass()
    expect(app.posts).toEqual([])
    expect(progress).toMatchObject({ missed: [], settledGuids: [], unread: [] })
  })

  it("counts an accepted request for nothing until a later attempt succeeded", async () => {
    const { app, audit, pass } = setup()
    app.add("event", 503)
    expect((await pass()).missed).toEqual([
      expect.objectContaining({ guid: "event", state: "requested", requests: 1 }),
    ])
    app.add("event", 503)
    expect((await pass(20 * MINUTE)).missed).toEqual([
      expect.objectContaining({ deliveryId: "2", state: "waiting", requests: 1 }),
    ])
    await pass()
    expect(app.posts).toEqual(["1", "2"])
    app.add("event", 200)
    expect((await pass()).missed).toEqual([])
    expect(audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "github.delivery.redelivery", outcome: "succeeded" })
    )
    await pass()
    expect(app.posts).toEqual(["1", "2"])
  })

  it("asks again when an accepted request led to no attempt", async () => {
    const { app, pass } = setup()
    app.add("event", 503)
    await pass()
    await pass()
    expect(app.posts).toEqual(["1"])
    await pass()
    expect(app.posts).toEqual(["1", "1"])
  })

  it("ends an event GitHub refuses to repeat, visibly, and forgets it later", async () => {
    const { app, audit, pass } = setup()
    app.add("event", 503)
    app.answers = [undefined, { status: 404 }]
    expect((await pass()).missed).toEqual([
      expect.objectContaining({ state: "gaveUp", gaveUpBecause: "refused" }),
    ])
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "failed" }))
    await pass(8 * DAY)
    expect(app.posts).toEqual(["1"])
    expect((await pass()).missed).toEqual([])
  })

  it("gives an event up after five requests, and one GitHub no longer keeps", async () => {
    const { app, clock, pass } = setup()
    const first = app.add("failing", 503)
    let progress = await pass(0)
    for (let round = 0; round < 12 && progress.missed[0].state !== "gaveUp"; round++) {
      if (progress.missed[0].state === "requested") app.add("failing", 503)
      else clock.now = Date.parse(progress.missed[0].dueAt!)
      progress = await pass(0)
    }
    expect(app.posts).toHaveLength(5)
    expect(progress.missed[0]).toMatchObject({
      gaveUpBecause: "stillFailing",
      firstTriedAt: first.delivered_at,
    })

    const old = setup()
    old.app.add("old", 503)
    old.app.answers = [undefined, { status: 500 }]
    await old.pass(3 * DAY)
    expect((await old.pass()).missed).toEqual([
      expect.objectContaining({ guid: "old", gaveUpBecause: "tooOld" }),
    ])
  })

  it.each([
    [429, { "retry-after": "1800" }, 30 * MINUTE],
    [
      403,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((START + HOUR) / 1000) },
      HOUR,
    ],
    [429, {}, MINUTE],
  ])("waits as long as GitHub asks after %s %j", async (status, headers, wait) => {
    const { app, clock, pass } = setup()
    app.add("event", 503)
    app.answers = [undefined, { status, headers }]
    const paused = await pass(wait - 1)
    expect(paused).toMatchObject({
      pausedUntil: new Date(START + wait).toISOString(),
      missed: [{ state: "waiting", requests: 0 }],
    })
    await pass(1)
    expect(app.pages).toHaveLength(1)
    clock.now = START + wait
    const resumed = await pass()
    expect(app.posts).toEqual(["1", "1"])
    expect(resumed.pausedUntil).toBeUndefined()
  })

  it("asks nothing before a wait is over that another request was told about", async () => {
    const { app, deps, pass } = setup()
    app.add("event", 503)
    const { request } = deps
    deps.request = async () => {
      throw new GithubPausedError(START + HOUR, START)
    }
    expect((await pass()).pausedUntil).toBe(new Date(START + HOUR).toISOString())
    deps.request = request
    await pass(HOUR)
    expect(app.pages).toEqual([])
    expect((await pass()).pausedUntil).toBeUndefined()
  })

  it("keeps one record per App on each of its accounts, and nothing on their health", async () => {
    const second = account({ id: "a43", authSessionId: "s43", remoteAccountId: "43" })
    const { app, accounts, pass } = setup([account(), second])
    app.add("for 42", 503)
    app.add("for 43", 503, { installation_id: 43 })
    app.add("for nobody here", 503, { installation_id: 99 })
    await pass()
    expect(app.pages).toHaveLength(1)
    expect(app.posts.sort()).toEqual(["1", "2"])
    expect(accounts[1].deliveryCatchUp).toEqual(accounts[0].deliveryCatchUp)
    expect(accounts[0]).toMatchObject({
      health: "degraded",
      status: { code: "installation_suspended" },
    })
  })

  it("does not reach back before the App was added here", async () => {
    const { app, clock, pass } = setup([account({ createdAt: new Date(START).toISOString() })])
    clock.now = START - HOUR
    app.add("before", 503)
    clock.now = START + HOUR
    app.add("after", 503)
    await pass()
    expect(app.posts).toEqual(["2"])
  })

  it("leaves alone tokens, paused accounts and Apps that report elsewhere", async () => {
    const { app, accounts, pass } = setup([
      account({ providerId: "github-pat" }),
      account({ id: "b", enabled: false }),
      account({ id: "c", ingressEndpoint: undefined }),
    ])
    await pass()
    expect(app.pages).toEqual([])
    expect(accounts.every((row) => row.deliveryCatchUp === undefined)).toBe(true)
  })

  it("does not let one App wait for another, nor two passes work on the same one", async () => {
    const slow = account({ id: "slow", authSessionId: "other" })
    const { app, apps, deps, accounts } = setup([slow, account()])
    apps.other = new FakeApp({ now: START })
    let answer: () => void = () => {}
    apps.other.request = jest.fn(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ status: 200, headers: {}, data: [] })
        })
    )
    app.add("event", 503)
    const passes = [reconcileGithubAppDeliveries(deps)]
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(accounts[1].deliveryCatchUp?.missed).toHaveLength(1)
    passes.push(reconcileGithubAppDeliveries(deps))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(apps.other.request).toHaveBeenCalledTimes(1)
    answer()
    await Promise.all(passes)
  })
})
