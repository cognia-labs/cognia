jest.mock("./api/read-memory", () => ({
  authorizeMemoryRead: jest.fn(),
  narrowReaderToCaller: jest.fn(),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(async () => ({ memory: {} })) }))
jest.mock("./runtime/build-deps", () => ({
  tryBuildMemoryDeps: jest.fn(),
  withPersonalMemoryVisibility: jest.fn(),
}))
jest.mock("./runtime/engine", () => ({ memoryEngine: { retrieveWithOutcome: jest.fn() } }))
jest.mock("@/lib/db/memories", () => ({ getMemory: jest.fn() }))
jest.mock("./lifecycle/rebuild-vectors", () => ({ rebuildMemoryVectors: jest.fn() }))

import { getMemory } from "@/lib/db/memories"
import { RetrievalDomainUnavailableError } from "@/lib/retrieval/domain-errors"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import { DEFAULT_MEMORY_CONFIG, type Memory } from "@cognia/plugin-contract/types/memory/memory"
import type { RetrievalScopeMap } from "@/types/modules/ports/retrieval-domain"
import { authorizeMemoryRead, narrowReaderToCaller } from "./api/read-memory"
import { rebuildMemoryVectors } from "./lifecycle/rebuild-vectors"
import { memoryEngine } from "./runtime/engine"
import { tryBuildMemoryDeps, withPersonalMemoryVisibility } from "./runtime/build-deps"
import { MEMORY_CORPUS_ID, port } from "./retrieval-domain"

function memory(id: string, text: string, over: Partial<Memory> = {}): Memory {
  return {
    id,
    text,
    type: "semantic",
    scope: "global",
    importance: 0.5,
    version: 3,
    status: "active",
    ...over,
  } as Memory
}

const scope: RetrievalScopeMap["memory"] = {
  workflowRunId: "run-1",
  executionRunId: "execution:workflow:run-1",
  sessionId: "s-1",
  policyCharacterId: "c-policy",
  characterId: "c-1",
  projectId: "p-1",
  types: ["semantic"],
}

const isAuthorized = jest.fn((m: Memory) => m.id !== "secret")
const markInjectedMemories = jest.fn(async () => undefined)
const loadCandidates = jest.fn(async () => [
  memory("m1", "prefers email"),
  memory("secret", "hidden"),
])

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(authorizeMemoryRead).mockResolvedValue({
    ok: true,
    caller: { principalId: "workflow:run-1" },
    read: { isAuthorized },
  } as never)
  jest.mocked(narrowReaderToCaller).mockImplementation((input) => ({ ...input }))
  jest.mocked(tryBuildMemoryDeps).mockResolvedValue({ loadCandidates } as never)
  jest
    .mocked(withPersonalMemoryVisibility)
    .mockImplementation((deps) => ({ ...deps, markInjectedMemories }) as never)
  jest.mocked(memoryEngine.retrieveWithOutcome).mockResolvedValue({
    hits: [
      { memory: memory("m1", "prefers email"), relevance: 0.9, score: 0.8 },
      { memory: memory("secret", "hidden"), relevance: 0.5, score: 0.4 },
    ],
    degraded: true,
    reasons: [{ code: "retrieval_timeout", stage: "vector", retryable: true }],
    trace: {} as never,
  })
})

const request = { query: " email ", candidates: 20, topK: 4 }

