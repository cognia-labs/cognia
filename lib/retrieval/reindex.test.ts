const mockMembers: Array<{ module: string; port: RetrievalDomainPort }> = []
jest.mock("@/lib/modules/ports", () => ({
  ...jest.requireActual("@/lib/modules/ports"),
  loadPortCollection: jest.fn(async () => ({ members: mockMembers, failed: [] })),
}))

import { claimNextRetrievalJob } from "@/lib/db/retrieval-control"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { RetrievalDomainPort } from "@/types/modules/ports/retrieval-domain"
import { enqueueRetrievalReindex, runReindexJob, startRetrievalReindexWorker } from "./reindex"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().retrievalJobs.clear()
  mockMembers.length = 0
})
afterAll(dbFixture.dispose)

const FP = "native:openai::text-embedding-3-small"

function domain(
  prefix: string,
  corpora: string[],
  rebuild: RetrievalDomainPort["rebuildCorpus"] = async () => ({
    status: "rebuilt",
    sources: 1,
    failed: 0,
  })
): RetrievalDomainPort {
  return {
    domain: prefix === "project:" ? "project" : prefix === "twin:" ? "twin" : "kb",
    corpusPrefix: prefix,
    listCorpora: async () => corpora.map((corpusId) => ({ corpusId })),
    rebuildCorpus: jest.fn(rebuild),
    // Reindexing never searches.
    searchRows: async () => ({ rows: [], generationKey: "" }),
  } as RetrievalDomainPort
}

async function jobs() {
  return getDb().retrievalJobs.toArray()
}

async function claim(now = 1_000) {
  const job = await claimNextRetrievalJob("worker", now, 60_000, ["reindex"])
  if (!job) throw new Error("nothing to claim")
  return job
}

describe("enqueueRetrievalReindex", () => {
  it("queues one durable rebuild per corpus of every domain", async () => {
    mockMembers.push(
      { module: "project-knowledge", port: domain("project:", ["project:p:file:a"]) },
      { module: "twin", port: domain("twin:", ["twin:t1", "twin:t2"]) }
    )
    await expect(enqueueRetrievalReindex({ profileFingerprint: FP, now: 5 })).resolves.toEqual({
      queued: 3,
    })
    const rows = await jobs()
    expect(rows.map((row) => row.corpusId).sort()).toEqual([
      "project:p:file:a",
      "twin:t1",
      "twin:t2",
    ])
    expect(rows.every((row) => row.kind === "reindex" && row.status === "queued")).toBe(true)
    expect(rows[0]).toMatchObject({ profileFingerprint: FP, maxAttempts: 3, queuedAt: 5 })
  })

  it("does not queue a corpus twice for the same profile while its job is active", async () => {
    mockMembers.push({ module: "twin", port: domain("twin:", ["twin:t1"]) })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    await expect(enqueueRetrievalReindex({ profileFingerprint: FP })).resolves.toEqual({
      queued: 0,
    })
    expect(await jobs()).toHaveLength(1)
  })
})

