import { createMemoryEngine } from "./engine"
import type { MemoryRetrieverDeps } from "./retrieve/retriever"
import { createVectorWorkBudget } from "./retrieve/vector-work-budget"
import type { Memory } from "./types/memory"

const NOW = 1_700_000_000_000

function mem(id: string, text: string, over: Partial<Memory> = {}): Memory {
  return {
    id,
    scope: "global",
    type: "semantic",
    text,
    tags: [],
    importance: 5,
    createdAt: NOW,
    updatedAt: NOW,
    lastAccessedAt: NOW,
    accessCount: 0,
    version: 1,
    status: "active",
    pinned: false,
    provenance: "user",
    ...(over.vectorDocId ? { vectorTextHash: "current" } : {}),
    ...over,
  }
}

const input = { queryText: "pnpm", topK: 5, relevanceFloor: 0, now: NOW }

describe("createMemoryEngine", () => {
  it("keeps the lexical index of one instance away from another", async () => {
    const deps: MemoryRetrieverDeps = { loadCandidates: async () => [mem("a", "pnpm")] }
    const first = createMemoryEngine()
    const second = createMemoryEngine()

    expect((await first.retrieveWithOutcome(input, deps)).trace.cacheHit).toBe(false)
    expect((await first.retrieveWithOutcome(input, deps)).trace.cacheHit).toBe(true)
    expect((await second.retrieveWithOutcome(input, deps)).trace.cacheHit).toBe(false)
  })

  it("counts vector lookups of every engine against the budget they share", async () => {
    const vectorWork = createVectorWorkBudget(1)
    const busy = createMemoryEngine({ vectorWork })
    const waiting = createMemoryEngine({ vectorWork })
    const separate = createMemoryEngine()
    let finish!: (hits: { id: string; score: number }[]) => void
    const depsWith = (vectorSearch: MemoryRetrieverDeps["vectorSearch"]): MemoryRetrieverDeps => ({
      loadCandidates: async () => [mem("a", "pnpm", { vectorDocId: "v" })],
      vectorSearch,
    })
    const request = { ...input, precomputedQueryEmbedding: [0.1] }

    const started = busy.retrieve(
      request,
      depsWith(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    const search = jest.fn(async () => [])
    expect((await waiting.retrieveWithOutcome(request, depsWith(search))).reasons[0].code).toBe(
      "retrieval_timeout"
    )
    expect(search).not.toHaveBeenCalled()
    expect((await separate.retrieveWithOutcome(request, depsWith(search))).reasons).toEqual([])
    expect(search).toHaveBeenCalledTimes(1)

    finish([])
    await started
  })

  it("builds both prompt sections through its own retriever", async () => {
    const engine = createMemoryEngine()
    const deps = {
      loadCandidates: async () => [
        mem("personal", "the user prefers pnpm"),
        mem("claim", "the build uses pnpm", {
          scope: "workspace",
          projectId: "p1",
          projectMemoryKind: "state",
        }),
      ],
      loadProcedural: async () => [],
    }
    const context = await engine.applyContext({
      userMessage: "pnpm",
      topK: 5,
      relevanceFloor: 0,
      now: NOW,
      deps,
    })
    expect(context.retrievedMemories.map((memory) => memory.id)).toEqual(["personal"])

    const continuity = await engine.applyProjectContinuity({
      userMessage: "pnpm",
      reader: { projectId: "p1" },
      topK: 5,
      relevanceFloor: 0,
      maxTokens: 500,
      now: NOW,
      deps,
    })
    expect(continuity.claims.map((claim) => claim.id)).toEqual(["claim"])
  })
})