describe("searchRows", () => {
  it("reads as the run, governed by its trigger binding, within the reader it may narrow to", async () => {
    await port.searchRows(scope, undefined, request)
    expect(authorizeMemoryRead).toHaveBeenCalledWith({
      principalId: "workflow:run-1",
      transport: "workflow",
      sessionId: "s-1",
      policyCharacterId: "c-policy",
      policyProjectId: "p-1",
    })
    expect(narrowReaderToCaller).toHaveBeenCalledWith(
      { characterId: "c-1", projectId: "p-1" },
      { principalId: "workflow:run-1" }
    )
    expect(withPersonalMemoryVisibility).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      "execution:workflow:run-1"
    )
    const [input, deps] = jest.mocked(memoryEngine.retrieveWithOutcome).mock.calls[0]!
    expect(input).toMatchObject({
      queryText: "email",
      reader: { characterId: "c-1", projectId: "p-1" },
      topK: 4,
      relevanceFloor: DEFAULT_MEMORY_CONFIG.relevanceFloor,
      types: ["semantic"],
      recencyHalfLifeDays: DEFAULT_MEMORY_CONFIG.decayHalfLifeDays,
    })
    // Personal and project records alike: no corpus filter (D35).
    expect(input).not.toHaveProperty("claimFilter")
    // Candidates are authorized before they are scored.
    expect((await deps.loadCandidates({})).map((m) => m.id)).toEqual(["m1"])
  })

  it("hands over its own ranking, re-checked, and marks the run with what it read", async () => {
    const result = await port.searchRows(scope, undefined, request)
    expect(result.ranked).toBe(true)
    expect(result.reasons).toEqual(["retrieval_timeout"])
    expect(result.rows).toEqual([
      {
        id: "m1",
        sourceId: "m1",
        keywordText: "prefers email",
        content: "prefers email",
        tokenCount: expect.any(Number),
        citation: { sourceRevision: "v3", startOffset: 0, endOffset: 13 },
        score: 0.8,
      },
    ])
    expect(markInjectedMemories).toHaveBeenCalledWith(["m1"])
  })

  it("reports why the run may not read memory, before anything is searched", async () => {
    jest.mocked(authorizeMemoryRead).mockResolvedValue({ ok: false, reason: "disabled" })
    await expect(port.searchRows(scope, undefined, request)).rejects.toEqual(
      new RetrievalDomainUnavailableError("long-term memory is off")
    )
    jest.mocked(authorizeMemoryRead).mockResolvedValue({
      ok: true,
      caller: {},
      read: { isAuthorized },
    } as never)
    jest.mocked(narrowReaderToCaller).mockReturnValue(null)
    await expect(port.searchRows(scope, undefined, request)).rejects.toThrow(
      /outside the run's authorization/
    )
    jest.mocked(narrowReaderToCaller).mockImplementation((input) => ({ ...input }))
    jest.mocked(tryBuildMemoryDeps).mockResolvedValue(undefined)
    await expect(port.searchRows(scope, undefined, request)).rejects.toThrow(/unavailable/)
    expect(memoryEngine.retrieveWithOutcome).not.toHaveBeenCalled()
  })

  it("searches nothing for a blank query", async () => {
    const result = await port.searchRows(scope, undefined, { ...request, query: "  " })
    expect(result).toMatchObject({ rows: [], ranked: true })
    expect(authorizeMemoryRead).not.toHaveBeenCalled()
  })

  it("forwards policyProjectId even for a sessionless workflow bound to an isolated workspace (A4)", async () => {
    await port.searchRows(
      {
        workflowRunId: "run-isolated",
        executionRunId: "execution:workflow:run-isolated",
        projectId: "proj-isolated",
      },
      undefined,
      request
    )
    expect(authorizeMemoryRead).toHaveBeenCalledWith({
      principalId: "workflow:run-isolated",
      transport: "workflow",
      policyProjectId: "proj-isolated",
    })
  })
})

describe("rebuild", () => {
  it("is one corpus, its vector collection, rebuilt from the memories", async () => {
    await expect(port.listCorpora()).resolves.toEqual([{ corpusId: MEMORY_CORPUS_ID }])
    jest
      .mocked(rebuildMemoryVectors)
      .mockResolvedValue({ status: "rebuilt", sources: 2, failed: 0 })
    const signal = new AbortController().signal
    await expect(port.rebuildCorpus(MEMORY_CORPUS_ID, signal)).resolves.toEqual({
      status: "rebuilt",
      sources: 2,
      failed: 0,
    })
    expect(rebuildMemoryVectors).toHaveBeenCalledWith(signal)
    await expect(port.rebuildCorpus("memory:other", signal)).resolves.toEqual({ status: "gone" })
  })
})

describe("tools", () => {
  it("are offered only a workflow step's memory read, never a conversation's", () => {
    const ctx = (hostDeps: object) => ({ hostDeps }) as unknown as ContextTurnContext
    expect(port.tools!.scope(ctx({}))).toBeNull()
    expect(port.tools!.scope(ctx({ memoryRead: scope }))).toBe(scope)
  })

  it("name each hit by its memory, leaving out one forgotten since the search", async () => {
    jest
      .mocked(getMemory)
      .mockImplementation(async (id) =>
        id === "m1"
          ? memory("m1", "prefers email", { type: "episodic", scope: "workspace", importance: 0.7 })
          : memory(id, "gone", { status: "invalidated" })
      )
    const row = (id: string) => ({
      row: {
        id,
        sourceId: id,
        keywordText: "",
        content: "",
        tokenCount: 1,
        citation: { sourceRevision: "v1", startOffset: 0, endOffset: 0 },
      },
      score: 1,
    })
    const named = await port.tools!.describe([row("m1"), row("m2")], scope)
    expect([...named]).toEqual([
      [
        "m1",
        {
          source: "m1",
          title: "Memory (episodic)",
          details: { type: "episodic", scope: "workspace", importance: 0.7 },
        },
      ],
    ])
  })
})
