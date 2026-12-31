import {
  JOB_EXITED_EVENT,
  JOB_EXPIRING_EVENT,
  JOB_EXPIRY_NOTICE_MS,
  MONITOR_FIRED_EVENT,
  startJobSettlementConsumer,
  type JobSettlementConsumerDeps,
} from "./job-settlement-consumer"
import type { BackgroundTaskJournalRecord } from "./registry-core"

const exit = {
  jobId: "job-1",
  status: "exited",
  exitCode: 0,
  endedAtMs: 9_000,
  startedAtMs: 1_000,
  command: "sleep 5 && echo done",
  delivery: { sessionId: "chat-1", notify: "on_exit" as const },
}
const monitor = {
  id: "mon-1",
  status: "fired",
  condition: { kind: "jobExit", jobId: "job-1" },
  createdAtMs: 1_000,
  settledAtMs: 2_000,
  delivery: { sessionId: "chat-1", state: "pending" as const },
}

const NOW = 10 * 60 * 60 * 1000

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A supervisor that hands out one page, then nothing. */
const onePage = (jobs: (typeof exit)[], monitors: (typeof monitor)[]) =>
  jest.fn(async (page: { jobsAfter?: unknown; monitorsAfter?: unknown }) => ({
    jobs: page.jobsAfter ? [] : jobs,
    monitors: page.monitorsAfter ? [] : monitors,
  }))

function harness(overrides: Partial<JobSettlementConsumerDeps> = {}) {
  const handlers = new Map<string, (payload: unknown) => void>()
  const unsubscribed: string[] = []
  const recorded: BackgroundTaskJournalRecord[] = []
  const expiring: string[] = []
  const resolvers = new Map<string, () => Promise<void>>()
  const deps: JobSettlementConsumerDeps = {
    host: "renderer",
    subscribe: (async (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler)
      return () => unsubscribed.push(event)
    }) as JobSettlementConsumerDeps["subscribe"],
    listSettlements: jest.fn(async () => ({ jobs: [], monitors: [] })),
    listJobs: async () => [],
    onExpiring: async (job) => {
      expiring.push(job.jobId)
    },
    onSettled: jest.fn(async (record: BackgroundTaskJournalRecord) => {
      recorded.push(record)
    }),
    registerResync: (domain, resolver) => {
      resolvers.set(domain, resolver)
      return () => resolvers.delete(domain)
    },
    now: () => NOW,
    ...overrides,
  }
  return { deps, handlers, unsubscribed, recorded, expiring, resolvers }
}

describe("startJobSettlementConsumer", () => {
  it("records ends from both events, and only ends a conversation is owed", async () => {
    const h = harness()
    startJobSettlementConsumer(h.deps)
    await flush()
    h.handlers.get(JOB_EXITED_EVENT)?.(exit)
    h.handlers.get(JOB_EXITED_EVENT)?.({ ...exit, jobId: "scheduled", delivery: undefined })
    h.handlers.get(MONITOR_FIRED_EVENT)?.(monitor)
    await flush()
    expect(h.recorded.map((record) => record.runId)).toEqual(["shell-job:job-1", "monitor:mon-1"])
  })

  it("reads every page of the ends the supervisor kept, once subscribed", async () => {
    const jobs = [exit, { ...exit, jobId: "job-2", endedAtMs: 9_500 }]
    // One job a page, and the monitors run out first.
    const listSettlements = jest.fn(
      async ({
        jobsAfter,
        monitorsAfter,
      }: {
        jobsAfter?: { id: string }
        monitorsAfter?: object
      }) => {
        const next = jobs.findIndex(({ jobId }) => jobId === jobsAfter?.id) + 1
        return { jobs: jobs.slice(next, next + 1), monitors: monitorsAfter ? [] : [monitor] }
      }
    )
    const h = harness({ listSettlements })
    startJobSettlementConsumer(h.deps)
    await flush()
    await flush()
    const monitorsAfter = { atMs: 2_000, id: "mon-1" }
    expect(listSettlements.mock.calls).toEqual([
      [{}],
      [{ jobsAfter: { atMs: 9_000, id: "job-1" }, monitorsAfter }],
      [{ jobsAfter: { atMs: 9_500, id: "job-2" }, monitorsAfter }],
    ])
    expect(h.recorded.map((record) => record.runId)).toEqual([
      "shell-job:job-1",
      "monitor:mon-1",
      "shell-job:job-2",
    ])
  })

  it("says which jobs are about to be stopped, from the event and at start", async () => {
    const job = { id: "soon", status: "running" as const, command: "pnpm dev" }
    const expiresAtMs = NOW + JOB_EXPIRY_NOTICE_MS
    const h = harness({
      listJobs: async () => [
        { ...job, expiresAtMs },
        { ...job, id: "later", expiresAtMs: expiresAtMs + 1 },
        { ...job, id: "ended", status: "killed", expiresAtMs },
        { ...job, id: "unlimited" },
      ],
    })
    startJobSettlementConsumer(h.deps)
    await flush()
    await flush()
    expect(h.expiring).toEqual(["soon"])
    h.handlers.get(JOB_EXPIRING_EVENT)?.({ jobId: "told", command: "pnpm dev", expiresAtMs })
    await flush()
    expect(h.expiring).toEqual(["soon", "told"])
  })

  it("still reads the kept ends when the jobs cannot be listed", async () => {
    const warn = jest.fn()
    const h = harness({
      warn,
      listSettlements: onePage([exit], []),
      listJobs: async () => {
        throw new Error("refused")
      },
    })
    startJobSettlementConsumer(h.deps)
    await flush()
    await flush()
    expect(h.recorded).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith("background job reconciliation failed", expect.any(Error))
  })

  it("reconciles again when the transport reports missed jobs events", async () => {
    const h = harness({ listSettlements: onePage([exit], []) })
    startJobSettlementConsumer(h.deps)
    await flush()
    await flush()
    await h.resolvers.get("jobs")?.()
    // The outbox write is idempotent: the consumer hands the end over again.
    expect(h.recorded).toHaveLength(2)
  })

  it("stops listening and drops its resync on stop", async () => {
    const h = harness()
    const consumer = startJobSettlementConsumer(h.deps)
    await flush()
    consumer.stop()
    expect(h.unsubscribed.sort()).toEqual(
      [JOB_EXITED_EVENT, JOB_EXPIRING_EVENT, MONITOR_FIRED_EVENT].sort()
    )
    expect(h.resolvers.has("jobs")).toBe(false)
    h.handlers.get(JOB_EXITED_EVENT)?.(exit)
    h.handlers.get(JOB_EXPIRING_EVENT)?.({ jobId: "job-1", command: "", expiresAtMs: NOW })
    await consumer.reconcile()
    expect([...h.recorded, ...h.expiring]).toEqual([])
  })

  it("keeps going when one settlement fails to record", async () => {
    const warn = jest.fn()
    const onSettled = jest
      .fn<Promise<void>, [BackgroundTaskJournalRecord]>()
      .mockRejectedValueOnce(new Error("dexie"))
      .mockResolvedValue(undefined)
    const h = harness({
      onSettled,
      warn,
      listSettlements: onePage([exit, { ...exit, jobId: "job-2" }], []),
    })
    startJobSettlementConsumer(h.deps)
    await flush()
    await flush()
    await flush()
    expect(onSettled).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith("background job settlement failed", expect.any(Error))
  })
})
