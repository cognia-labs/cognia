jest.mock("@/lib/retrieval/search", () => ({ searchRetrieval: jest.fn() }))
jest.mock("../ports/retrieval-domain", () => ({ presentKnowledgeHits: jest.fn() }))

import { searchRetrieval } from "@/lib/retrieval/search"
import type { RetrievalSearchRow } from "@/types/modules/ports/retrieval-domain"
import { presentKnowledgeHits } from "../ports/retrieval-domain"
import { retrieveAgentKnowledge } from "./retrieve"

function row(id: string, content: string, tokenCount: number): RetrievalSearchRow {
  return {
    id,
    sourceId: `source-${id}`,
    keywordText: content,
    content,
    tokenCount,
    citation: { sourceRevision: "gen-1", startOffset: 0, endOffset: content.length },
  }
}

const first = row("a", "Recovery approval belongs to Cedar operations.", 9)
const second = row("b", "A weak match.", 3.2)

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(searchRetrieval).mockResolvedValue({
    hits: [
      { domain: "kb", row: first, score: 0.9 },
      { domain: "kb", row: second, score: 0.2 },
    ],
    degraded: false,
    reasons: [],
    vectorFailures: [],
    failedDomains: [],
    domainFailures: [],
    budget: { limit: 500, used: 13, truncated: false },
  })
  jest.mocked(presentKnowledgeHits).mockImplementation(async (hits, context) => ({
    labels: new Map(hits.map(({ row }) => [row.id, `Library / ${row.sourceId}`])),
    sources: {
      retrievedChunks: [],
      citations: [],
      failures: [],
      degraded: context.degraded,
      budget: context.budget,
    },
  }))
})

it("searches the knowledge-base domain alone with the caller's scope and budget", async () => {
  const authorizeSource = jest.fn(() => true)
  await retrieveAgentKnowledge({
    knowledgeBaseIds: ["kb-1", "kb-1", "", "kb-2"],
    userMessage: "who approves recovery?",
    topK: 6,
    tokenBudget: 500,
    revisionBindings: { "kb-1": ["gen-1"] },
    authorizeSource,
    precomputedQueryEmbedding: [1, 0],
  })
  expect(searchRetrieval).toHaveBeenCalledWith({
    query: "who approves recovery?",
    scopes: {
      kb: {
        knowledgeBaseIds: ["kb-1", "kb-2"],
        revisionBindings: { "kb-1": ["gen-1"] },
        authorizeSource,
      },
    },
    topK: 6,
    tokenBudget: 500,
    precomputedEmbedding: [1, 0],
  })
})

it("formats the kept hits under one heading with their labels", async () => {
  const result = await retrieveAgentKnowledge({
    knowledgeBaseIds: ["kb-1"],
    userMessage: "recovery",
    topK: 4,
    tokenBudget: 500,
  })
  expect(result.systemPromptSection).toBe(
    "## Agent knowledge bases\n" +
      "Use the following retrieved excerpts when relevant and cite the library and source names.\n\n" +
      "[Library / source-a]\nRecovery approval belongs to Cedar operations.\n\n" +
      "[Library / source-b]\nA weak match."
  )
  expect(result.budget).toEqual({ limit: 500, used: 13, truncated: false })
})

it("drops hits below the score threshold and recounts the budget they used", async () => {
  const result = await retrieveAgentKnowledge({
    knowledgeBaseIds: ["kb-1"],
    userMessage: "recovery",
    topK: 4,
    tokenBudget: 500,
    minScore: 0.5,
  })
  expect(jest.mocked(presentKnowledgeHits).mock.calls[0]![0]).toEqual([{ row: first, score: 0.9 }])
  expect(result.budget).toEqual({ limit: 500, used: 9, truncated: false })
  expect(result.systemPromptSection).not.toContain("A weak match.")
})

it("leaves out a hit the presentation could not label, and reports no section without one", async () => {
  jest.mocked(presentKnowledgeHits).mockResolvedValueOnce({
    labels: new Map(),
    sources: {
      retrievedChunks: [],
      citations: [],
      failures: [{ knowledgeBaseId: "kb-1", reason: "dimension-mismatch", rebuildRequired: true }],
      degraded: true,
      budget: { limit: 500, used: 13, truncated: false },
    },
  })
  const result = await retrieveAgentKnowledge({
    knowledgeBaseIds: ["kb-1"],
    userMessage: "recovery",
    topK: 4,
    tokenBudget: 500,
  })
  expect(result.systemPromptSection).toBeNull()
  expect(result.failures).toEqual([
    { knowledgeBaseId: "kb-1", reason: "dimension-mismatch", rebuildRequired: true },
  ])
  expect(result.degraded).toBe(true)
})

it("passes a caller's runtime through to the search", async () => {
  const runtime = { settings: {} } as never
  await retrieveAgentKnowledge({
    knowledgeBaseIds: ["kb-1"],
    userMessage: "recovery",
    topK: 4,
    tokenBudget: 500,
    runtime,
  })
  expect(jest.mocked(searchRetrieval).mock.calls[0]![0].runtime).toBe(runtime)
})
