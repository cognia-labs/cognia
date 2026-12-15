jest.mock("@/lib/db/knowledge-bases", () => ({
  getKnowledgeBaseChunkById: jest.fn(),
  getKnowledgeBaseDocumentSnapshot: jest.fn(),
  getKnowledgeBaseSourcesByIds: jest.fn(async () => [{ id: "s1", knowledgeBaseId: "kb-1" }]),
  listKnowledgeBaseSources: jest.fn(async () => []),
}))
jest.mock("@/lib/retrieval/search", () => ({ searchRetrieval: jest.fn() }))

import { searchRetrieval } from "@/lib/retrieval/search"
import { createReadingBudget } from "@/lib/retrieval/reading/budget"
import { createRunKnowledgeReader } from "./run-reader"

const scope = {
  access: { revisionBindings: { "kb-1": ["gen"] } },
  knowledgeBaseIds: ["kb-1"],
  settings: {
    enabled: true,
    maxCalls: 9,
    maxReadChars: 100,
    totalReadChars: 100,
    maxOutlineNodes: 10,
    summaryMaxChars: 0,
  },
  authorize: () => true,
}

describe("createRunKnowledgeReader", () => {
  it("draws on the run's shared budget when one is passed", async () => {
    const budget = createReadingBudget({ ...scope.settings, maxCalls: 1 })
    const reader = createRunKnowledgeReader({ agent: null }, scope, budget)
    await reader.listDocuments({})
    expect(budget.report().calls).toBe(1)
    await expect(reader.listDocuments({})).rejects.toThrow("call_budget_exhausted")
  })

  it("ranks documents on the shared kernel within the run's scope and pins", async () => {
    jest.mocked(searchRetrieval).mockResolvedValue({
      hits: [{ domain: "kb", row: { sourceId: "s1" }, score: 0.5 }],
    } as never)
    const reader = createRunKnowledgeReader({ agent: { id: "agent-1" } as never }, scope)
    await reader.listDocuments({ query: "refunds" })
    expect(searchRetrieval).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "refunds",
        scopes: {
          kb: {
            knowledgeBaseIds: ["kb-1"],
            revisionBindings: { "kb-1": ["gen"] },
            authorizeSource: scope.authorize,
          },
        },
        promptScope: { agentId: "agent-1" },
      })
    )
  })
})

it("forwards cancellation to candidate retrieval", async () => {
  const signal = new AbortController().signal
  jest.mocked(searchRetrieval).mockResolvedValueOnce({ hits: [] } as never)
  await createRunKnowledgeReader({ agent: null }, scope).listDocuments({ query: "q", signal })
  expect(searchRetrieval).toHaveBeenLastCalledWith(expect.objectContaining({ signal }))
})
