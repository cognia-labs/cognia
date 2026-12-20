import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createTwin, getTwin, setTwinEmbeddingIndex } from "@/lib/db/twins"
import { createTwinChunk } from "@/lib/db/twin-chunks"
import type { Twin } from "@cognia/plugin-contract/types/twin/index"
import { buildTwinEmbeddingIndexRecord } from "./twin-embedding"
import {
  TwinEmbeddingRebuildRequiredError,
  assertTwinIngestCompatible,
  computeTwinEmbeddingStatus,
  countTwinChunksOutsideSources,
  getTwinEmbeddingStatus,
  loadTwinEmbeddingPlan,
  recordTwinEmbeddingIndexAfterIngest,
  type TwinEmbeddingStatusDeps,
} from "./twin-embedding-status"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const OPENAI = { provider: "openai" as const, model: "text-embedding-3-small" }

const COHERE_INDEX = buildTwinEmbeddingIndexRecord({
  provider: "cohere",
  model: "embed-english-v3.0",
  dimensions: 1024,
  builtAt: 100,
})

async function addChunk(twinId: string, sourceId: string, n: number): Promise<void> {
  await createTwinChunk({
    twinId,
    sourceId,
    content: `c${n}`,
    contentRedacted: `c${n}`,
    charStart: 0,
    charEnd: 2,
    vectorBackend: "native",
    vectorCollection: `cognia_twin_${twinId}`,
    vectorDocId: `${twinId}_${sourceId}_${n}`,
    strategy: "paragraph",
    tokenCount: 1,
    metadata: {},
  })
}

function ioDeps(twin: Twin | undefined) {
  return { getTwin: jest.fn(async () => twin) }
}

describe("loadTwinEmbeddingPlan", () => {
  it("reports no record and no rebuild for an unknown twin", async () => {
    const plan = await loadTwinEmbeddingPlan("missing", OPENAI, ioDeps(undefined))
    expect(plan).toEqual({ twinId: "missing", embedding: OPENAI, rebuildRequired: false })
  })

  it("flags a recorded index built with another model", async () => {
    const twin: Twin = {
      id: "t1",
      name: "T",
      createdAt: 1,
      updatedAt: 1,
      embeddingIndex: COHERE_INDEX,
    }
    const plan = await loadTwinEmbeddingPlan("t1", OPENAI, ioDeps(twin))
    expect(plan.index).toEqual(COHERE_INDEX)
    expect(plan.rebuildRequired).toBe(true)
  })

  it("never asks for a rebuild while no embedding is configured", async () => {
    const twin: Twin = {
      id: "t1",
      name: "T",
      createdAt: 1,
      updatedAt: 1,
      embeddingIndex: COHERE_INDEX,
    }
    const plan = await loadTwinEmbeddingPlan("t1", undefined, ioDeps(twin))
    expect(plan.rebuildRequired).toBe(false)
    expect(plan.embedding).toBeUndefined()
  })

  it("reads the real twin row by default", async () => {
    const twin = await createTwin({ name: "Real" })
    const plan = await loadTwinEmbeddingPlan(twin.id, OPENAI)
    expect(plan.twin?.id).toBe(twin.id)
  })
})

describe("chunk ownership + ingest pre-flight", () => {
  it("counts chunks that belong to sources outside the given set", async () => {
    const twin = await createTwin({ name: "C" })
    await addChunk(twin.id, "s1", 1)
    await addChunk(twin.id, "s1", 2)
    await addChunk(twin.id, "s2", 3)
    await addChunk("other-twin", "s1", 4)
    expect(await countTwinChunksOutsideSources(twin.id, ["s1"])).toBe(1)
    expect(await countTwinChunksOutsideSources(twin.id, ["s1", "s2"])).toBe(0)
    expect(await countTwinChunksOutsideSources("empty", ["s1"])).toBe(0)
  })

  it("lets keyword-only ingest through whatever the record says", async () => {
    const twin = await createTwin({ name: "C" })
    await setTwinEmbeddingIndex(twin.id, COHERE_INDEX)
    await addChunk(twin.id, "s1", 1)
    const plan = await loadTwinEmbeddingPlan(twin.id, undefined)
    await expect(assertTwinIngestCompatible(plan, ["s2"])).resolves.toBeUndefined()
  })

  it("refuses to mix models while chunks from the recorded model survive the job", async () => {
    const twin = await createTwin({ name: "C" })
    await setTwinEmbeddingIndex(twin.id, COHERE_INDEX)
    await addChunk(twin.id, "s1", 1)
    await addChunk(twin.id, "s2", 2)
    const plan = await loadTwinEmbeddingPlan(twin.id, OPENAI)
    expect(plan.rebuildRequired).toBe(true)

    const refused = assertTwinIngestCompatible(plan, ["s1"])
    await expect(refused).rejects.toBeInstanceOf(TwinEmbeddingRebuildRequiredError)
    await expect(assertTwinIngestCompatible(plan, ["s1"])).rejects.toThrow(/^rebuild-required:/)
    // A job that replaces every chunk of the twin is itself a rebuild.
    await expect(assertTwinIngestCompatible(plan, ["s1", "s2"])).resolves.toBeUndefined()
  })

  it("lets a legacy twin (no record) ingest as before", async () => {
    const twin = await createTwin({ name: "C" })
    await addChunk(twin.id, "s1", 1)
    const plan = await loadTwinEmbeddingPlan(twin.id, OPENAI)
    await expect(assertTwinIngestCompatible(plan, ["s2"])).resolves.toBeUndefined()
  })
})

