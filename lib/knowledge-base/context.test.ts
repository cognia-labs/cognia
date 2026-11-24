import type { ContextContribution, ContextTurnContext } from "@/lib/modules/manifest-types"
import type { KnowledgeBaseSource } from "@/types/knowledge-base"

const mockSearch = jest.fn()
jest.mock("@/lib/retrieval/search", () => ({
  searchRetrieval: (input: unknown) => mockSearch(input),
}))
const mockSources = new Map<string, KnowledgeBaseSource>()
jest.mock("@/lib/db/knowledge-bases", () => ({
  listKnowledgeBaseSources: jest.fn(async () => [...mockSources.values()]),
  getKnowledgeBaseSourcesByIds: jest.fn(async (ids: string[]) =>
    ids.map((id) => mockSources.get(id)).filter(Boolean)
  ),
  getKnowledgeBaseDocumentSnapshot: jest.fn(async ({ sourceId }: { sourceId: string }) =>
    mockSources.has(sourceId)
      ? {
          generationId: `gen-${sourceId}`,
          contentHash: `hash-${sourceId}`,
          originalText: "Refunds take 5 days.",
          title: `Doc ${sourceId}`,
          format: "markdown",
          createdAt: 1,
        }
      : undefined
  ),
}))

import { contributions } from "./context"
import type { KnowledgeSessionState } from "./runtime/session-reader"

const byId = (id: string) => contributions.find((c) => c.id === id) as ContextContribution

function source(id: string, fields: Partial<KnowledgeBaseSource> = {}): KnowledgeBaseSource {
  return { id, knowledgeBaseId: "kb", title: `Doc ${id}`, ...fields } as KnowledgeBaseSource
}

function turn(fields: Partial<ContextTurnContext> = {}): ContextTurnContext {
  return {
    session: { id: "s1" } as ContextTurnContext["session"],
    agent: { knowledgeBaseIds: ["kb", "kb2"] } as ContextTurnContext["agent"],
    settings: null,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: null,
    query: { text: "how do refunds work?", embedding: [0.5, 0.25] },
    hostDeps: {},
    grant: null,
    kernelRetrieval: { identityTexts: [] },
    ...fields,
  }
}

beforeEach(() => {
  mockSearch.mockReset()
  mockSources.clear()
})

describe("reader", () => {
  it("captures the bases within the grant and the ceiling, and no reader while reading is off", async () => {
    const section = await byId("reader").produce(
      turn({
        grant: { schemaVersion: 1, knowledgeBases: { add: ["kb3"], remove: ["kb2"] } } as never,
        hostDeps: { knowledgeAccess: { allowedKnowledgeBaseIds: ["kb", "kb3"] } },
      })
    )
    const state = section!.sessionState as KnowledgeSessionState
    expect(section!.text).toBe("")
    expect(state.knowledgeBaseIds).toEqual(["kb", "kb3"])
    expect(state.knowledgeAccess).toEqual({ allowedKnowledgeBaseIds: ["kb", "kb3"] })
    expect(state.reader).toBeUndefined()
  })

  it("answers even for an agent without bases, so a wider capture is replaced", async () => {
    const section = await byId("reader").produce(turn({ agent: null }))
    expect((section!.sessionState as KnowledgeSessionState).knowledgeBaseIds).toEqual([])
  })

  it("builds a reader whose candidates come from the shared search over the run's bases", async () => {
    mockSources.set("pub", source("pub"))
    mockSources.set("unranked", source("unranked"))
    mockSearch.mockImplementation(
      async (input: { scopes: { kb: { authorizeSource: (s: KnowledgeBaseSource) => boolean } } }) => {
        expect(input.scopes.kb.authorizeSource(source("pub"))).toBe(true)
        expect(input.scopes.kb.authorizeSource(source("other", { knowledgeBaseId: "elsewhere" }))).toBe(
          false
        )
        return { hits: [{ domain: "kb", row: { id: "v-pub", sourceId: "pub" }, score: 2 }] }
      }
    )
    const section = await byId("reader").produce(
      turn({
        agent: { id: "agent-1", knowledgeBaseIds: ["kb"], knowledgeReading: { enabled: true } } as never,
      })
    )
    const state = section!.sessionState as KnowledgeSessionState
    expect(state.reader?.settings.enabled).toBe(true)
    const listed = await state.reader!.listDocuments({ query: "refunds" })
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "refunds",
        scopes: { kb: expect.objectContaining({ knowledgeBaseIds: ["kb"] }) },
        topK: 50,
        promptScope: { agentId: "agent-1" },
      })
    )
    expect(listed.candidateStrategy).toBe("retrieval")
    expect(listed.documents.map((document) => document.sourceId)).toEqual(["pub"])
  })
})

describe("contributions", () => {
  it("contributes only the reader: the turn's excerpts come from the retrieval module", () => {
    expect(contributions.map((contribution) => contribution.id)).toEqual(["reader"])
  })
})
