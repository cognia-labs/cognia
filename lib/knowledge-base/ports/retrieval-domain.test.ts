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

import { createKnowledgeBase, createKnowledgeBaseSource } from "@/lib/db/knowledge-bases"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { ingestKnowledgeBaseSource } from "../ingest/ingest-source"
import { knowledgeBaseCorpusId, parseKnowledgeBaseCorpusId } from "../ingest/persist"
import { port } from "./retrieval-domain"

const dbFixture = createDbTestFixture({
  emptyTables: ["knowledgeBases", "knowledgeBaseSources"],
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
