jest.mock("../ingest/ingest-source", () => ({
  ingestKnowledgeBaseSource: jest.fn(async () => ({
    jobId: "job",
    status: "completed",
    chunkCount: 1,
    tokensUsed: 0,
  })),
}))
jest.mock("@/lib/retrieval/ingest/deps", () => ({
  buildRetrievalIngestDeps: jest.fn(async () => ({ vectorBackend: "native" })),
}))

import {
  createKnowledgeBase,
  createKnowledgeBaseSource,
  putKnowledgeBaseChunks,
} from "@/lib/db/knowledge-bases"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import type { KnowledgeBaseChunk } from "@/types/knowledge-base"
import { ingestKnowledgeBaseSource } from "../ingest/ingest-source"
import { knowledgeBaseCorpusId, parseKnowledgeBaseCorpusId } from "../ingest/persist"
import { port } from "./retrieval-domain"

const dbFixture = createDbTestFixture({
  emptyTables: [
    "knowledgeBases",
    "knowledgeBaseSources",
    "knowledgeBaseChunks",
    "retrievalGenerations",
    "retrievalActivePointers",
  ],
})
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.mocked(ingestKnowledgeBaseSource).mockClear()
})
afterAll(dbFixture.dispose)

async function seed() {
  await createKnowledgeBase({ id: "kb-a", name: "A", now: 1 })
  await createKnowledgeBase({ id: "kb-b", name: "B", now: 1 })
  for (const [id, knowledgeBaseId] of [
    ["s1", "kb-a"],
    ["s2", "kb-b"],
    ["s3", "kb-a"],
  ] as const) {
    await createKnowledgeBaseSource({
      id,
      knowledgeBaseId,
      kind: "document",
      format: "markdown",
      title: id,
      content: `content ${id}`,
      fingerprint: `sha256:${id}`,
      now: 2,
    })
  }
}

/** One active generation per source, with one chunk each; `s3`'s was indexed by keyword only. */
async function seedIndexed() {
  await seed()
  const db = getDb()
  const chunks: KnowledgeBaseChunk[] = []
  for (const [sourceId, knowledgeBaseId, content] of [
    ["s1", "kb-a", "Refunds take five working days."],
    ["s2", "kb-b", "Refund requests go to billing."],
    ["s3", "kb-a", "Shipping is free over fifty."],
  ] as const) {
    const generationId = `gen-${sourceId}`
    const corpusId = `knowledge_base:${knowledgeBaseId}:source:${sourceId}`
    await db.retrievalGenerations.put({
      id: generationId,
      corpusId,
      domain: "kb",
      profileFingerprint: sourceId === "s3" ? "keyword" : "native:openai::small::3",
      status: "active",
      createdAt: 3,
      validation: { valid: true, count: 1, contentHash: `hash-${sourceId}` },
    })
    await db.retrievalActivePointers.put({
      corpusId,
      generationId,
      domain: "kb",
      profileFingerprint: "fixture",
      updatedAt: 3,
    })
    chunks.push({
      id: `chunk-${sourceId}`,
      knowledgeBaseId,
      sourceId,
      generationId,
      content,
      contentRedacted: content,
      charStart: 0,
      charEnd: content.length,
      strategy: "paragraph",
      tokenCount: 6,
      metadata: { pageNumber: 2 },
      vectorBackend: "native",
      vectorCollection: `cognia_kb_${knowledgeBaseId}__${generationId}`,
      vectorDocId: `doc-${sourceId}`,
      contentHash: `hash-${sourceId}`,
      createdAt: 3,
    } as KnowledgeBaseChunk)
  }
  await putKnowledgeBaseChunks(chunks)
}

function turn(fields: Partial<ContextTurnContext> = {}): ContextTurnContext {
  return {
    session: { id: "s" } as ContextTurnContext["session"],
    agent: { knowledgeBaseIds: ["kb-a"] } as ContextTurnContext["agent"],
    settings: null,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: null,
    query: { text: "refunds", embedding: null },
    hostDeps: {},
    grant: null,
    kernelRetrieval: { identityTexts: [] },
    ...fields,
  }
}

describe("knowledge base corpus ids", () => {
  it("round-trips, and rejects other domains' ids", () => {
    expect(parseKnowledgeBaseCorpusId(knowledgeBaseCorpusId("kb-a", "s1"))).toEqual({
      knowledgeBaseId: "kb-a",
      sourceId: "s1",
    })
    expect(parseKnowledgeBaseCorpusId("project:p:file:f")).toBeUndefined()
  })
})

