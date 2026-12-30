import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
} from "@cognia/plugin-contract/types/memory/memory"

const mockBuildClient = jest.fn()
const mockBuildAutoDeps = jest.fn()
const mockDistillEpisodes = jest.fn()
const mockListMemories = jest.fn()
const mockInvalidate = jest.fn()
const mockBind = jest.fn()
const mockAddWitnesses = jest.fn()
const mockAppendAudit = jest.fn()

jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: (...a: unknown[]) => mockBuildClient(...a),
}))
jest.mock("@/lib/memory/write/run-memory-extraction", () => ({
  buildAutoExtractionDeps: (...a: unknown[]) => mockBuildAutoDeps(...a),
}))
jest.mock("@/lib/memory/write/run-episodic-distill", () => ({
  distillEpisodes: (...a: unknown[]) => mockDistillEpisodes(...a),
}))
jest.mock("@/lib/db/memories", () => ({
  listMemories: (...a: unknown[]) => mockListMemories(...a),
  invalidateMemory: (...a: unknown[]) => mockInvalidate(...a),
  getMemory: async () => undefined,
}))
jest.mock("@/lib/db/memory-governance", () => ({
  bindMemoryGovernanceOutcome: (...a: unknown[]) => mockBind(...a),
  addMemoryWitnesses: (...a: unknown[]) => mockAddWitnesses(...a),
  appendMemoryAuditEvent: (...a: unknown[]) => mockAppendAudit(...a),
}))

import { buildEpisodicMaintenanceDeps } from "./build-maintenance-deps"

function cfg(over: Partial<MemoryConfig> = {}): MemoryConfig {
  return { ...DEFAULT_MEMORY_CONFIG, ...over }
}
const mockWrite = jest.fn()
const params = {
  job: { id: "job-1", sessionId: "session_1" },
  session: null,
  appSettings: null,
  withCanonicalWrite: <T>(write: () => Promise<T>) => {
    mockWrite()
    return write()
  },
  contaminationState: "clean" as const,
  roleByMessageId: new Map([
    ["u1", "user"],
    ["a1", "assistant"],
  ]),
}

beforeEach(() => {
  jest.clearAllMocks()
  mockBuildClient.mockReturnValue({ complete: jest.fn() })
  mockBuildAutoDeps.mockResolvedValue({ extract: jest.fn(), consolidate: jest.fn() })
})

