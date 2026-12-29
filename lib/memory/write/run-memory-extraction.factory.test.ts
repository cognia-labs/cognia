/**
 * Coverage for `buildAutoExtractionDeps` — the real-wiring factory. All heavy
 * dependencies (LLM client, vector backend, Dexie, retriever, extractor,
 * consolidator) are mocked so we can assert the closures wire correctly without
 * a live backend.
 */

import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
} from "@cognia/plugin-contract/types/memory/memory"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import {
  type ConsolidateDeps,
  CONSOLIDATE_DECIDE_SYSTEM_PROMPT,
  MEMORY_EXTRACT_SYSTEM_PROMPT,
} from "@cognia/memory/write"

const mockResolveMemoryPolicy = jest.fn()
jest.mock("@/lib/memory/agent-policy", () => ({
  ...jest.requireActual("@/lib/memory/agent-policy"),
  resolvePersistedAgentMemoryPolicy: (...args: unknown[]) => mockResolveMemoryPolicy(...args),
}))

const mockBuildClient = jest.fn()
const mockTryBuildMemoryDeps = jest.fn()
const mockTryBuildMemoryVectorSink = jest.fn()
const mockWithPersonalMemoryVisibility = jest.fn((deps) => ({ ...deps, personalVisibility: true }))
const mockRetrieveMemories = jest.fn()
const mockCreateMemory = jest.fn()
const mockUpdateMemory = jest.fn()
const mockRecordVector = jest.fn(async (..._args: unknown[]) => ({ recorded: true }))
const mockInvalidateMemory = jest.fn()
const mockGetMemory = jest.fn()
const mockExtractMemories = jest.fn()
const mockConsolidate = jest.fn()

jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: (...a: unknown[]) => mockBuildClient(...a),
}))
jest.mock("@/lib/memory/runtime/build-deps", () => ({
  withPersonalMemoryVisibility: (...a: unknown[]) =>
    mockWithPersonalMemoryVisibility(...(a as [unknown])),
  tryBuildMemoryDeps: (...a: unknown[]) => mockTryBuildMemoryDeps(...a),
  tryBuildMemoryVectorSink: (...a: unknown[]) => mockTryBuildMemoryVectorSink(...a),
}))
jest.mock("@/lib/memory/runtime/engine", () => ({
  memoryEngine: { retrieve: (...a: unknown[]) => mockRetrieveMemories(...a) },
}))
jest.mock("@/lib/db/memories", () => ({
  createMemory: (...a: unknown[]) => mockCreateMemory(...a),
  updateMemory: (...a: unknown[]) => mockUpdateMemory(...a),
  recordMemoryVector: (...args: unknown[]) => mockRecordVector(...args),
  invalidateMemory: (...a: unknown[]) => mockInvalidateMemory(...a),
  getMemory: (...a: unknown[]) => mockGetMemory(...a),
}))
jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: () => ({
    databaseName: "test-db",
    databaseEpoch: 1,
    isActive: () => true,
    assertActive: () => undefined,
  }),
  getDb: () => ({
    memories: {},
    transaction: (_mode: string, _table: unknown, write: () => Promise<unknown>) => write(),
  }),
}))
jest.mock("@cognia/memory/write", () => ({
  ...jest.requireActual("@cognia/memory/write"),
  extractMemories: (...a: unknown[]) => mockExtractMemories(...a),
  consolidate: (...a: unknown[]) => mockConsolidate(...a),
  sameMemoryNamespace: () => true,
}))

import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import type { PromptDefinitionV1 } from "@/lib/prompts/types"
import {
  buildAutoExtractionDeps,
  MEMORY_CONSOLIDATE_PROMPT,
  MEMORY_EXTRACT_PROMPT,
} from "./run-memory-extraction"
import { memoryVectorDocId } from "@/lib/memory/runtime/vector-publication"