describe("the knowledge base retrieval domain", () => {
  it("lists one corpus per source, each under its own library", async () => {
    await seed()
    const corpora = (await port.listCorpora()).map((corpus) => corpus.corpusId).sort()
    expect(corpora).toEqual([
      "knowledge_base:kb-a:source:s1",
      "knowledge_base:kb-a:source:s3",
      "knowledge_base:kb-b:source:s2",
    ])
  })

  it("re-ingests the source under the current settings", async () => {
    await seed()
    const signal = new AbortController().signal
    await expect(port.rebuildCorpus("knowledge_base:kb-a:source:s3", signal)).resolves.toEqual({
      status: "rebuilt",
      sources: 1,
      failed: 0,
    })
    expect(ingestKnowledgeBaseSource).toHaveBeenCalledWith({
      sourceId: "s3",
      deps: { vectorBackend: "native" },
      signal,
    })
  })

  it("reports a deleted source, or one moved to another library, as gone", async () => {
    await seed()
    const signal = new AbortController().signal
    await expect(port.rebuildCorpus("knowledge_base:kb-a:source:gone", signal)).resolves.toEqual({
      status: "gone",
    })
    await expect(port.rebuildCorpus("knowledge_base:kb-b:source:s1", signal)).resolves.toEqual({
      status: "gone",
    })
    expect(ingestKnowledgeBaseSource).not.toHaveBeenCalled()
  })

  it("fails a cancelled ingest so the job is retried, not marked rebuilt", async () => {
    await seed()
    jest.mocked(ingestKnowledgeBaseSource).mockResolvedValueOnce({
      jobId: "job",
      status: "cancelled",
      chunkCount: 0,
      tokensUsed: 0,
    })
    await expect(
      port.rebuildCorpus("knowledge_base:kb-a:source:s1", new AbortController().signal)
    ).rejects.toThrow("cancelled")
  })
})

describe("knowledge base search rows", () => {
  it("hands over the active chunks of the scope's bases, with vectors only where they were built", async () => {
    await seedIndexed()
    const { rows, generationKey } = await port.searchRows({ knowledgeBaseIds: ["kb-a"] })
    expect(rows.map((row) => [row.id, row.sourceId, row.vectorCollection])).toEqual(
      expect.arrayContaining([
        ["doc-s1", "s1", "cognia_kb_kb-a__gen-s1"],
        ["doc-s3", "s3", undefined],
      ])
    )
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.id === "doc-s1")).toMatchObject({
      keywordText: "Refunds take five working days.",
      tokenCount: 6,
      citation: { sourceRevision: "gen-s1", startOffset: 0, endOffset: 31 },
    })
    expect(generationKey).toContain("kb-a")
  })

  it("leaves out sources the scope refuses, and keys the rows by what it let through", async () => {
    await seedIndexed()
    const all = await port.searchRows({ knowledgeBaseIds: ["kb-a"] })
    const narrowed = await port.searchRows({
      knowledgeBaseIds: ["kb-a"],
      authorizeSource: (source) => source.id !== "s3",
    })
    expect(narrowed.rows.map((row) => row.sourceId)).toEqual(["s1"])
    expect(narrowed.generationKey).not.toBe(all.generationKey)
  })

  it("reads a pinned revision instead of the active one", async () => {
    await seedIndexed()
    const { rows } = await port.searchRows({
      knowledgeBaseIds: ["kb-a"],
      revisionBindings: { "kb-a": ["gen-s3"] },
    })
    expect(rows.map((row) => row.sourceId)).toEqual(["s3"])
  })

  it("fails on a pinned revision that no longer exists, rather than reading nothing", async () => {
    await seedIndexed()
    await expect(
      port.searchRows({ knowledgeBaseIds: ["kb-a"], revisionBindings: { "kb-a": ["gen-gone"] } })
    ).rejects.toThrow(/Frozen Knowledge Base revisions are unavailable: gen-gone/)
  })
})

