import type { ContextContribution, ContextTurnContext } from "@/lib/modules/manifest-types"
import type { ApplyMemoryContextDeps } from "@cognia/memory/retrieve"

const mockApplyMemory = jest.fn()
const mockApplyContinuity = jest.fn()
jest.mock("./runtime/engine", () => ({
  memoryEngine: {
    applyContext: (input: unknown) => mockApplyMemory(input),
    applyProjectContinuity: (input: unknown) => mockApplyContinuity(input),
  },
}))
const mockAudit = jest.fn(async (_event: unknown) => undefined)
jest.mock("@/lib/db/memory-governance", () => ({
  appendMemoryAuditEvent: (event: unknown) => mockAudit(event),
}))
// The personal visibility wrapper owns marking injected memories, as the real
// one does; its candidate filtering is pinned in `runtime/build-deps.test.ts`.
const mockMarkInjected = jest.fn(async (_ids: readonly string[]) => undefined)
const mockWithVisibility = jest.fn(
  (deps: ApplyMemoryContextDeps, _sessionId?: string, _executionRunId?: string) => ({
    ...deps,
    markInjectedMemories: mockMarkInjected,
  })
)
const mockNoteUsed = jest.fn()
jest.mock("./runtime/note-memories-used", () => ({
  noteMemoriesUsed: (ids: readonly string[]) => mockNoteUsed(ids),
}))
jest.mock("./runtime/build-deps", () => ({
  withPersonalMemoryVisibility: (
    deps: ApplyMemoryContextDeps,
    sessionId?: string,
    executionRunId?: string
  ) => mockWithVisibility(deps, sessionId, executionRunId),
}))

import { contributions, type RecallHandoff } from "./context"

const byId = (id: string) => contributions.find((c) => c.id === id) as ContextContribution
const recall = byId("recall")
const continuity = byId("continuity")

const memoryDeps = (): ApplyMemoryContextDeps => ({
  loadCandidates: async () =>
    [
      { id: "g", scope: "global" },
      { id: "w", scope: "workspace" },
    ] as never,
  loadProcedural: async () => [{ id: "p", scope: "character" }] as never,
})

function turn(fields: Partial<ContextTurnContext> = {}): ContextTurnContext {
  return {
    session: { id: "s1", projectId: "ws1" } as ContextTurnContext["session"],
    agent: { id: "agent-1", twinId: "twin-1" } as ContextTurnContext["agent"],
    settings: null,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: null,
    query: { text: "what did we decide about releases?", embedding: [0.5] },
    hostDeps: {
      memory: memoryDeps(),
      memoryQuery: "what did we decide about releases?",
      memoryScope: { branch: "main", path: "docs/release.md" },
    },
    grant: null,
    kernelRetrieval: { identityTexts: ["twin text"] },
    ...fields,
  }
}

const recallResult = {
  systemPromptSection: "## What you remember\n- releases ship on Tuesday",
  retrievedMemories: [
    {
      id: "m1",
      type: "semantic",
      text: "releases ship on Tuesday",
      score: 0.9,
      evidenceState: "fresh",
      reviewStatus: "approved",
      extra: "dropped",
    },
  ],
  proceduralCount: 0,
  withheldCount: 0,
  budget: { limit: 800, used: 300, truncated: false },
  degraded: false,
  snapshot: { status: "prepared", memoryRefs: [{ id: "m1" }] },
}

const continuityResult = {
  systemPromptSection: "## Project history\n- tag before release",
  claims: [{ id: "c1", kind: "decision", text: "tag before release", relevance: 0.8 }],
  withheldCount: 0,
  budget: { limit: 900, used: 100, truncated: false },
  weak: false,
  degraded: false,
}

beforeEach(() => {
  mockApplyMemory.mockReset()
  mockApplyContinuity.mockReset()
  mockAudit.mockClear()
  mockMarkInjected.mockClear()
  mockNoteUsed.mockClear()
  mockWithVisibility.mockClear()
})

it("declares recall and continuity as turn sections in their slots, continuity after recall", () => {
  expect(contributions.map((c) => c.id)).toEqual(["recall", "continuity"])
  expect(recall).toMatchObject({ cache: "turn", slot: "memory", deadlineMs: 15_000 })
  expect(continuity).toMatchObject({
    cache: "turn",
    slot: "continuity",
    after: "recall",
    deadlineMs: 15_000,
  })
})