function cfg(over: Partial<MemoryConfig> = {}): MemoryConfig {
  return { ...DEFAULT_MEMORY_CONFIG, ...over }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockResolveMemoryPolicy.mockResolvedValue({
    canUpdate: true,
    canForget: true,
    writableScopes: ["global", "workspace", "agent", "character"],
  })
  mockBuildClient.mockReturnValue({ complete: jest.fn() })
  mockTryBuildMemoryDeps.mockResolvedValue({ loadCandidates: jest.fn(), loadProcedural: jest.fn() })
  mockTryBuildMemoryVectorSink.mockResolvedValue(undefined)
  mockRetrieveMemories.mockResolvedValue([{ memory: { id: "sim1" } }])
  mockCreateMemory.mockResolvedValue({
    id: "new1",
    text: "fact",
    scope: "global",
    status: "active",
  })
  mockGetMemory.mockResolvedValue({ id: "id1", scope: "global", status: "active" })
})

const params = { session: null, appSettings: null }

describe("buildAutoExtractionDeps", () => {
  it("returns null when no utility client can be built", async () => {
    mockBuildClient.mockReturnValue(null)
    expect(await buildAutoExtractionDeps(params, cfg())).toBeNull()
  })

  it("publishes a consolidated write with the origin it was asked for", async () => {
    let captured: ConsolidateDeps | undefined
    mockConsolidate.mockImplementation(async (_input, deps: ConsolidateDeps) => {
      captured = deps
      return { applied: [] }
    })
    const writeOrigin = { workflowId: "wf1", runId: "run1" }
    const deps = await buildAutoExtractionDeps({ ...params, writeOrigin }, cfg())
    await deps!.consolidate({ candidates: [], scope: "global", provenance: "system" })
    await captured!.persist({
      scope: "global",
      type: "semantic",
      text: "fact",
      importance: 6,
      provenance: "system",
    })
    expect(mockCreateMemory).toHaveBeenCalledWith(expect.objectContaining({ writeOrigin }))
  })

  it("wires extract to the extractor with the client", async () => {
    mockExtractMemories.mockResolvedValue([{ type: "semantic", text: "x", importance: 5 }])
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.extract({
      newPair: { userText: "u", assistantText: "a" },
      allowTypes: ["semantic"],
    })
    expect(mockExtractMemories).toHaveBeenCalled()
  })

  it("wires consolidate and its ConsolidateDeps closures", async () => {
    let captured: ConsolidateDeps | undefined
    mockConsolidate.mockImplementation(async (_input, deps: ConsolidateDeps) => {
      captured = deps
      return { applied: [] }
    })
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.consolidate({ candidates: [], scope: "global", provenance: "user" })
    expect(captured).toBeDefined()

    // findSimilar → retriever
    const similar = await captured!.findSimilar(
      { type: "semantic", text: "q", importance: 5 },
      {
        scope: "agent",
        projectId: "p1",
        agentId: "a1",
        branch: "main",
        pathPattern: "src",
      }
    )
    expect(mockWithPersonalMemoryVisibility).toHaveBeenCalledTimes(1)
    expect(mockRetrieveMemories.mock.calls.at(-1)?.[1]).toHaveProperty("personalVisibility", true)
    expect(mockRetrieveMemories).toHaveBeenCalledWith(
      expect.objectContaining({
        reader: {
          scope: "agent",
          projectId: "p1",
          agentId: "a1",
          branch: "main",
          pathPattern: "src",
        },
      }),
      expect.anything()
    )
    expect(similar).toEqual([{ id: "sim1" }])

    // persist → createMemory (no vector sink configured)
    const row = await captured!.persist({
      scope: "global",
      type: "semantic",
      text: "fact",
      importance: 6,
      provenance: "user",
    })
    expect(mockCreateMemory).toHaveBeenCalled()
    expect(row.id).toBe("new1")
    expect(mockUpdateMemory).not.toHaveBeenCalled() // no vectorDocId write without a sink

    // update / invalidate passthrough
    const guard = { expected: { scope: "global" as const } }
    await captured!.update("id1", "newtext", guard)
    expect(mockUpdateMemory).toHaveBeenCalledWith("id1", {
      text: "newtext",
      bumpVersion: true,
      revisionReason: "consolidation",
    })
    await captured!.invalidate("id1", { ...row, id: "sup1", scope: "global" }, guard)
    expect(mockInvalidateMemory).toHaveBeenCalledWith("id1", "sup1")
  })

  it("persist upserts the vector + stamps vectorDocId when a sink exists", async () => {
    const upsert = jest.fn(async () => undefined)
    mockTryBuildMemoryVectorSink.mockResolvedValue({ upsert })
    let captured: ConsolidateDeps | undefined
    mockConsolidate.mockImplementation(async (_i, deps: ConsolidateDeps) => {
      captured = deps
      return { applied: [] }
    })
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.consolidate({ candidates: [], scope: "global", provenance: "user" })

    await captured!.persist({
      scope: "global",
      type: "semantic",
      text: "fact",
      importance: 6,
      provenance: "user",
    })
    expect(upsert).toHaveBeenCalledWith(memoryVectorDocId("new1", "fact"), "fact")
    expect(mockRecordVector).toHaveBeenCalledWith("new1", "fact", {
      vectorDocId: memoryVectorDocId("new1", "fact"),
      vectorTextHash: hashContent("fact"),
    })
  })

  it("findSimilar returns [] when no memory deps are available", async () => {
    mockTryBuildMemoryDeps.mockResolvedValue(undefined)
    let captured: ConsolidateDeps | undefined
    mockConsolidate.mockImplementation(async (_i, deps: ConsolidateDeps) => {
      captured = deps
      return { applied: [] }
    })
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.consolidate({ candidates: [], scope: "global", provenance: "user" })
    const similar = await captured!.findSimilar(
      { type: "semantic", text: "q", importance: 5 },
      { scope: "global" }
    )
    expect(similar).toEqual([])
    expect(mockRetrieveMemories).not.toHaveBeenCalled()
  })

  it("persist survives a vector upsert failure (memory still returned)", async () => {
    const upsert = jest.fn(async () => {
      throw new Error("vector down")
    })
    mockTryBuildMemoryVectorSink.mockResolvedValue({ upsert })
    let captured: ConsolidateDeps | undefined
    mockConsolidate.mockImplementation(async (_i, deps: ConsolidateDeps) => {
      captured = deps
      return { applied: [] }
    })
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.consolidate({ candidates: [], scope: "global", provenance: "user" })
    const row = await captured!.persist({
      scope: "global",
      type: "semantic",
      text: "fact",
      importance: 6,
      provenance: "user",
    })
    expect(row.id).toBe("new1")
  })

  it("blocks PII at the update and vector-upsert boundary", async () => {
    const upsert = jest.fn(async () => undefined)
    mockTryBuildMemoryVectorSink.mockResolvedValue({ upsert })
    let captured: ConsolidateDeps | undefined
    mockConsolidate.mockImplementation(async (_i, deps: ConsolidateDeps) => {
      captured = deps
      return { applied: [] }
    })
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.consolidate({ candidates: [], scope: "global", provenance: "user" })
    await captured!.update("id1", "email bob@example.com", { expected: { scope: "global" } })
    expect(mockUpdateMemory).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()

    mockCreateMemory.mockResolvedValueOnce({ id: "unsafe", text: "email bob@example.com" })
    await captured!.persist({
      scope: "global",
      type: "semantic",
      text: "safe input",
      importance: 5,
      provenance: "user",
    })
    expect(upsert).not.toHaveBeenCalled()
  })
})