describe("knowledge base turn injection", () => {
  it("reads the agent's bases within the caller's ceiling, and nothing without one", () => {
    expect(port.turnScope(turn())).toMatchObject({ knowledgeBaseIds: ["kb-a"] })
    expect(
      port.turnScope(turn({ hostDeps: { knowledgeAccess: { allowedKnowledgeBaseIds: ["kb-b"] } } }))
    ).toBeNull()
    expect(port.turnScope(turn({ agent: null }))).toBeNull()
  })

  it("labels hits library / document and cites them, reporting a failed collection by its base", async () => {
    await seedIndexed()
    const { rows } = await port.searchRows({ knowledgeBaseIds: ["kb-a", "kb-b"] })
    const hits = rows.map((row, index) => ({ row, score: 1 - index / 10 }))
    const { labels, sources } = await port.present(
      hits,
      { knowledgeBaseIds: ["kb-a", "kb-b"] },
      {
        failures: [
          {
            domain: "kb",
            collection: "cognia_kb_kb-b__gen-s2",
            reason: "dimension-mismatch",
          },
        ],
        degraded: true,
        budget: { limit: 100, used: 18, truncated: false },
      }
    )
    expect(labels.get("doc-s1")).toBe("A / s1")
    expect(labels.get("doc-s2")).toBe("B / s2")
    expect(sources.citations.find((citation) => citation.sourceId === "s1")).toMatchObject({
      scope: "agent-knowledge-base",
      knowledgeBaseName: "A",
      chunkId: "chunk-s1",
      generationId: "gen-s1",
      pageNumber: 2,
    })
    expect(sources.retrievedChunks).toHaveLength(3)
    expect(sources.failures).toEqual([
      { knowledgeBaseId: "kb-b", reason: "dimension-mismatch", rebuildRequired: true },
    ])
    expect(sources).toMatchObject({ degraded: true, budget: { limit: 100, used: 18 } })
  })

  it("leaves out a hit whose document title leaks PII", async () => {
    await seedIndexed()
    await getDb().knowledgeBaseSources.update("s1", { title: "jane.doe@example.com notes" })
    const { rows } = await port.searchRows({ knowledgeBaseIds: ["kb-a"] })
    const { labels, sources } = await port.present(
      rows.map((row) => ({ row, score: 1 })),
      { knowledgeBaseIds: ["kb-a"] },
      { failures: [], degraded: false, budget: { limit: 100, used: 12, truncated: false } }
    )
    expect([...labels.keys()]).toEqual(["doc-s3"])
    expect(sources.citations.map((citation) => citation.sourceId)).toEqual(["s3"])
  })
})

describe("knowledge base retrieval tools", () => {
  const tools = port.tools!

  it("search the same scope the turn reads", () => {
    expect(tools.scope(turn())).toMatchObject({ knowledgeBaseIds: ["kb-a"] })
    expect(tools.scope(turn({ agent: null }))).toBeNull()
  })

  it("name a hit by its document's source id and cite it", async () => {
    await seedIndexed()
    const { rows } = await port.searchRows({ knowledgeBaseIds: ["kb-a"] })
    const described = await tools.describe(
      rows.map((row) => ({ row, score: 1 })),
      { knowledgeBaseIds: ["kb-a"] }
    )
    expect(described.get("doc-s1")).toEqual({
      source: "s1",
      title: "A / s1",
      details: expect.objectContaining({
        knowledgeBaseId: "kb-a",
        chunkId: "chunk-s1",
        generationId: "gen-s1",
        pageNumber: 2,
        charStart: 0,
      }),
    })
    await getDb().knowledgeBaseSources.update("s3", { title: "jane.doe@example.com notes" })
    const again = await tools.describe(
      (await port.searchRows({ knowledgeBaseIds: ["kb-a"] })).rows.map((row) => ({
        row,
        score: 1,
      })),
      { knowledgeBaseIds: ["kb-a"] }
    )
    // A title that leaks PII is left out; the hit still names its source.
    expect(again.get("doc-s3")).toMatchObject({ source: "s3" })
    expect(again.get("doc-s3")).not.toHaveProperty("title")
  })

  it("read only while progressive reading is on", () => {
    const budget = {
      consumeCall: jest.fn(),
      remainingChars: () => 100,
      debitChars: jest.fn(),
      maxReadChars: 100,
      maxOutlineNodes: 10,
      report: () => ({ calls: 0, maxCalls: 1, readChars: 0, totalReadChars: 100 }),
    }
    const scope = { knowledgeBaseIds: ["kb-a"] }
    expect(tools.reader!(scope, turn(), budget)).toBeNull()
    const on = turn({ settings: { knowledgeReading: { enabled: true } } as never })
    expect(tools.reader!(scope, on, budget)).not.toBeNull()
  })

  it("read a document by its source id, refusing one outside the scope", async () => {
    await seedIndexed()
    const budget = {
      consumeCall: jest.fn(),
      remainingChars: () => 1_000,
      debitChars: jest.fn(),
      maxReadChars: 1_000,
      maxOutlineNodes: 10,
      report: () => ({ calls: 0, maxCalls: 9, readChars: 0, totalReadChars: 1_000 }),
    }
    const on = turn({ settings: { knowledgeReading: { enabled: true } } as never })
    const reader = tools.reader!({ knowledgeBaseIds: ["kb-a"] }, on, budget)!
    await expect(
      reader.readOutline({ source: "s1", signal: AbortSignal.abort() })
    ).rejects.toMatchObject({ name: "AbortError" })
    await expect(reader.read({ source: "s2" })).rejects.toThrow("source_unavailable")
    await expect(reader.read({ source: "missing" })).rejects.toThrow("source_unavailable")
    await expect(reader.read({ source: "s1", hit: "doc-nope" })).rejects.toThrow(
      "chunk_unavailable"
    )
    expect(budget.consumeCall).not.toHaveBeenCalled()
  })
})