describe("recordTwinEmbeddingIndexAfterIngest", () => {
  const openai = OPENAI

  it("stamps the record when every chunk of the twin came from this job", async () => {
    const twin = await createTwin({ name: "R" })
    await addChunk(twin.id, "s1", 1)
    const record = await recordTwinEmbeddingIndexAfterIngest({
      twinId: twin.id,
      embedding: openai,
      dimensions: 1536,
      writtenSourceIds: ["s1"],
      now: 42,
    })
    expect(record).toEqual({
      ...openai,
      dimensions: 1536,
      fingerprint: "openai::text-embedding-3-small::1536",
      builtAt: 42,
    })
    expect((await getTwin(twin.id))?.embeddingIndex).toEqual(record)
  })

  it("leaves a legacy index unrecorded while older chunks remain", async () => {
    const twin = await createTwin({ name: "R" })
    await addChunk(twin.id, "old", 1)
    await addChunk(twin.id, "s1", 2)
    const record = await recordTwinEmbeddingIndexAfterIngest({
      twinId: twin.id,
      embedding: openai,
      dimensions: 1536,
      writtenSourceIds: ["s1"],
    })
    expect(record).toBeUndefined()
    expect((await getTwin(twin.id))?.embeddingIndex).toBeUndefined()
  })

  it("refreshes a matching record even when other sources keep their chunks", async () => {
    const twin = await createTwin({ name: "R" })
    await setTwinEmbeddingIndex(
      twin.id,
      buildTwinEmbeddingIndexRecord({ ...openai, dimensions: 1536, builtAt: 1 })
    )
    await addChunk(twin.id, "old", 1)
    await addChunk(twin.id, "s1", 2)
    const record = await recordTwinEmbeddingIndexAfterIngest({
      twinId: twin.id,
      embedding: openai,
      dimensions: 1536,
      writtenSourceIds: ["s1"],
      now: 99,
    })
    expect(record?.builtAt).toBe(99)
  })

  it("does nothing when no chunk was embedded", async () => {
    const twin = await createTwin({ name: "R" })
    expect(
      await recordTwinEmbeddingIndexAfterIngest({
        twinId: twin.id,
        embedding: openai,
        dimensions: undefined,
        writtenSourceIds: ["s1"],
      })
    ).toBeUndefined()
    expect(
      await recordTwinEmbeddingIndexAfterIngest({
        twinId: "missing",
        embedding: openai,
        dimensions: 3,
        writtenSourceIds: ["s1"],
      })
    ).toBeUndefined()
  })
})

describe("twin embedding status", () => {
  it("computes a legacy status for chunks without a record", () => {
    const status = computeTwinEmbeddingStatus({
      twinId: "t",
      twin: { id: "t", name: "T", createdAt: 1, updatedAt: 1 },
      embedding: OPENAI,
      vectorReady: true,
      chunkCount: 3,
    })
    expect(status).toEqual({
      twinId: "t",
      exists: true,
      effective: { provider: "openai", model: "text-embedding-3-small", expectedDimensions: 1536 },
      vectorReady: true,
      chunkCount: 3,
      legacyIndex: true,
      rebuildRequired: false,
    })
  })

  it("getTwinEmbeddingStatus reports the record and rebuild-required", async () => {
    const twin: Twin = {
      id: "t",
      name: "T",
      createdAt: 1,
      updatedAt: 1,
      embeddingIndex: COHERE_INDEX,
    }
    const deps: TwinEmbeddingStatusDeps = {
      getTwin: jest.fn(async () => twin),
      getRetrievalEmbedding: jest.fn(async () => ({ embedding: OPENAI, vectorReady: true })),
      countChunks: jest.fn(async () => 12),
    }
    await expect(getTwinEmbeddingStatus("t", deps)).resolves.toMatchObject({
      exists: true,
      effective: { provider: "openai", model: "text-embedding-3-small" },
      index: COHERE_INDEX,
      chunkCount: 12,
      legacyIndex: false,
      rebuildRequired: true,
      vectorReady: true,
    })
  })

  it("reports no rebuild while the twin is searched by keyword only", async () => {
    const status = await getTwinEmbeddingStatus("t", {
      getTwin: async () => ({
        id: "t",
        name: "T",
        createdAt: 1,
        updatedAt: 1,
        embeddingIndex: COHERE_INDEX,
      }),
      getRetrievalEmbedding: async () => ({ embedding: OPENAI, vectorReady: false }),
      countChunks: async () => 4,
    })
    expect(status).toMatchObject({ vectorReady: false, rebuildRequired: false })
  })

  it("getTwinEmbeddingStatus reports a missing twin", async () => {
    const status = await getTwinEmbeddingStatus("nope", {
      getTwin: async () => undefined,
      getRetrievalEmbedding: async () => ({ embedding: OPENAI, vectorReady: true }),
      countChunks: async () => 0,
    })
    expect(status).toMatchObject({ exists: false, legacyIndex: false, rebuildRequired: false })
  })
})
