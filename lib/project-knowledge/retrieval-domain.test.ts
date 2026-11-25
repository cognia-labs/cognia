jest.mock("./ingest/ingest-file", () => ({
  ingestKnowledgeFile: jest.fn(async () => ({ chunkCount: 1, skipped: false })),
}))
jest.mock("@/lib/retrieval/ingest/deps", () => ({
  buildRetrievalIngestDeps: jest.fn(async () => ({ vectorBackend: "native" })),
}))

import { bulkCreateProjectChunks } from "@/lib/db/project-chunks"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"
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

function chunk(fileId: string, vectorDocId: string, content: string, extra: object = {}) {
  return {
    projectId: "p1",
    fileId,
    content,
    contentRedacted: content,
    charStart: 0,
    charEnd: content.length,
    vectorBackend: "native" as const,
    vectorCollection: "cognia_project_p1",
    vectorDocId,
    strategy: "paragraph" as const,
    tokenCount: 4,
    contentHash: `hash-${fileId}`,
    metadata: {},
    ...extra,
  }
}

function turn(project: unknown): ContextTurnContext {
  return {
    session: null,
    agent: null,
    settings: null,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: project as ContextTurnContext["activeProject"],
    query: { text: "q", embedding: null },
    hostDeps: {},
    grant: null,
    kernelRetrieval: { identityTexts: [] },
  }
}

describe("workspace knowledge search rows", () => {
  it("hands over the chunks of the scope's files, keyword text from the redacted copy", async () => {
    await bulkCreateProjectChunks([
      chunk("f1", "d1", "Use pnpm.", { contentRedacted: "Use pnpm (redacted)." }),
      chunk("f2", "d2", "Other file"),
      chunk("f9", "d9", "Removed file"),
    ] as never)
    const { rows, generationKey } = await port.searchRows({
      projectId: "p1",
      fileIds: ["f1", "f2"],
      fileNames: {},
    })
    expect(rows.map((row) => row.id).sort()).toEqual(["d1", "d2"])
    expect(rows.find((row) => row.id === "d1")).toMatchObject({
      sourceId: "f1",
      keywordText: "Use pnpm (redacted).",
      content: "Use pnpm.",
      vectorCollection: "cognia_project_p1",
      citation: { sourceRevision: "hash-f1", startOffset: 0, endOffset: 9 },
    })
    expect(generationKey).toMatch(/^p1:f1,f2:2:/)
  })
})

describe("workspace knowledge turn injection", () => {
  it("reads the run's workspace only with knowledge files and Project Knowledge on", () => {
    expect(port.turnScope(turn({ id: "p1", knowledgeBase: [file("f1")] }))).toEqual({
      projectId: "p1",
      fileIds: ["f1"],
      fileNames: { f1: "f1.md" },
    })
    expect(port.turnScope(turn({ id: "p1", knowledgeBase: [] }))).toBeNull()
    expect(
      port.turnScope(
        turn({
          id: "p1",
          knowledgeBase: [file("f1")],
          knowledgeSettings: { enableProjectRag: false },
        })
      )
    ).toBeNull()
    expect(port.turnScope(turn(null))).toBeNull()
  })

  it("labels hits by file and range, tells same-named files apart, and skips a leaky name", async () => {
    await bulkCreateProjectChunks([
      chunk("f1", "d1", "First"),
      chunk("f2", "d2", "Second"),
      chunk("f3", "d3", "Third"),
    ] as never)
    const { rows } = await port.searchRows({
      projectId: "p1",
      fileIds: ["f1", "f2", "f3"],
      fileNames: {},
    })
    const byId = new Map(rows.map((row) => [row.id, row]))
    const { labels, sources } = await port.present(
      ["d1", "d2", "d3"].map((id, index) => ({ row: byId.get(id)!, score: 1 - index / 10 })),
      {
        projectId: "p1",
        fileIds: ["f1", "f2", "f3"],
        fileNames: { f1: "guide.md", f2: "guide.md", f3: "jane.doe@example.com.md" },
      },
      { failures: [], degraded: false, budget: { limit: 100, used: 12, truncated: false } }
    )
    expect(labels.get("d1")).toBe("guide.md (file f1), characters 0–5")
    expect(labels.get("d2")).toBe("guide.md (file f2), characters 0–6")
    expect(labels.has("d3")).toBe(false)
    expect(sources.retrievedChunks.map((excerpt) => excerpt.fileId)).toEqual(["f1", "f2"])
    expect(sources.degraded).toBe(false)
  })
})

describe("workspace knowledge retrieval tools", () => {
  const tools = port.tools!

  it("search the same scope the turn reads", () => {
    expect(tools.scope(turn({ id: "p1", knowledgeBase: [file("f1")] }))).toMatchObject({
      projectId: "p1",
      fileIds: ["f1"],
    })
    expect(tools.scope(turn(null))).toBeNull()
  })

  it("name a hit by its file and cite its range, leaving out a leaky name", async () => {
    await bulkCreateProjectChunks([chunk("f1", "d1", "First"), chunk("f3", "d3", "Third")] as never)
    const scope = {
      projectId: "p1",
      fileIds: ["f1", "f3"],
      fileNames: { f1: "guide.md", f3: "jane.doe@example.com.md" },
    }
    const { rows } = await port.searchRows(scope)
    const described = await tools.describe(
      rows.map((row) => ({ row, score: 1 })),
      scope
    )
    expect(described.get("d1")).toEqual({
      source: "f1",
      title: "guide.md",
      details: { charStart: 0, charEnd: 5, contentHash: "hash-f1" },
    })
    expect(described.get("d3")).toEqual({
      source: "f3",
      details: { charStart: 0, charEnd: 5, contentHash: "hash-f3" },
    })
  })

  it("read the workspace's files on the run's budget", async () => {
    await seed()
    const budget = {
      consumeCall: jest.fn(),
      remainingChars: () => 100,
      debitChars: jest.fn(),
      maxReadChars: 100,
      maxOutlineNodes: 10,
      report: () => ({ calls: 0, maxCalls: 5, readChars: 0, totalReadChars: 100 }),
    }
    const reader = tools.reader!(
      { projectId: "p1", fileIds: ["f1"], fileNames: { f1: "f1.md" } },
      turn({ id: "p1" }),
      budget
    )!
    expect(await reader.read({ source: "f1" })).toMatchObject({ source: "f1", text: "body of f1" })
    expect(budget.consumeCall).toHaveBeenCalledTimes(1)
    expect(budget.debitChars).toHaveBeenCalledWith("body of f1".length)
    await expect(reader.read({ source: "f2" })).rejects.toThrow("source_unavailable")
  })
})
