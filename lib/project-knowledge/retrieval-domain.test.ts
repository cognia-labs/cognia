jest.mock("./ingest/ingest-file", () => ({
  ingestKnowledgeFile: jest.fn(async () => ({ chunkCount: 1, skipped: false })),
}))
jest.mock("@/lib/retrieval/ingest/deps", () => ({
  buildRetrievalIngestDeps: jest.fn(async () => ({ vectorBackend: "native" })),
}))

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { ingestKnowledgeFile } from "./ingest/ingest-file"
import { parseProjectCorpusId, projectCorpusId } from "./ingest/persist"
import { port } from "./retrieval-domain"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.mocked(ingestKnowledgeFile).mockClear()
})
afterAll(dbFixture.dispose)

function file(id: string) {
  return { id, name: `${id}.md`, type: "markdown", content: `body of ${id}` }
}

async function seed() {
  await getDb().projects.bulkPut([
    { id: "p1", knowledgeBase: [file("f1"), file("f2")] },
    { id: "p2", knowledgeBase: [] },
    { id: "p3" },
  ] as never)
}

describe("project corpus ids", () => {
  it("round-trips, and rejects other domains' ids", () => {
    expect(parseProjectCorpusId(projectCorpusId("p:1", "f1"))).toEqual({
      projectId: "p:1",
      fileId: "f1",
    })
    expect(parseProjectCorpusId("knowledge_base:kb:source:s")).toBeUndefined()
    expect(parseProjectCorpusId("project:p1:file:")).toBeUndefined()
  })
})

describe("the project retrieval domain", () => {
  it("lists one corpus per knowledge file", async () => {
    await seed()
    await expect(port.listCorpora()).resolves.toEqual([
      { corpusId: "project:p1:file:f1" },
      { corpusId: "project:p1:file:f2" },
    ])
    expect(port.corpusPrefix).toBe("project:")
  })

  it("re-ingests the file under the current settings, ignoring the unchanged-content skip", async () => {
    await seed()
    const outcome = await port.rebuildCorpus("project:p1:file:f2", new AbortController().signal)
    expect(outcome).toEqual({ status: "rebuilt", sources: 1, failed: 0 })
    expect(ingestKnowledgeFile).toHaveBeenCalledWith({
      projectId: "p1",
      file: expect.objectContaining({ id: "f2" }),
      deps: { vectorBackend: "native" },
      skipUnchanged: false,
    })
  })

  it("reports a removed file or project as gone", async () => {
    await seed()
    const signal = new AbortController().signal
    await expect(port.rebuildCorpus("project:p1:file:missing", signal)).resolves.toEqual({
      status: "gone",
    })
    await expect(port.rebuildCorpus("project:nope:file:f1", signal)).resolves.toEqual({
      status: "gone",
    })
    expect(ingestKnowledgeFile).not.toHaveBeenCalled()
  })

  it("stops before ingesting once the worker is stopped", async () => {
    await seed()
    const controller = new AbortController()
    controller.abort(new Error("stopped"))
    await expect(port.rebuildCorpus("project:p1:file:f1", controller.signal)).rejects.toThrow(
      "stopped"
    )
    expect(ingestKnowledgeFile).not.toHaveBeenCalled()
  })
})
