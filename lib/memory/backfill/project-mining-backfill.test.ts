import type { ChatSession } from "@cognia/agent-config-types"
import type { ProjectMiningRun } from "@cognia/memory/types"
import {
  BACKFILL_PENDING_JOB_CEILING,
  BACKFILL_SESSION_BATCH,
  BACKFILL_UNFINISHED_ATTEMPTS,
  estimateProjectMiningBackfill,
  stepProjectMiningBackfill,
  type ProjectMiningBackfillDeps,
} from "./project-mining-backfill"

function run(over: Partial<ProjectMiningRun> = {}): ProjectMiningRun {
  return {
    id: "r1",
    projectId: "p1",
    status: "running",
    estimate: {
      sessions: 10,
      learnableSessions: 10,
      messages: 100,
      windows: 9,
      estimatedInputTokens: 22_000,
    },
    createdAt: 1,
    updatedAt: 1,
    sessionsScanned: 0,
    jobsEnqueued: 0,
    claimsProduced: 0,
    ...over,
  }
}

function session(id: string, createdAt: number): ChatSession {
  return { id, projectId: "p1", title: id, createdAt, updatedAt: createdAt } as ChatSession
}

const OUTCOMES = { learned: 3, nothing: 1, denied: 0, outdated: 0, failed: 0 }

function makeDeps(over: Partial<ProjectMiningBackfillDeps> = {}): ProjectMiningBackfillDeps {
  return {
    pageSessions: async () => [session("s1", 300), session("s2", 200)],
    loadSessions: async () => [],
    loadTranscript: async () => [{ id: "m1", role: "user", text: "hi" }],
    enqueueForSession: async () => 2,
    countPendingJobs: async () => 0,
    summarizeJobs: async () => OUTCOMES,
    claimRun: async () => run(),
    advanceRun: async () => run(),
    finishRun: async () => undefined,
    failRun: async () => undefined,
    workerId: "w1",
    ...over,
  }
}

