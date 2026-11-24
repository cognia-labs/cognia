/** @jest-environment jsdom */
/**
 * Coverage for `processJob`: per-agent `partialFailures` forwarding, running
 * job control, and the retrieval embedding ingest and distill use (keyword
 * rows when none is configured). The full
 * worker lifecycle (claim / backoff / dead-letter) is exercised elsewhere;
 * this suite mocks the distill runner so it can drive the result shape.
 */

import "fake-indexeddb/auto"

const mockRunDistill = jest.fn()
jest.mock("./distill/job-runner", () => ({
  runDistillJob: (...args: unknown[]) => mockRunDistill(...args),
}))

const mockRunIngest = jest.fn()
jest.mock("./ingest/job-runner", () => ({
  runIngestJob: (...args: unknown[]) => mockRunIngest(...args),
}))

import { processJob, type JobWorkerConfig } from "./job-worker"
import { __resetDbForTesting, getDb, whenSeeded } from "@/lib/db/schema"
import { cancelJob, createTwinJob, getTwinJob, pauseJob } from "@/lib/db/twin-jobs"
import { createTwin, getTwin, setTwinEmbeddingIndex } from "@/lib/db/twins"
import { createTwinChunk } from "@/lib/db/twin-chunks"
import type { LlmClient } from "./distill/llm"
import type { RunDistillResult } from "./distill/job-runner"

const EMBEDDING = {
  provider: "openai",
  model: "text-embedding-3-small",
  apiKey: "sk-test",
} as const
const STORE = { provider: "native" } as never

/** A worker whose retrieval settings have a ready embedding. */
const baseConfig: JobWorkerConfig = {
  vector: { embedding: { ...EMBEDDING }, store: STORE },
  vectorBackend: "native",
  sourceLoader: async () => {
    throw new Error("not used in distill tests")
  },
  llm: {} as LlmClient,
}

const distillResult = (partialFailures: Record<string, string>): RunDistillResult => ({
  draftIds: ["twd_1"],
  llmUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  styleSampleCount: 0,
  playbookCount: 0,
  entityCount: 0,
  llmTokensUsed: 42,
  partialFailures,
})

beforeEach(async () => {
  await getDb().delete()
  __resetDbForTesting()
  getDb()
  await whenSeeded()
  await getDb().twinJobs.clear()
  mockRunDistill.mockReset()
})

describe("processJob — distill partialFailures forwarding", () => {
  it("persists per-agent partialFailures onto the completed job", async () => {
    mockRunDistill.mockResolvedValue(distillResult({ knowledge: "timed out after 90s" }))
    const job = await createTwinJob({
      twinId: "twin_alice",
      kind: "distill",
      sourceIds: [],
      status: "running",
      phase: "synthesizer",
      progress: 50,
    })
    await processJob(job.id, baseConfig)
    const done = await getTwinJob(job.id)
    expect(done?.status).toBe("completed")
    expect(done?.partialFailures).toEqual({ knowledge: "timed out after 90s" })
  })

  it("omits partialFailures on a clean run", async () => {
    mockRunDistill.mockResolvedValue(distillResult({}))
    const job = await createTwinJob({
      twinId: "twin_alice",
      kind: "distill",
      sourceIds: [],
      status: "running",
      phase: "synthesizer",
      progress: 50,
    })
    await processJob(job.id, baseConfig)
    const done = await getTwinJob(job.id)
    expect(done?.status).toBe("completed")
    expect(done?.partialFailures).toBeUndefined()
  })
})

describe("processJob — ingest nameHints forwarding", () => {
  it("passes config.nameHints through to runIngestJob", async () => {
    mockRunIngest.mockResolvedValue({
      failureSummary: { allFailed: false, failures: [], failureCount: 0 },
      totalEmbeddingTokens: 0,
      totalChunks: 0,
      parsedSourceIds: [],
      writtenSourceIds: [],
    })
    const job = await createTwinJob({
      twinId: "twin_alice",
      kind: "ingest",
      sourceIds: [],
      status: "running",
      phase: "parsing",
      progress: 0,
    })
    await processJob(job.id, { ...baseConfig, nameHints: ["Carol"] })
    expect(mockRunIngest).toHaveBeenCalledTimes(1)
    expect(mockRunIngest.mock.calls[0][0]).toMatchObject({ nameHints: ["Carol"] })
    const done = await getTwinJob(job.id)
    expect(done?.status).toBe("completed")
  })
})

describe("processJob — cooperative running-job control", () => {
  function waitForAbort(input: { signal: AbortSignal }): Promise<RunDistillResult> {
    return new Promise((_, reject) => {
      input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true })
    })
  }

  it("pauses a running distill without completing or retrying it", async () => {
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    mockRunDistill.mockImplementation((input) => {
      markStarted()
      return waitForAbort(input)
    })
    const job = await createTwinJob({
      twinId: "twin_alice",
      kind: "distill",
      sourceIds: [],
      status: "running",
    })
    const processing = processJob(job.id, baseConfig)
    await started
    await pauseJob(job.id)
    await processing
    expect(await getTwinJob(job.id)).toMatchObject({ status: "paused", phase: "paused" })
  })

  it("cancels a running distill with the existing sentinel format", async () => {
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    mockRunDistill.mockImplementation((input) => {
      markStarted()
      return waitForAbort(input)
    })
    const job = await createTwinJob({
      twinId: "twin_alice",
      kind: "distill",
      sourceIds: [],
      status: "running",
    })
    const processing = processJob(job.id, baseConfig)
    await started
    await cancelJob(job.id, "user request")
    await processing
    expect(await getTwinJob(job.id)).toMatchObject({
      status: "failed",
      phase: "cancelled",
      errorMessage: "[USER_CANCELLED] user request",
    })
  })
})