describe("recall", () => {
  it("marks only the snapshot's injected facts and procedures before returning context", async () => {
    mockApplyMemory.mockResolvedValue({
      ...recallResult,
      snapshot: { memoryRefs: [{ id: "fact" }, { id: "procedure" }] },
    })
    await recall.produce(turn({ hostDeps: { memory: memoryDeps(), memoryQuery: "releases" } }))
    expect(mockMarkInjected).toHaveBeenCalledWith(["fact", "procedure"])
    expect(mockNoteUsed.mock.calls).toEqual([[["fact", "procedure"]]])
    mockApplyMemory.mockResolvedValue({ ...recallResult, systemPromptSection: null })
    mockMarkInjected.mockClear()
    mockNoteUsed.mockClear()
    await recall.produce(turn({ hostDeps: { memory: memoryDeps(), memoryQuery: "releases" } }))
    expect(mockMarkInjected).not.toHaveBeenCalled()
    expect(mockNoteUsed).not.toHaveBeenCalled()
  })

  it("withholds context when its personal marks cannot commit", async () => {
    mockApplyMemory.mockResolvedValue({
      ...recallResult,
      snapshot: { memoryRefs: [{ id: "fact" }] },
    })
    mockMarkInjected.mockRejectedValueOnce(new Error("mark unavailable"))
    await expect(
      recall.produce(turn({ hostDeps: { memory: memoryDeps(), memoryQuery: "releases" } }))
    ).rejects.toThrow("mark unavailable")
  })

  it("recalls for the agent's namespace, deduplicates against the twin, and hands its budget on", async () => {
    mockApplyMemory.mockResolvedValue(recallResult)
    const section = await recall.produce(turn())
    expect(section).toEqual({
      text: recallResult.systemPromptSection,
      handoff: { limit: 800, used: 300 },
      sources: {
        retrievedMemories: [
          {
            id: "m1",
            type: "semantic",
            text: "releases ship on Tuesday",
            score: 0.9,
            evidenceState: "fresh",
            reviewStatus: "approved",
          },
        ],
        proceduralCount: 0,
        withheldCount: 0,
        budget: recallResult.budget,
        degraded: false,
        snapshot: { status: "prepared", memoryRefs: [{ id: "m1" }] },
      },
    })
    const input = mockApplyMemory.mock.calls[0][0]
    expect(input).toMatchObject({
      userMessage: "what did we decide about releases?",
      reader: {
        characterId: "agent-1",
        projectId: "ws1",
        agentId: "twin:twin-1",
        branch: "main",
        path: "docs/release.md",
      },
      twinChunkTexts: ["twin text"],
      precomputedQueryEmbedding: [0.5],
    })
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "recall-allowed", sessionId: "s1" })
    )
  })

  it("names the targeted agent's namespace ahead of the twin's", async () => {
    mockApplyMemory.mockResolvedValue(recallResult)
    await recall.produce(
      turn({
        hostDeps: {
          memory: memoryDeps(),
          memoryQuery: "q",
          memoryScope: { targetAgentId: "claude-code" },
        },
      })
    )
    expect(mockApplyMemory.mock.calls[0][0].reader.agentId).toBe("claude-code")
  })

  it("hands its budget on even with no text, and reports nothing for an empty recall", async () => {
    mockApplyMemory.mockResolvedValue({
      ...recallResult,
      systemPromptSection: null,
      retrievedMemories: [],
    })
    expect(await recall.produce(turn())).toEqual({
      text: "",
      handoff: { limit: 800, used: 300 },
    })
  })

  it("narrows candidates and procedures to the agent's readable scopes", async () => {
    mockApplyMemory.mockResolvedValue(recallResult)
    await recall.produce(
      turn({
        agent: {
          id: "agent-1",
          memoryPolicy: { readableScopes: ["workspace"] },
        } as never,
      })
    )
    const { deps } = mockApplyMemory.mock.calls[0][0]
    expect((await deps.loadCandidates()).map((m: { id: string }) => m.id)).toEqual(["w"])
    expect(await deps.loadProcedural()).toEqual([])
  })

  it("does not run without memory deps or a memory query", async () => {
    expect(await recall.produce(turn({ hostDeps: { memoryQuery: "q" } }))).toBeNull()
    expect(await recall.produce(turn({ hostDeps: { memory: memoryDeps() } }))).toBeNull()
    expect(
      await recall.produce(turn({ hostDeps: { memory: memoryDeps(), memoryQuery: "  " } }))
    ).toBeNull()
    expect(mockApplyMemory).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("records a denied recall and recalls nothing when the agent may not recall", async () => {
    const section = await recall.produce(
      turn({ agent: { id: "agent-1", memoryPolicy: { operations: { recall: false } } } as never })
    )
    expect(section).toBeNull()
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "recall-denied" }))
    expect(mockApplyMemory).not.toHaveBeenCalled()
  })
})

