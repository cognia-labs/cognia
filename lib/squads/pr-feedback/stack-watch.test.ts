import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import { getDb } from "@/lib/db/schema"
import { getTeamPrObservation, teamPrObservationId } from "@/lib/db/team-pr-observations"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { PrObservation } from "@/lib/github/pr-observe/types"
import { STACKED_DELIVERY_DEFAULTS } from "@/lib/stack/team-policy"
import { createDeliveryGraphService } from "../delivery/delivery-graph"
import type { TimerHandle } from "./observer"
import type { StackReworkDeps } from "./stack-rework"
import { StackPrWatch, watchPublishedStack, type StackPrWatchDeps } from "./stack-watch"

jest.setTimeout(30_000)
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const url = (n: number) => `https://github.com/acme/repo/pull/${n}`
const rowId = (n: number) => teamPrObservationId("run-1", url(n))

function observation(over: Partial<PrObservation> = {}): PrObservation {
  return {
    fetched: true,
    observedAt: 1,
    repo: "acme/repo",
    pr: {
      url: url(1),
      number: 1,
      state: "open",
      draft: false,
      merged: false,
      closed: false,
      sourceBranch: "a",
      targetBranch: "main",
      headSha: "sha-1",
      title: "A",
      additions: 1,
      deletions: 0,
      author: "bot",
    },
    ci: { summary: "passing", headSha: "sha-1", failedChecks: [] },
    review: { decision: "none", threads: [] },
    mergeability: { state: "mergeable", mergeable: true, conflict: false, behindBase: false },
    changed: { metadata: true, ci: true, review: true },
    etags: {},
    ...over,
  }
}
const failing: Partial<PrObservation> = {
  ci: {
    summary: "failing",
    headSha: "sha-1",
    failedChecks: [
      { name: "build", status: "completed", conclusion: "failure", commitHash: "sha-1" },
    ],
  },
}
const comment = (association: string) => ({
  review: {
    decision: "none" as const,
    threads: [
      {
        id: "t",
        path: "a.ts",
        line: 1,
        resolved: false,
        isBot: false,
        comments: [{ id: "c1", author: "x", body: "please fix", isBot: false, association }],
      },
    ],
  },
})

/** A stack of two layers, published from `run-1`. */
async function published() {
  await createDeliveryGraphService({}).create({
    id: "graph-1",
    runId: "run-1",
    repositories: [
      {
        repositoryId: "primary",
        baseBranch: "main",
        layers: [
          { id: "delivery:child-a", branch: "a", title: "A" },
          { id: "delivery:child-b", branch: "b", title: "B" },
        ],
      },
    ],
  })
  const db = getDb()
  await db.agentTeamDeliveryGraphs.update("graph-1", { status: "running" })
  for (const [index, id] of ["a", "b"].entries()) {
    await db.agentTeamDeliveryNodes.update(`delivery:child-${id}`, {
      pullRequestNumber: index + 1,
      pullRequestUrl: url(index + 1),
      status: "ci_pending",
    })
    await db.agentTeamChildRuns.put({
      id: `child-${id}`,
      runId: "run-1",
      taskId: `task-${id}`,
      teammateId: `mate-${id}`,
      repositoryId: "primary",
      status: "completed",
      createdAt: index,
      updatedAt: index,
    } as never)
  }
  await db.agentTeamRuns.put({
    id: "run-1",
    teamId: "team-1",
    objective: "o",
    status: "completed",
    priority: 0,
    decisionVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  } as never)
}