describe("buildAutoExtractionDeps — Prompt Center system prompts", () => {
  afterEach(() => {
    __setPromptOverrideSnapshotForTests(null)
    __resetPromptVerdictsForTests()
  })

  function publish(def: PromptDefinitionV1, body: string, revisionId: string): void {
    __setPromptOverrideSnapshotForTests(
      buildPromptOverrideSnapshot("test-db", [
        {
          bindingId: `pob-${revisionId}`,
          promptId: def.id,
          scope: "account",
          targetId: "",
          revisionId,
          body,
          contractVersion: def.contractVersion,
        },
      ])
    )
  }

  const turn = { newPair: { userText: "u", assistantText: "a" }, allowTypes: ["semantic" as const] }
  const consolidateInput = {
    candidates: [],
    scope: "global" as const,
    provenance: "user" as const,
  }

  it("passes the shipped prompts when nothing is overridden", async () => {
    __setPromptOverrideSnapshotForTests(buildPromptOverrideSnapshot("test-db", []))
    mockExtractMemories.mockResolvedValue([])
    mockConsolidate.mockResolvedValue({ applied: [] })
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.extract(turn)
    await deps!.consolidate(consolidateInput)
    expect(mockExtractMemories.mock.calls[0][0].systemPrompt).toBe(MEMORY_EXTRACT_SYSTEM_PROMPT)
    expect(mockConsolidate.mock.calls[0][1].decideSystemPrompt).toBe(
      CONSOLIDATE_DECIDE_SYSTEM_PROMPT
    )
  })

  it("sends a published extractor override", async () => {
    publish(MEMORY_EXTRACT_PROMPT, "Extract user facts. Return STRICT JSON only.", "por-mx-1")
    mockExtractMemories.mockResolvedValue([])
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.extract(turn)
    expect(mockExtractMemories.mock.calls[0][0]).toMatchObject({
      ...turn,
      systemPrompt: "Extract user facts. Return STRICT JSON only.",
    })
  })

  it("sends a published consolidation-judge override", async () => {
    publish(MEMORY_CONSOLIDATE_PROMPT, "Pick one memory op. Return STRICT JSON only.", "por-mc-1")
    mockConsolidate.mockResolvedValue({ applied: [] })
    const deps = await buildAutoExtractionDeps(params, cfg())
    await deps!.consolidate(consolidateInput)
    expect(mockConsolidate.mock.calls[0][1].decideSystemPrompt).toBe(
      "Pick one memory op. Return STRICT JSON only."
    )
  })
})