describe("buildEpisodicMaintenanceDeps", () => {
  it("returns null when no LLM client is available", async () => {
    mockBuildClient.mockReturnValue(null)
    expect(await buildEpisodicMaintenanceDeps(params, cfg())).toBeNull()
  })

  it("returns null when the auto-extraction deps cannot be built", async () => {
    mockBuildAutoDeps.mockResolvedValue(null)
    expect(await buildEpisodicMaintenanceDeps(params, cfg())).toBeNull()
  })

  it("wires distill (client) + consolidate (reused) + decay (db)", async () => {
    const consolidate = jest.fn()
    mockBuildAutoDeps.mockResolvedValue({ extract: jest.fn(), consolidate })
    mockDistillEpisodes.mockResolvedValue([{ type: "episodic", text: "x", importance: 5 }])
    mockListMemories.mockResolvedValue([{ id: "m1" }])

    const deps = await buildEpisodicMaintenanceDeps(params, cfg())
    expect(deps).toBeDefined()
    expect(deps!.distillDeps.consolidate).toBe(consolidate)

    await deps!.distillDeps.distill([{ id: "u1", role: "user", text: "hi" }])
    expect(mockDistillEpisodes).toHaveBeenCalled()

    const active = await deps!.decayDeps.listActive("workspace", {
      projectId: "project_1",
      branch: "main",
    })
    expect(mockListMemories).toHaveBeenCalledWith({
      scope: "workspace",
      status: "active",
      projectId: "project_1",
      branch: "main",
      exactNamespace: true,
    })
    expect(active).toEqual([{ id: "m1" }])

    await deps!.decayDeps.invalidate("m1")
    expect(mockInvalidate).toHaveBeenCalledWith("m1")
  })

  it("wires recordDecay to one audit event per invalidated id", async () => {
    const deps = await buildEpisodicMaintenanceDeps(params, cfg())

    await deps!.recordDecay?.({ reason: "idle", memoryIds: ["m1", "m2"], sessionId: "s1" })

    expect(mockAppendAudit).toHaveBeenCalledTimes(2)
    expect(mockAppendAudit).toHaveBeenNthCalledWith(1, {
      action: "invalidated",
      memoryId: "m1",
      sessionId: "s1",
      reason: "idle",
    })
    expect(mockAppendAudit).toHaveBeenNthCalledWith(2, {
      action: "invalidated",
      memoryId: "m2",
      sessionId: "s1",
      reason: "idle",
    })
  })

  it("stamps the capacity reason distinctly from idle", async () => {
    const deps = await buildEpisodicMaintenanceDeps(params, cfg())
    await deps!.recordDecay?.({ reason: "capacity", memoryIds: ["m9"] })
    expect(mockAppendAudit).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: "m9", reason: "capacity" })
    )
  })

  const episode = (op: Record<string, unknown>, from: string[]) =>
    ({
      ...op,
      candidate: {
        type: "episodic",
        text: "Chose Postgres",
        importance: 6,
        sourceMessageIds: from,
      },
    }) as never
  const said = (messageId: string, sourceRole: string) => ({
    kind: "message",
    sourceId: messageId,
    messageId,
    sourceRole,
    sessionId: "session_1",
    contaminationState: "clean",
    reviewed: false,
  })

  it("rests an episode on the messages it cites, in the write that stores it", async () => {
    await buildEpisodicMaintenanceDeps(params, cfg())
    const [{ withCanonicalWrite, recordCanonicalOperation }] = mockBuildAutoDeps.mock.calls[0]
    expect(withCanonicalWrite).toBe(params.withCanonicalWrite)
    await recordCanonicalOperation(
      episode({ op: "ADD", memory: { id: "mem_1", type: "episodic", text: "Chose Postgres" } }, [
        "u1",
        "a1",
      ])
    )
    expect(mockBind).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryId: "mem_1",
        evidence: [said("u1", "user"), said("a1", "assistant")],
        audit: expect.objectContaining({ reason: "session_distillation" }),
      })
    )
  })

  it("records what was stored only once, and a restated episode as evidence only", async () => {
    const deps = await buildEpisodicMaintenanceDeps(params, cfg())
    const [{ recordCanonicalOperation }] = mockBuildAutoDeps.mock.calls[0]
    const added = episode({ op: "ADD", memory: { id: "mem_1", type: "episodic", text: "x" } }, [
      "u1",
    ])
    await recordCanonicalOperation(added)
    await deps!.recordDistillation?.([
      added,
      episode({ op: "NOOP", targetId: "mem_old" }, ["a1"]),
      { op: "NOOP" },
    ])
    expect(mockBind).toHaveBeenCalledTimes(1)
    expect(mockAddWitnesses.mock.calls).toEqual([["mem_old", [said("a1", "assistant")]]])
    expect(mockAppendAudit).not.toHaveBeenCalled()
  })

  it("opens no write when there is nothing to record", async () => {
    const deps = await buildEpisodicMaintenanceDeps(params, cfg())
    await deps!.recordDistillation?.([])
    expect(mockWrite).not.toHaveBeenCalled()
  })

  it("fails the pass when an episode's evidence cannot be stored", async () => {
    mockBind.mockRejectedValueOnce(new Error("db down"))
    await buildEpisodicMaintenanceDeps(params, cfg())
    const [{ recordCanonicalOperation }] = mockBuildAutoDeps.mock.calls[0]
    await expect(
      recordCanonicalOperation(
        episode({ op: "ADD", memory: { id: "mem_1", type: "episodic", text: "x" } }, ["u1"])
      )
    ).rejects.toThrow("db down")
  })
})