function harness(over: Partial<StackPrWatchDeps> = {}) {
  const timers: Array<{ at: number; fn: () => void | Promise<void>; handle: TimerHandle }> = []
  let now = 0
  const team = {
    id: "team-1",
    name: "Team",
    config: {
      workingDir: "/repo",
      prFeedback: { enabled: true },
      githubDeliveryPolicy: STACKED_DELIVERY_DEFAULTS,
    },
  } as AgentTeam
  let listener: (teams: Record<string, AgentTeam>) => void = () => {}
  const facts: Record<number, PrObservation> = {
    1: observation(),
    2: observation({ pr: { ...observation().pr, number: 2, url: url(2), sourceBranch: "b" } }),
  }
  const rework = {
    getTeam: () => team,
    getTask: () => undefined,
    isTeammate: () => true,
    createTask: jest.fn((input) => ({ ...input, id: "rework-1" })),
    deleteTask: jest.fn(),
    comment: jest.fn(),
    liveRun: async () => undefined,
    limitsOf: async () => ({
      authority: { schemaVersion: 1, caps: "explicit-v1", tools: {} },
      permissionCeiling: { permissionMode: "plan" },
    }),
    getRun: jest.fn(async () => ({ status: "running" })),
    mintRunId: () => "run-2",
    start: jest.fn(async () => ({ started: true }) as never),
    localHead: async () => "sha-1",
    fetchRemote: async () => {},
    publish: jest.fn(async () => ({ status: "published", branches: ["a"] }) as const),
    notify: jest.fn(),
    now: () => now,
  } as unknown as jest.Mocked<StackReworkDeps>
  const errors: unknown[] = []
  const unsubscribe = jest.fn()
  const deps: StackPrWatchDeps = {
    getTeam: (id) => (id === "team-1" ? team : undefined),
    onTeamsChanged: (next) => {
      listener = next
      return unsubscribe
    },
    resolveRepo: async () =>
      ({
        fullName: "acme/repo",
        remote: "origin",
        defaultBranch: "main",
        defaultBranchExists: true,
      }) as never,
    resolveOctokit: async () => ({ request: jest.fn() }) as never,
    fetch: jest.fn(async (_kit, _repo, ref) => {
      const value = facts[(ref as { number: number }).number]!
      return { ...value, observedAt: now }
    }) as never,
    rework: async () => rework,
    timers: {
      now: () => now,
      setTimer: (fn, ms) => {
        const handle: TimerHandle = { cancelled: false }
        timers.push({ at: now + ms, fn, handle })
        return handle
      },
      clearTimer: (handle) => {
        handle.cancelled = true
      },
    },
    pollIntervalMs: 60_000,
    onError: (_binding, error) => errors.push(error),
    ...over,
  }
  const watch = new StackPrWatch(deps)
  /** Run every poll that is due once. */
  const poll = async (after = 0) => {
    now += after
    const due = timers.splice(0).filter((timer) => {
      if (timer.handle.cancelled) return false
      if (timer.at <= now) return true
      timers.push(timer)
      return false
    })
    for (const timer of due) await timer.fn()
  }
  return {
    watch,
    team,
    facts,
    rework,
    errors,
    unsubscribe,
    poll,
    pending: () => timers.filter((timer) => !timer.handle.cancelled).length,
    teamsChanged: () => listener({ "team-1": team }),
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe("StackPrWatch (R08)", () => {
  it("follows a published stack after a restart and records what it sees", async () => {
    await published()
    const h = harness()
    await h.watch.restore()
    await h.watch.trackRun("run-1")
    expect(h.watch.tracked()).toEqual(["delivery:child-a", "delivery:child-b"])
    await h.poll()
    expect(await getTeamPrObservation(rowId(1))).toMatchObject({
      teamId: "team-1",
      teammateId: "mate-a",
      taskId: "task-a",
      branch: "a",
    })
    expect(await getTeamPrObservation(rowId(2))).toMatchObject({ teammateId: "mate-b" })
    expect(h.rework.start).not.toHaveBeenCalled()
    expect(h.errors).toEqual([])
  })

  it("ignores drafts, finished stacks, merged layers and Squads without feedback", async () => {
    await published()
    const db = getDb()
    for (const status of ["draft", "completed"] as const) {
      await db.agentTeamDeliveryGraphs.update("graph-1", { status })
      const h = harness()
      await h.watch.restore()
      expect(h.watch.tracked()).toEqual([])
    }
    await db.agentTeamDeliveryGraphs.update("graph-1", { status: "running" })
    await db.agentTeamDeliveryNodes.update("delivery:child-a", { status: "merged" })
    const h = harness()
    h.team.config = { ...h.team.config, prFeedback: { enabled: false } }
    await h.watch.restore()
    expect(h.watch.tracked()).toEqual([])

    // Turning the setting on picks up the stack the Squad already has.
    h.team.config = { ...h.team.config, prFeedback: { enabled: true } }
    h.teamsChanged()
    await settle()
    expect(h.watch.tracked()).toEqual(["delivery:child-b"])
  })

  it("sends a failing check back once, then pushes the fix when that run ends", async () => {
    await published()
    const h = harness()
    h.facts[1] = observation(failing)
    await h.watch.restore()
    await h.poll()
    expect(h.rework.start).toHaveBeenCalledTimes(1)
    const row = await getTeamPrObservation(rowId(1))
    expect(row).toMatchObject({
      derivedStatus: "ci_failed",
      rework: { attempts: 1, active: { runId: "run-2" } },
    })
    await h.poll(60_000)
    expect(h.rework.start).toHaveBeenCalledTimes(1)
    expect(h.rework.publish).not.toHaveBeenCalled()

    h.rework.getRun.mockResolvedValue({ status: "completed" })
    // The push starts new checks: that is not yet in order.
    h.facts[1] = observation({
      pr: { ...observation().pr, headSha: "sha-2" },
      ci: { summary: "pending", headSha: "sha-2", failedChecks: [] },
    })
    await h.poll(60_000)
    expect(h.rework.publish).toHaveBeenCalledTimes(1)
    expect((await getTeamPrObservation(rowId(1)))?.rework).toEqual({ attempts: 1, category: "ci" })
    h.facts[1] = observation({ pr: { ...observation().pr, headSha: "sha-2" } })
    await h.poll(60_000)
    expect((await getTeamPrObservation(rowId(1)))?.rework).toEqual({ attempts: 0, category: "ci" })
  })

  it("does not send the same failure again after a restart", async () => {
    await published()
    const first = harness()
    first.facts[1] = observation(failing)
    await first.watch.restore()
    await first.poll()
    first.watch.dispose()
    expect(first.unsubscribe).toHaveBeenCalled()
    expect(first.pending()).toBe(0)

    const second = harness()
    second.facts[1] = observation(failing)
    await second.watch.restore()
    await second.poll()
    expect(second.rework.start).not.toHaveBeenCalled()
  })

  it("offers feedback a busy Squad refused again, though the pull request did not change", async () => {
    await published()
    const h = harness()
    h.facts[1] = observation(failing)
    h.rework.liveRun = (async () => ({ id: "busy" })) as never
    await h.watch.restore()
    await h.poll()
    expect(h.rework.start).not.toHaveBeenCalled()
    h.rework.liveRun = (async () => undefined) as never
    h.facts[1] = observation({
      ...failing,
      changed: { metadata: false, ci: false, review: false },
    })
    await h.poll(60_000)
    expect(h.rework.start).toHaveBeenCalledTimes(1)
  })

  it("listens to the repository's own people only", async () => {
    await published()
    const h = harness()
    h.facts[1] = observation(comment("NONE"))
    await h.watch.restore()
    await h.poll()
    expect(h.rework.start).not.toHaveBeenCalled()
    h.facts[1] = observation(comment("MEMBER"))
    await h.poll(60_000)
    expect(h.rework.start).toHaveBeenCalledTimes(1)
  })

  it("stops with the pull request, and with the setting", async () => {
    await published()
    const h = harness()
    h.facts[1] = observation({
      pr: { ...observation().pr, state: "merged", merged: true, closed: true },
    })
    await h.watch.restore()
    await h.poll()
    await settle()
    expect(h.watch.tracked()).toEqual(["delivery:child-b"])
    h.team.config = { ...h.team.config, prFeedback: { enabled: false } }
    await h.poll(60_000)
    expect(h.watch.tracked()).toEqual([])
    expect(h.pending()).toBe(0)
    expect(h.errors).toEqual([])
  })

  it("has no layer to follow without GitHub access, and survives a failed poll", async () => {
    await published()
    const blind = harness({ resolveOctokit: async () => null })
    await blind.watch.restore()
    expect(blind.watch.tracked()).toEqual([])
    const broken = harness({
      fetch: (async () => {
        throw new Error("offline")
      }) as never,
    })
    await broken.watch.restore()
    await broken.poll()
    expect(broken.errors).toHaveLength(2)
    expect(broken.pending()).toBe(2)
  })

  it("publishes quietly when nothing is watching", async () => {
    await expect(watchPublishedStack("run-1")).resolves.toBeUndefined()
  })
})