it("passes the resolved operation ceiling into consolidation", async () => {
  mockResolveMemoryPolicy.mockResolvedValueOnce({
    canUpdate: false,
    canForget: false,
    writableScopes: ["global"],
  })
  const deps = await buildAutoExtractionDeps(params, cfg())
  await deps!.consolidate({ candidates: [], scope: "global", provenance: "user" })
  const permissions = mockConsolidate.mock.calls.at(-1)![0].permissions
  expect(permissions).toMatchObject({ canUpdate: false, canForget: false })
  expect(permissions.scopeAllowed("update", "global")).toBe(false)
  expect(permissions.scopeAllowed("forget", "global")).toBe(false)
})

it("blocks canonical persist and update writes if the originating database scope retired mid-consolidation", async () => {
  let active = true
  const scope = {
    databaseName: "account-a",
    databaseEpoch: 1,
    isActive: () => active,
    assertActive: () => {
      if (!active) throw new Error("database scope changed from account-a to account-b")
    },
  }
  const deps = await buildAutoExtractionDeps({ ...params, databaseScope: scope }, cfg())
  mockConsolidate.mockImplementationOnce(async (_input, cDeps: ConsolidateDeps) => {
    active = false
    await expect(
      cDeps.persist({
        scope: "global",
        type: "semantic",
        text: "from account A",
        importance: 7,
        provenance: "external",
      })
    ).rejects.toThrow("database scope changed")
    await expect(
      cDeps.update("mem-1", "updated from A", { expected: { scope: "global" } })
    ).rejects.toThrow("database scope changed")
    return { applied: [] }
  })
  await deps!.consolidate({ candidates: [], scope: "global", provenance: "external" })
  expect(mockCreateMemory).not.toHaveBeenCalled()
  expect(mockUpdateMemory).not.toHaveBeenCalled()
})