describe("runReindexJob", () => {
  it("skips a job queued for a profile the settings have left", async () => {
    const port = domain("twin:", ["twin:t1"])
    mockMembers.push({ module: "twin", port })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    const job = await claim()
    await runReindexJob(job, "worker", new AbortController().signal, {
      currentFingerprint: async () => "keyword",
      domains: async () => [port],
    })
    expect(port.rebuildCorpus).not.toHaveBeenCalled()
    expect((await jobs())[0]).toMatchObject({ status: "skipped", resultCode: "superseded" })
  })

  it("routes the corpus to its domain by prefix and records the outcome", async () => {
    const project = domain("project:", ["project:p:file:a"])
    const twin = domain("twin:", ["twin:t1"], async () => ({ status: "queued", sources: 4 }))
    mockMembers.push({ module: "twin", port: twin })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    const job = await claim()
    const signal = new AbortController().signal
    await runReindexJob(job, "worker", signal, {
      currentFingerprint: async () => FP,
      domains: async () => [project, twin],
    })
    expect(twin.rebuildCorpus).toHaveBeenCalledWith("twin:t1", signal)
    expect(project.rebuildCorpus).not.toHaveBeenCalled()
    expect((await jobs())[0]).toMatchObject({ status: "succeeded", resultCode: "queued:4" })
  })

  it("records a gone corpus as no output and a partial rebuild by its failures", async () => {
    const gone = domain("project:", ["project:p:file:a"], async () => ({ status: "gone" }))
    mockMembers.push({ module: "project-knowledge", port: gone })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    await runReindexJob(await claim(), "worker", new AbortController().signal, {
      currentFingerprint: async () => FP,
      domains: async () => [gone],
    })
    expect((await jobs())[0]).toMatchObject({ status: "no_output", resultCode: "corpus_gone" })

    await getDb().retrievalJobs.clear()
    const partial = domain("project:", ["project:p:file:b"], async () => ({
      status: "rebuilt",
      sources: 3,
      failed: 1,
    }))
    mockMembers.splice(0, 1, { module: "project-knowledge", port: partial })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    await runReindexJob(await claim(), "worker", new AbortController().signal, {
      currentFingerprint: async () => FP,
      domains: async () => [partial],
    })
    expect((await jobs())[0]).toMatchObject({
      status: "succeeded",
      resultCode: "rebuilt_partial:1",
    })
  })

  it("fails a job no domain claims", async () => {
    mockMembers.push({ module: "twin", port: domain("twin:", ["twin:t1"]) })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    await runReindexJob(await claim(), "worker", new AbortController().signal, {
      currentFingerprint: async () => FP,
      domains: async () => [],
    })
    expect((await jobs())[0]).toMatchObject({ status: "failed", resultCode: "domain_unavailable" })
  })

  it("retries a failed rebuild with a backoff, then fails it after the last attempt", async () => {
    const broken = domain("twin:", ["twin:t1"], async () => {
      throw new Error("store unreachable")
    })
    mockMembers.push({ module: "twin", port: broken })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    const options = { currentFingerprint: async () => FP, domains: async () => [broken] }

    await runReindexJob(
      await claim(1_000),
      "worker",
      new AbortController().signal,
      options,
      () => 1_000
    )
    expect((await jobs())[0]).toMatchObject({
      status: "retry_wait",
      nextAttemptAt: 31_000,
      resultCode: "rebuild_failed: store unreachable",
    })
    await runReindexJob(
      await claim(31_000),
      "worker",
      new AbortController().signal,
      options,
      () => 31_000
    )
    expect((await jobs())[0]).toMatchObject({ status: "retry_wait", nextAttemptAt: 151_000 })
    await runReindexJob(
      await claim(151_000),
      "worker",
      new AbortController().signal,
      options,
      () => 151_000
    )
    expect((await jobs())[0]).toMatchObject({ status: "failed", attempt: 3 })
  })

  it("leaves the job running when the worker stops mid-rebuild, for the next worker to reclaim", async () => {
    const controller = new AbortController()
    const stopping = domain("twin:", ["twin:t1"], async () => {
      controller.abort()
      throw new Error("aborted")
    })
    mockMembers.push({ module: "twin", port: stopping })
    await enqueueRetrievalReindex({ profileFingerprint: FP })
    await runReindexJob(await claim(), "worker", controller.signal, {
      currentFingerprint: async () => FP,
      domains: async () => [stopping],
    })
    expect((await jobs())[0].status).toBe("running")
  })
})

describe("startRetrievalReindexWorker", () => {
  it("drains queued rebuilds and wakes when new ones are queued", async () => {
    const port = domain("twin:", ["twin:t1"])
    mockMembers.push({ module: "twin", port })
    const stop = startRetrievalReindexWorker({
      currentFingerprint: async () => FP,
      domains: async () => [port],
      idlePollMs: 60_000,
    })
    try {
      // The worker is idle; queueing wakes it without waiting for the poll.
      await new Promise((resolve) => setTimeout(resolve, 20))
      await enqueueRetrievalReindex({ profileFingerprint: FP })
      for (let i = 0; i < 100 && (await jobs())[0]?.status !== "succeeded"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect((await jobs())[0]).toMatchObject({ status: "succeeded", resultCode: "rebuilt:1" })
    } finally {
      stop()
    }
  })
})