describe("processJob — the retrieval embedding", () => {
  const ingestResult = (overrides: Record<string, unknown> = {}) => ({
    failureSummary: { allFailed: false, failures: [], failureCount: 0 },
    totalEmbeddingTokens: 5,
    totalChunks: 2,
    parsedSourceIds: ["src_1"],
    writtenSourceIds: ["src_1"],
    embeddingDimensions: 1536,
    ...overrides,
  })

  async function ingestJob(twinId: string) {
    return createTwinJob({ twinId, kind: "ingest", sourceIds: [], status: "running" })
  }

  beforeEach(async () => {
    await Promise.all([getDb().twins.clear(), getDb().twinChunks.clear()])
    mockRunIngest.mockReset()
  })

  it("ingests with the retrieval embedding and records what built the index", async () => {
    const twin = await createTwin({ name: "Vectors" })
    mockRunIngest.mockResolvedValue(ingestResult())
    const job = await ingestJob(twin.id)

    await processJob(job.id, { ...baseConfig, now: () => 777 })

    expect(mockRunIngest.mock.calls[0][0]).toMatchObject({ embedding: EMBEDDING, store: STORE })
    expect((await getTwinJob(job.id))?.status).toBe("completed")
    expect((await getTwin(twin.id))?.embeddingIndex).toEqual({
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 1536,
      fingerprint: "openai::text-embedding-3-small::1536",
      builtAt: 777,
    })
  })

  it("ingests keyword rows without an embedding, and records no index", async () => {
    const twin = await createTwin({ name: "Keyword" })
    mockRunIngest.mockResolvedValue(ingestResult({ embeddingDimensions: undefined }))
    const job = await ingestJob(twin.id)
    const cleanupStore = { provider: "qdrant" } as never

    await processJob(job.id, { ...baseConfig, vector: undefined, cleanupStore })

    expect(mockRunIngest).toHaveBeenCalledTimes(1)
    const input = mockRunIngest.mock.calls[0][0]
    expect(input.embedding).toBeUndefined()
    // The configured store still retires the previous generation's vectors.
    expect(input.store).toBe(cleanupStore)
    expect((await getTwinJob(job.id))?.status).toBe("completed")
    expect((await getTwin(twin.id))?.embeddingIndex).toBeUndefined()
  })

  it("fails (without retry) instead of mixing models into a recorded index", async () => {
    const twin = await createTwin({ name: "Stale" })
    await setTwinEmbeddingIndex(twin.id, {
      provider: "cohere",
      model: "embed-english-v3.0",
      dimensions: 1024,
      fingerprint: "cohere::embed-english-v3.0::1024",
      builtAt: 1,
    })
    await createTwinChunk({
      twinId: twin.id,
      sourceId: "kept_source",
      content: "x",
      contentRedacted: "x",
      charStart: 0,
      charEnd: 1,
      vectorBackend: "native",
      vectorCollection: `cognia_twin_${twin.id}`,
      vectorDocId: "kept",
      strategy: "paragraph",
      tokenCount: 1,
      metadata: {},
    })
    const job = await ingestJob(twin.id)

    await processJob(job.id, baseConfig)

    expect(mockRunIngest).not.toHaveBeenCalled()
    const failed = await getTwinJob(job.id)
    // Failed outright — not requeued with backoff (`requeueJob` would leave
    // it `queued` with a `nextAttemptAt`).
    expect(failed?.status).toBe("failed")
    expect(failed?.nextAttemptAt).toBeUndefined()
    expect(failed?.errorMessage).toMatch(/^rebuild-required:/)
  })

  it("distills style samples with the retrieval embedding", async () => {
    const twin = await createTwin({ name: "Distill" })
    mockRunDistill.mockResolvedValue(distillResult({}))
    const job = await createTwinJob({ twinId: twin.id, kind: "distill", sourceIds: [] })

    await processJob(job.id, baseConfig)

    expect(mockRunDistill.mock.calls[0][0].embedding).toMatchObject({
      provider: "openai",
      model: "text-embedding-3-small",
    })
  })

  it("distills without embeddings while the retrieval settings have none", async () => {
    const twin = await createTwin({ name: "NoVectors" })
    mockRunDistill.mockResolvedValue(distillResult({}))
    const job = await createTwinJob({ twinId: twin.id, kind: "distill", sourceIds: [] })

    await processJob(job.id, { ...baseConfig, vector: undefined })

    expect(mockRunDistill.mock.calls[0][0].embedding).toBeUndefined()
    expect((await getTwinJob(job.id))?.status).toBe("completed")
  })
})