describe("continuity", () => {
  // Project continuity is off unless the person turned it on.
  const on = {
    memory: { enableProjectContinuity: true },
  } as unknown as ContextTurnContext["settings"]
  const withPrior = (prior: RecallHandoff | undefined) =>
    prior === undefined ? turn({ settings: on }) : { ...turn({ settings: on }), prior }

  it("marks only claims actually assembled into project continuity", async () => {
    mockApplyContinuity.mockResolvedValue(continuityResult)
    await continuity.produce(
      turn({ settings: on, hostDeps: { memory: memoryDeps(), memoryQuery: "releases" } })
    )
    expect(mockMarkInjected).toHaveBeenCalledWith(["c1"])
    expect(mockNoteUsed.mock.calls).toEqual([[["c1"]]])
  })

  it("borrows what recall left unspent and reports the claims", async () => {
    mockApplyContinuity.mockResolvedValue(continuityResult)
    const section = await continuity.produce(withPrior({ limit: 800, used: 300 }))
    expect(section).toEqual({
      text: continuityResult.systemPromptSection,
      sources: {
        claims: continuityResult.claims,
        withheldCount: 0,
        budget: continuityResult.budget,
        weak: false,
        degraded: false,
      },
    })
    const borrowed = mockApplyContinuity.mock.calls[0][0]
    expect(borrowed).toMatchObject({
      userMessage: "what did we decide about releases?",
      // The same reader recall uses, so both sections settle a key the same way.
      reader: {
        characterId: "agent-1",
        projectId: "ws1",
        agentId: "twin:twin-1",
        branch: "main",
        path: "docs/release.md",
      },
      precomputedQueryEmbedding: [0.5],
    })
    await continuity.produce(withPrior(undefined))
    const alone = mockApplyContinuity.mock.calls[1][0]
    // Without a handoff the personal budget counts as spent: nothing to borrow.
    expect(borrowed.maxTokens).toBeGreaterThan(alone.maxTokens)
  })

  it("does not run while off, or without a workspace, query terms, or workspace scope", async () => {
    expect(await continuity.produce(turn())).toBeNull()
    expect(
      await continuity.produce(turn({ settings: on, session: { id: "s1" } as never }))
    ).toBeNull()
    expect(
      await continuity.produce(
        turn({ settings: on, hostDeps: { memory: memoryDeps(), memoryQuery: "the and of" } })
      )
    ).toBeNull()
    expect(
      await continuity.produce(
        turn({
          settings: on,
          agent: { id: "agent-1", memoryPolicy: { readableScopes: ["global"] } } as never,
        })
      )
    ).toBeNull()
    expect(mockApplyContinuity).not.toHaveBeenCalled()
  })
})

