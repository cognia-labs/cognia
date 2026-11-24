jest.mock("./lifecycle", () => ({ rebuildTwinIndex: jest.fn() }))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { bulkCreateTwinChunks } from "@/lib/db/twin-chunks"
import { createTwinSource } from "@/lib/db/twin-sources"
import { rebuildTwinIndex } from "./lifecycle"
import { port, retrievedTwinChunks, twinCorpusId, twinIdOfCorpus } from "./retrieval-domain"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.mocked(rebuildTwinIndex).mockReset()
})
afterAll(dbFixture.dispose)

const signal = () => new AbortController().signal

describe("twin corpus ids", () => {
  it("names the twin for a reindex corpus and for a per-source generation corpus", () => {
    expect(twinIdOfCorpus(twinCorpusId("twin_a"))).toBe("twin_a")
    expect(twinIdOfCorpus("twin:twin_a:source:src_1")).toBe("twin_a")
    expect(twinIdOfCorpus("twin:")).toBeUndefined()
    expect(twinIdOfCorpus("project:p:file:f")).toBeUndefined()
  })
})

describe("the twin retrieval domain", () => {
  it("lists one corpus per twin, archived ones included", async () => {
    await getDb().twins.bulkPut([
      { id: "twin_a", name: "A", createdAt: 1, updatedAt: 1 },
      { id: "twin_b", name: "B", createdAt: 1, updatedAt: 2, archived: true },
    ] as never)
    const corpora = (await port.listCorpora()).map((corpus) => corpus.corpusId).sort()
    expect(corpora).toEqual(["twin:twin_a", "twin:twin_b"])
  })

  it("queues the twin's re-ingest through its index rebuild", async () => {
    jest.mocked(rebuildTwinIndex).mockResolvedValue({
      ok: true,
      rebuilt: true,
      value: {
        jobId: "job_1",
        sourceIds: ["s1", "s2"],
        droppedCollections: [],
        cancelledJobIds: [],
        chunksRemoved: 4,
      },
    })
    await expect(port.rebuildCorpus("twin:twin_a", signal())).resolves.toEqual({
      status: "queued",
      sources: 2,
    })
    expect(rebuildTwinIndex).toHaveBeenCalledWith("twin_a")
  })

  it("reports a deleted twin as gone", async () => {
    jest.mocked(rebuildTwinIndex).mockResolvedValue({ ok: true, rebuilt: false })
    await expect(port.rebuildCorpus("twin:twin_gone", signal())).resolves.toEqual({
      status: "gone",
    })
  })

  it("fails the job when the rebuild fails, naming the stage", async () => {
    jest.mocked(rebuildTwinIndex).mockResolvedValue({
      ok: false,
      rebuilt: false,
      stage: "vector-store",
      error: "unreachable",
    })
    await expect(port.rebuildCorpus("twin:twin_a", signal())).rejects.toThrow(
      "vector-store: unreachable"
    )
  })
})

async function seedTwinChunks() {
  const source = await createTwinSource({
    twinId: "twin_a",
    kind: "document",
    format: "markdown",
    source: "/notes.md",
    title: "Notes",
    bytes: 10,
    fingerprint: "f-a",
    redacted: true,
  })
  await getDb().retrievalGenerations.put({
    id: "gen-kw",
    corpusId: `twin:twin_a:source:${source.id}`,
    domain: "twin",
    profileFingerprint: "keyword",
    status: "active",
    createdAt: 1,
    validation: { valid: true, count: 1, contentHash: "h" },
  })
  const base = {
    twinId: "twin_a",
    sourceId: source.id,
    charStart: 0,
    charEnd: 12,
    vectorBackend: "native" as const,
    vectorCollection: "cognia_twin_twin_a",
    strategy: "paragraph" as const,
    tokenCount: 3,
    metadata: {},
  }
  const chunks = await bulkCreateTwinChunks([
    {
      ...base,
      content: "Call Jane at 555-0100",
      contentRedacted: "Call [PHONE]",
      vectorDocId: "v1",
    },
    {
      ...base,
      content: "Keyword row",
      contentRedacted: "Keyword row",
      vectorDocId: "v2",
      generationId: "gen-kw",
    },
    {
      ...base,
      twinId: "twin_b",
      content: "Other twin",
      contentRedacted: "Other twin",
      vectorDocId: "v3",
    },
  ])
  return { source, chunks }
}

describe("twin search rows", () => {
  it("hands over only the twin's chunks, as their redacted text, with vectors only where built", async () => {
    await seedTwinChunks()
    const { rows, generationKey } = await port.searchRows({ twinId: "twin_a" })
    expect(rows.map((row) => row.id).sort()).toEqual(["v1", "v2"])
    const v1 = rows.find((row) => row.id === "v1")!
    // D20: the original never reaches the keyword index or the prompt.
    expect(v1).toMatchObject({ keywordText: "Call [PHONE]", content: "Call [PHONE]" })
    expect(v1.vectorCollection).toBe("cognia_twin_twin_a")
    expect(rows.find((row) => row.id === "v2")!.vectorCollection).toBeUndefined()
    expect(generationKey).toMatch(/^twin_a:2:/)
  })

  it("resolves hits back to their chunks and source titles, in rank order", async () => {
    const { source, chunks } = await seedTwinChunks()
    const { rows } = await port.searchRows({ twinId: "twin_a" })
    const byId = new Map(rows.map((row) => [row.id, row]))
    const retrieved = await retrievedTwinChunks([
      { row: byId.get("v2")!, score: 0.9 },
      { row: byId.get("v1")!, score: 0.4 },
    ])
    expect(retrieved).toEqual([
      {
        chunk: {
          id: chunks[1]!.id,
          vectorDocId: "v2",
          sourceId: source.id,
          contentRedacted: "Keyword row",
        },
        score: 0.9,
        sourceTitle: "Notes",
      },
      expect.objectContaining({
        chunk: expect.objectContaining({ vectorDocId: "v1" }),
        score: 0.4,
      }),
    ])
    expect(retrieved[1]!.chunk).not.toHaveProperty("content")
  })
})