describe("one backfill step", () => {
  it("does nothing when another window holds the lease", async () => {
    const enqueueForSession = jest.fn()
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({ claimRun: async () => undefined, enqueueForSession })
    )
    expect(outcome).toEqual({ kind: "idle" })
    expect(enqueueForSession).not.toHaveBeenCalled()
  })

  it("declines to enqueue while the previous batch is still draining", async () => {
    // The memory worker drains twenty jobs per tick. A sweep that ran ahead of
    // it would bury a live turn's own extraction behind historical windows.
    const enqueueForSession = jest.fn()
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        countPendingJobs: async () => BACKFILL_PENDING_JOB_CEILING,
        enqueueForSession,
      })
    )
    expect(outcome).toEqual({ kind: "throttled", pending: BACKFILL_PENDING_JOB_CEILING })
    expect(enqueueForSession).not.toHaveBeenCalled()
  })

  it("hands every session in the page to the shared miner", async () => {
    const enqueueForSession = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["enqueueForSession"]>) => 2
    )
    const outcome = await stepProjectMiningBackfill("r1", makeDeps({ enqueueForSession }))
    expect(enqueueForSession).toHaveBeenCalledTimes(2)
    expect(enqueueForSession.mock.calls[0][0]).toMatchObject({ runId: "r1" })
    expect(outcome).toEqual({ kind: "advanced", sessionsScanned: 2, jobsEnqueued: 4 })
  })

  it("asks for one batch at a time, from the run's own cursor", async () => {
    const pageSessions = jest.fn(async () => [session("s1", 300)])
    await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        pageSessions,
        claimRun: async () => run({ cursorCreatedAt: 500, cursorSessionId: "s0" }),
      })
    )
    expect(pageSessions).toHaveBeenCalledWith({
      projectId: "p1",
      beforeCreatedAt: 500,
      beforeSessionId: "s0",
      limit: BACKFILL_SESSION_BATCH,
    })
  })

  it("moves the watermark to the OLDEST session in the page", async () => {
    const advanceRun = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["advanceRun"]>) => run()
    )
    await stepProjectMiningBackfill("r1", makeDeps({ advanceRun }))
    expect(advanceRun).toHaveBeenCalledWith("r1", {
      cursorCreatedAt: 200,
      cursorSessionId: "s2",
      sessionsScanned: 2,
      jobsEnqueued: 4,
    })
  })

  it("advances on CHECKED, not on produced, so a barren stretch cannot loop", async () => {
    const advanceRun = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["advanceRun"]>) => run()
    )
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({ advanceRun, enqueueForSession: async () => 0 })
    )
    expect(outcome).toEqual({ kind: "advanced", sessionsScanned: 2, jobsEnqueued: 0 })
    expect(advanceRun.mock.calls[0][1].sessionsScanned).toBe(2)
  })

  it("walks past a conversation it cannot read, and keeps it for later (M27)", async () => {
    const advanceRun = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["advanceRun"]>) => run()
    )
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        advanceRun,
        loadTranscript: async (row) => {
          if (row.id === "s1") throw new Error("row is corrupt")
          return [{ id: "m1", role: "user", text: "hi" }]
        },
      })
    )
    // Only what was read counts as checked: "advanced, 1 scanned, 0 queued" for
    // a session nobody read is how a year of history went missing quietly.
    expect(outcome).toEqual({ kind: "advanced", sessionsScanned: 1, jobsEnqueued: 2 })
    expect(advanceRun).toHaveBeenCalledWith("r1", {
      cursorCreatedAt: 200,
      cursorSessionId: "s2",
      sessionsScanned: 1,
      jobsEnqueued: 2,
      unfinishedSessionIds: ["s1"],
    })
  })

  it("counts a conversation learning is off for as excluded, not as learned from (M26)", async () => {
    const advanceRun = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["advanceRun"]>) => run()
    )
    const enqueueForSession = jest.fn(async () => 2)
    await stepProjectMiningBackfill(
      "r1",
      makeDeps({ advanceRun, enqueueForSession, loadTranscript: async () => null })
    )
    expect(enqueueForSession).not.toHaveBeenCalled()
    expect(advanceRun.mock.calls[0][1]).toMatchObject({ sessionsScanned: 2, sessionsExcluded: 2 })
  })

  it("retries only the unread conversations once the walk is over (M27)", async () => {
    const advanceRun = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["advanceRun"]>) => run()
    )
    const loadSessions = jest.fn(async (_projectId: string, ids: string[]) =>
      ids.map((id) => session(id, 1))
    )
    const deps = makeDeps({
      claimRun: async () => run({ unfinishedSessionIds: ["bad", "back"] }),
      pageSessions: async () => [],
      loadSessions,
      advanceRun,
      loadTranscript: async (row) => {
        if (row.id === "bad") throw new Error("still corrupt")
        return [{ id: "m1", role: "user", text: "hi" }]
      },
    })
    const outcome = await stepProjectMiningBackfill("r1", deps)
    expect(loadSessions).toHaveBeenCalledWith("p1", ["bad", "back"])
    expect(outcome).toEqual({ kind: "advanced", sessionsScanned: 1, jobsEnqueued: 2 })
    expect(advanceRun).toHaveBeenCalledWith("r1", {
      sessionsScanned: 1,
      jobsEnqueued: 2,
      unfinishedSessionIds: ["bad"],
      unfinishedAttempts: 0,
    })
  })

  it("counts a retry that recovered nothing, and fails the run after the last one", async () => {
    const advanceRun = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["advanceRun"]>) => run()
    )
    const failRun = jest.fn(async () => undefined)
    const unreadable = {
      pageSessions: async () => [],
      advanceRun,
      failRun,
      loadSessions: async (_projectId: string, ids: string[]) => ids.map((id) => session(id, 1)),
      loadTranscript: async () => {
        throw new Error("corrupt")
      },
    }
    await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        ...unreadable,
        claimRun: async () => run({ unfinishedSessionIds: ["bad"], unfinishedAttempts: 1 }),
      })
    )
    expect(advanceRun.mock.calls[0][1]).toMatchObject({ unfinishedAttempts: 2 })

    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        ...unreadable,
        claimRun: async () =>
          run({ unfinishedSessionIds: ["bad"], unfinishedAttempts: BACKFILL_UNFINISHED_ATTEMPTS }),
      })
    )
    expect(outcome).toEqual({ kind: "failed", failed: 0, unfinished: 1 })
    expect(failRun).toHaveBeenCalledWith("r1", "sessions_unreadable", OUTCOMES)
  })

  it("lets go of an unread conversation that was deleted meanwhile", async () => {
    const advanceRun = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["advanceRun"]>) => run()
    )
    await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        claimRun: async () => run({ unfinishedSessionIds: ["gone"] }),
        pageSessions: async () => [],
        loadSessions: async () => [],
        advanceRun,
      })
    )
    expect(advanceRun.mock.calls[0][1]).toMatchObject({ unfinishedSessionIds: [] })
  })

  it("skips an empty conversation without queueing anything for it", async () => {
    const enqueueForSession = jest.fn(
      async (..._args: Parameters<ProjectMiningBackfillDeps["enqueueForSession"]>) => 2
    )
    await stepProjectMiningBackfill(
      "r1",
      makeDeps({ enqueueForSession, loadTranscript: async () => [] })
    )
    expect(enqueueForSession).not.toHaveBeenCalled()
  })

  it("finishes the run when there is nothing older left", async () => {
    const finishRun = jest.fn(async () => undefined)
    const advanceRun = jest.fn()
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({ pageSessions: async () => [], finishRun, advanceRun })
    )
    expect(outcome).toEqual({ kind: "finished", outcomes: OUTCOMES })
    expect(finishRun).toHaveBeenCalledWith("r1", OUTCOMES)
    expect(advanceRun).not.toHaveBeenCalled()
  })

  it("keeps the run draining while 1..39 mining jobs are still pending (N15)", async () => {
    const finishRun = jest.fn(async () => undefined)
    const advanceRun = jest.fn(async () => run())
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        pageSessions: async () => [],
        countPendingJobs: async () => 7,
        finishRun,
        advanceRun,
      })
    )
    expect(outcome).toEqual({ kind: "draining", pending: 7 })
    expect(finishRun).not.toHaveBeenCalled()
    expect(advanceRun).toHaveBeenCalledWith("r1", { sessionsScanned: 0, jobsEnqueued: 0 })
  })

  it("returns idle instead of prematurely finishing when countPendingJobs fails (N15)", async () => {
    const finishRun = jest.fn(async () => undefined)
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        pageSessions: async () => [],
        countPendingJobs: async () => {
          throw new Error("dexie busy")
        },
        finishRun,
      })
    )
    expect(outcome).toEqual({ kind: "idle" })
    expect(finishRun).not.toHaveBeenCalled()
  })

  it("never throws, so a failed step cannot strand the lease", async () => {
    await expect(
      stepProjectMiningBackfill(
        "r1",
        makeDeps({
          pageSessions: async () => {
            throw new Error("dexie closed")
          },
        })
      )
    ).resolves.toEqual({ kind: "idle" })
    await expect(
      stepProjectMiningBackfill(
        "r1",
        makeDeps({
          claimRun: async () => {
            throw new Error("dexie closed")
          },
        })
      )
    ).resolves.toEqual({ kind: "idle" })
  })

  it("marks the run failed when scanning and draining finish with permanently failed mining jobs (A3)", async () => {
    const finishRun = jest.fn(async () => undefined)
    const failRun = jest.fn(async () => undefined)
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        pageSessions: async () => [],
        countPendingJobs: async () => 0,
        summarizeJobs: async () => ({ ...OUTCOMES, failed: 2 }),
        finishRun,
        failRun,
      })
    )
    expect(outcome).toEqual({ kind: "failed", failed: 2, unfinished: 0 })
    expect(failRun).toHaveBeenCalledWith("r1", "mining_jobs_failed", { ...OUTCOMES, failed: 2 })
    expect(finishRun).not.toHaveBeenCalled()
  })

  it("fails closed to idle when the summary cannot be read instead of falsely marking succeeded (A3)", async () => {
    const finishRun = jest.fn(async () => undefined)
    const failRun = jest.fn(async () => undefined)
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        pageSessions: async () => [],
        countPendingJobs: async () => 0,
        summarizeJobs: async () => {
          throw new Error("dexie read failed")
        },
        finishRun,
        failRun,
      })
    )
    expect(outcome).toEqual({ kind: "idle" })
    expect(finishRun).not.toHaveBeenCalled()
    expect(failRun).not.toHaveBeenCalled()
  })

  it("stays draining while pending jobs remain even if earlier jobs already failed (A3)", async () => {
    const finishRun = jest.fn(async () => undefined)
    const failRun = jest.fn(async () => undefined)
    const outcome = await stepProjectMiningBackfill(
      "r1",
      makeDeps({
        pageSessions: async () => [],
        countPendingJobs: async () => 2,
        summarizeJobs: async () => ({ ...OUTCOMES, failed: 1 }),
        finishRun,
        failRun,
      })
    )
    expect(outcome).toEqual({ kind: "draining", pending: 2 })
    expect(finishRun).not.toHaveBeenCalled()
    expect(failRun).not.toHaveBeenCalled()
  })
})

describe("the preconsent count", () => {
  it("asks only for counts, never for bodies", async () => {
    const countSessions = jest.fn(async () => ({ total: 6, learnable: 4 }))
    const countLearnableMessages = jest.fn(async () => 48)
    const estimate = await estimateProjectMiningBackfill("p1", {
      countSessions,
      countLearnableMessages,
    })
    expect(countSessions).toHaveBeenCalledWith("p1")
    expect(countLearnableMessages).toHaveBeenCalledWith("p1")
    expect(estimate).toMatchObject({
      sessions: 6,
      learnableSessions: 4,
      messages: 48,
      windows: 4,
    })
  })
})