describe("recall and continuity together, with the real engine", () => {
  const { memoryEngine } = jest.requireActual<typeof import("./runtime/engine")>("./runtime/engine")
  const on = (memory: Record<string, unknown> = {}) =>
    ({
      memory: { enableProjectContinuity: true, relevanceFloor: 0, ...memory },
    }) as unknown as ContextTurnContext["settings"]
  const row = (id: string, fields: Record<string, unknown>) => ({
    id,
    type: "semantic",
    scope: "workspace",
    projectId: "ws1",
    importance: 0.5,
    confidence: 0.9,
    status: "active",
    reviewStatus: "approved",
    createdAt: 1,
    updatedAt: 1,
    lastAccessedAt: 1,
    accessCount: 0,
    version: 1,
    ...fields,
  })
  const turnWith = (rows: unknown[], settings = on()) =>
    turn({
      settings,
      kernelRetrieval: { identityTexts: [] },
      query: { text: "which compiler language do we use?", embedding: null },
      hostDeps: {
        memory: { loadCandidates: async () => rows as never, loadProcedural: async () => [] },
        memoryQuery: "which compiler language do we use?",
      },
    })
  const produceBoth = async (ctx: ContextTurnContext) => {
    const personal = await recall.produce(ctx)
    const project = await continuity.produce({ ...ctx, prior: personal?.handoff } as never)
    return { personal: personal?.text ?? "", project: project?.text ?? "" }
  }

  beforeEach(() => {
    mockApplyMemory.mockImplementation((input) => memoryEngine.applyContext(input))
    mockApplyContinuity.mockImplementation((input) => memoryEngine.applyProjectContinuity(input))
  })

  it("gives one current answer to one key across both sections", async () => {
    const claim = row("claim", {
      key: "compiler",
      text: "the compiler language is Rust",
      projectMemoryKind: "decision",
    })
    const own = row("own", {
      key: "Compiler",
      text: "the compiler language is C#",
      scope: "agent",
      projectId: undefined,
      agentId: "twin:twin-1",
    })
    const both = await produceBoth(turnWith([claim, own]))
    expect(both.personal).toContain("C#")
    expect(both.project).not.toContain("Rust")
    // Without the more specific row the workspace answer is the current one.
    const alone = await produceBoth(turnWith([claim]))
    expect(alone.project).toContain("Rust")
  })

  it("counts nothing when the budget holds nothing, and only what a section carried", async () => {
    const facts = ["a", "b", "c"].map((id) =>
      row(id, {
        text: `compiler language note ${id}`,
        projectMemoryKind: "decision",
      })
    )
    await produceBoth(turnWith(facts, on({ recallTokenBudget: 1, projectRecallTokenBudget: 1 })))
    expect(mockNoteUsed).not.toHaveBeenCalled()

    await produceBoth(turnWith(facts, on({ projectRecallTopK: 1 })))
    expect(mockNoteUsed).toHaveBeenCalledTimes(1)
    expect(mockNoteUsed.mock.calls[0][0]).toHaveLength(1)
  })
})

describe("personal visibility", () => {
  const on = {
    memory: { enableProjectContinuity: true },
  } as unknown as ContextTurnContext["settings"]

  it("wraps the caller's deps once per turn for its Host identity, shared by recall and continuity", async () => {
    mockApplyMemory.mockResolvedValue(recallResult)
    mockApplyContinuity.mockResolvedValue(continuityResult)
    const raw = memoryDeps()
    const ctx = turn({
      settings: on,
      hostDeps: {
        memory: raw,
        memoryQuery: "what did we decide about releases?",
        memoryVisibility: { sessionId: "s1", executionRunId: "run-1" },
      },
    })
    await recall.produce(ctx)
    await continuity.produce({ ...ctx, prior: { limit: 800, used: 300 } })
    expect(mockWithVisibility).toHaveBeenCalledTimes(1)
    expect(mockWithVisibility).toHaveBeenCalledWith(raw, "s1", "run-1")
    const wrapped = mockWithVisibility.mock.results[0].value
    for (const apply of [mockApplyMemory, mockApplyContinuity])
      expect(apply.mock.calls[0][0].deps.markInjectedMemories).toBe(wrapped.markInjectedMemories)
  })

  it("reads every recall candidate through the visibility-wrapped deps", async () => {
    mockApplyMemory.mockResolvedValue(recallResult)
    mockWithVisibility.mockImplementationOnce((deps) => ({
      ...deps,
      markInjectedMemories: mockMarkInjected,
      // The wrapper withholds the global memory this Host identity may not read.
      loadCandidates: async () => [{ id: "w", scope: "workspace" }] as never,
    }))
    await recall.produce(turn())
    const scoped = mockApplyMemory.mock.calls[0][0].deps as ApplyMemoryContextDeps
    expect((await scoped.loadCandidates({})).map((memory) => memory.id)).toEqual(["w"])
  })

  it("wraps each turn afresh, without an identity when the caller named none", async () => {
    mockApplyMemory.mockResolvedValue(recallResult)
    const raw = memoryDeps()
    await recall.produce(
      turn({
        hostDeps: { memory: raw, memoryQuery: "q", memoryVisibility: { sessionId: "s1" } },
      })
    )
    await recall.produce(turn({ hostDeps: { memory: raw, memoryQuery: "q" } }))
    expect(mockWithVisibility.mock.calls).toEqual([
      [raw, "s1", undefined],
      [raw, undefined, undefined],
    ])
  })

  it("recalls nothing when the visibility wrapper cannot be applied", async () => {
    mockWithVisibility.mockImplementationOnce(() => {
      throw new Error("visibility unavailable")
    })
    await expect(recall.produce(turn())).rejects.toThrow("visibility unavailable")
    expect(mockApplyMemory).not.toHaveBeenCalled()
  })
})
