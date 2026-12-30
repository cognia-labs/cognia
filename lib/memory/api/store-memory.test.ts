/** @jest-environment jsdom */
import { storeExternalMemory, storeMemoryCore, clampImportance } from "./store-memory"
import { withConsolidationTarget } from "@/lib/memory/write/guarded-consolidation-write"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"

jest.mock("@/lib/memory/write/guarded-consolidation-write", () => ({
  withConsolidationTarget: jest.fn(async (_id, _guard, _operation, write) => {
    await write()
    return { ok: true }
  }),
}))

const mockGetSettings = jest.fn()
jest.mock("@/lib/db/settings", () => ({
  getSettings: () => mockGetSettings(),
}))

const mockConsolidate = jest.fn()
const mockBuildDeps = jest.fn()
jest.mock("@/lib/memory/write/run-memory-extraction", () => ({
  buildAutoExtractionDeps: (...args: unknown[]) => mockBuildDeps(...(args as [])),
}))

const mockCreateMemory = jest.fn()
const mockUpdateMemory = jest.fn()
jest.mock("@/lib/db/memories", () => ({
  createMemory: (...args: unknown[]) => mockCreateMemory(...(args as [])),
  updateMemory: (...args: unknown[]) => mockUpdateMemory(...(args as [])),
}))

const mockVectorSink = jest.fn()
jest.mock("@/lib/memory/runtime/build-deps", () => ({
  tryBuildMemoryVectorSink: (...args: unknown[]) => mockVectorSink(...(args as [])),
}))

const mockAppendAudit = jest.fn()
jest.mock("@/lib/db/memory-governance", () => ({
  createMemoryEvidence: jest.fn(async () => ({ id: "evidence" })),
  appendMemoryAuditEvent: (...args: unknown[]) => mockAppendAudit(...(args as [])),
}))

const mockRecordCorroboration = jest.fn()
jest.mock("@/lib/memory/lifecycle/record-memory-outcome", () => ({
  recordMemoryCorroboration: (...args: unknown[]) => mockRecordCorroboration(...args),
}))

const mockNoteVectorFailure = jest.fn()
jest.mock("@/lib/memory/lifecycle/enqueue-reconcile", () => ({
  noteMemoryVectorFailure: (...args: unknown[]) => mockNoteVectorFailure(...args),
}))

const mockReserve = jest.fn()
const mockAwaitOp = jest.fn()
const mockRecordOp = jest.fn()
const mockReleaseOp = jest.fn()
const mockReconcileOp = jest.fn()
const mockMarkInFlight = jest.fn(() => () => undefined)
const mockWithStoreTx = jest.fn(async <T>(apply: () => Promise<T>) => apply())
const mockRequestHash = jest.fn(async () => "req-hash")
jest.mock("@/lib/db/memory-operations", () => ({
  reserveMemoryOperation: (...args: unknown[]) => mockReserve(...(args as [])),
  awaitMemoryOperation: (...args: unknown[]) => mockAwaitOp(...(args as [])),
  recordMemoryOperation: (...args: unknown[]) => mockRecordOp(...(args as [])),
  releaseMemoryOperation: (...args: unknown[]) => mockReleaseOp(...(args as [])),
  reconcilePendingMemoryOperation: (...args: unknown[]) => mockReconcileOp(...(args as [])),
  markMemoryOperationInFlight: (...args: unknown[]) => mockMarkInFlight(...(args as [])),
  withMemoryStoreTransaction: (...args: unknown[]) =>
    mockWithStoreTx(...(args as [() => Promise<unknown>])),
  clearStagedMemoryOperation: () => undefined,
  stageAppliedMemoryOperation: () => undefined,
  memoryOperationRequestHash: (...args: unknown[]) => mockRequestHash(...(args as [])),
}))

const mockResolvePolicy = jest.fn()
jest.mock("@/lib/memory/agent-policy", () => ({
  resolvePersistedAgentMemoryPolicy: (...args: unknown[]) => mockResolvePolicy(...args),
  scopeAllowedByAgentMemoryPolicy: (
    policy: {
      canCreate: boolean
      canUpdate: boolean
      canForget: boolean
      writableScopes: string[]
    },
    operation: string,
    scope: string
  ) =>
    (operation === "update"
      ? policy.canUpdate
      : operation === "forget"
        ? policy.canForget
        : policy.canCreate) && policy.writableScopes.includes(scope),
}))

const PII_TEXT = "reach me at bob@example.com"
const ATTRIBUTION = { channel: "plugin" as const, pluginId: "com.example.notes" }

it("rejects a revoked principal before replaying a stored operation receipt", async () => {
  mockGetSettings.mockResolvedValue({ memory: { principalGrants: { "plugin:p": { scopes: [] } } } })
  const result = await storeExternalMemory(
    { text: "fact", operationId: "already-applied" },
    ATTRIBUTION,
    { principalId: "plugin:p", transport: "plugin" }
  )
  expect(result).toEqual({ ok: false, reason: "unauthorized_namespace" })
  expect(mockReserve).not.toHaveBeenCalled()
  expect(mockConsolidate).not.toHaveBeenCalled()
})

beforeEach(() => {
  jest.clearAllMocks()
  mockGetSettings.mockResolvedValue({ memory: { enabled: true } })
  mockConsolidate.mockResolvedValue({
    applied: [{ op: "ADD", memory: { id: "mem_added" }, candidate: { type: "semantic" } }],
  })
  mockBuildDeps.mockResolvedValue({ consolidate: mockConsolidate })
  mockCreateMemory.mockResolvedValue({ id: "mem_new", text: "stored" })
  mockVectorSink.mockResolvedValue(undefined)
  // Must be re-armed every test: `clearAllMocks` wipes call data but keeps a
  // `mockRejectedValue` set by an earlier case, and a bare jest.fn() returns
  // undefined — which the `.catch(...)` on the audit call would blow up on.
  mockAppendAudit.mockResolvedValue(undefined)
  mockRecordCorroboration.mockResolvedValue(undefined)
  mockResolvePolicy.mockResolvedValue({
    canCreate: true,
    canUpdate: true,
    canForget: true,
    writableScopes: ["global", "workspace", "character", "agent"],
  })
  mockReserve.mockResolvedValue({ state: "reserved" })
  mockAwaitOp.mockResolvedValue(undefined)
  mockRecordOp.mockResolvedValue(undefined)
  mockReleaseOp.mockResolvedValue(undefined)
  mockReconcileOp.mockResolvedValue({ state: "in_flight" })
  mockMarkInFlight.mockImplementation(() => () => undefined)
  mockWithStoreTx.mockImplementation(async (apply) => apply())
})

describe("clampImportance", () => {
  it("defaults to 7 and clamps into 1..10", () => {
    expect(clampImportance(undefined)).toBe(7)
    expect(clampImportance(Number.NaN)).toBe(7)
    expect(clampImportance(42)).toBe(10)
    expect(clampImportance(-3)).toBe(1)
    expect(clampImportance(5.6)).toBe(6)
  })
})

describe("storeMemoryCore", () => {
  it("keeps a moved-target downgrade as a conflict draft and audits its reason", async () => {
    mockResolvePolicy.mockResolvedValueOnce({
      canCreate: true,
      canUpdate: true,
      canForget: true,
      writableScopes: ["workspace"],
    })
    mockConsolidate.mockResolvedValueOnce({
      applied: [
        {
          op: "CONFLICT",
          memory: { id: "draft" },
          targetId: "moved",
          reason: "target_moved",
        },
      ],
    })
    const result = await storeMemoryCore({
      text: "new fact",
      scope: "workspace",
      projectId: "p1",
      provenance: "explicit",
    })
    expect(result).toMatchObject({ ok: true, memoryId: "draft", applied: ["CONFLICT"] })
    expect(mockUpdateMemory).not.toHaveBeenCalledWith("moved", expect.anything())
    expect(mockUpdateMemory).toHaveBeenCalledWith(
      "draft",
      expect.objectContaining({ reviewStatus: "conflict" })
    )
    expect(mockAppendAudit).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: "draft", action: "conflict", reason: "target_moved" })
    )
    expect(withConsolidationTarget).toHaveBeenCalledWith(
      "draft",
      {
        expected: expect.objectContaining({ scope: "workspace", projectId: "p1" }),
      },
      "update",
      expect.any(Function),
      expect.objectContaining({ assertActive: expect.any(Function) })
    )
  })

  it("hands the workflow run behind a write to whichever path writes the row", async () => {
    const writeOrigin = { workflowId: "wf1", runId: "run1", chainDepth: 1 }
    await storeMemoryCore({ text: "a fact", provenance: "system", writeOrigin })
    expect(mockBuildDeps).toHaveBeenCalledWith(
      expect.objectContaining({ writeOrigin }),
      expect.anything()
    )

    mockBuildDeps.mockResolvedValueOnce(null)
    await storeMemoryCore({ text: "a fact", provenance: "system", writeOrigin })
    expect(mockCreateMemory).toHaveBeenCalledWith(expect.objectContaining({ writeOrigin }))
  })

  it("rejects empty text and scopes missing their required identity", async () => {
    await expect(storeMemoryCore({ text: "  ", provenance: "system" })).rejects.toThrow(
      /non-empty 'text'/
    )
    await expect(
      storeMemoryCore({ text: "x", scope: "character", provenance: "system" })
    ).rejects.toThrow(/'characterId' is required/)
    await expect(
      storeMemoryCore({ text: "x", scope: "workspace", provenance: "system" })
    ).rejects.toThrow(/'projectId' is required/)
    await expect(
      storeMemoryCore({ text: "x", scope: "agent", provenance: "system" })
    ).rejects.toThrow(/'agentId' is required/)
  })

  it("rejects procedural memories from untrusted provenance", async () => {
    await expect(
      storeMemoryCore({ text: "always use pnpm", type: "procedural", provenance: "external" })
    ).rejects.toThrow(/user\/explicit provenance/)
    await expect(
      storeMemoryCore({ text: "always use pnpm", type: "procedural", provenance: "system" })
    ).rejects.toThrow(/user\/explicit provenance/)
    // Explicit stays allowed (the /remember + workflow-explicit path).
    const result = await storeMemoryCore({
      text: "always use pnpm",
      type: "procedural",
      provenance: "explicit",
    })
    expect(result.ok).toBe(true)
  })

  it("enforces the acting Agent create permission and writable scopes", async () => {
    mockResolvePolicy.mockResolvedValue({ canCreate: false, writableScopes: ["global"] })
    await expect(
      storeMemoryCore({
        text: "safe fact",
        provenance: "explicit",
        policyCharacterId: "agent-1",
      })
    ).resolves.toEqual({ ok: false, reason: "policy_denied" })

    mockResolvePolicy.mockResolvedValue({ canCreate: true, writableScopes: ["character"] })
    await expect(
      storeMemoryCore({
        text: "safe fact",
        provenance: "explicit",
        policyCharacterId: "agent-1",
        scope: "global",
      })
    ).resolves.toEqual({ ok: false, reason: "scope_denied" })
  })

  it("returns policy results for disabled / temporary / PII", async () => {
    mockGetSettings.mockResolvedValue({ memory: { enabled: false } })
    expect(await storeMemoryCore({ text: "x", provenance: "system" })).toEqual({
      ok: false,
      reason: "disabled",
    })
    mockGetSettings.mockResolvedValue({ memory: { enabled: true, temporary: true } })
    expect(await storeMemoryCore({ text: "x", provenance: "system" })).toEqual({
      ok: false,
      reason: "temporary",
    })
    mockGetSettings.mockResolvedValue({ memory: { enabled: true } })
    expect(await storeMemoryCore({ text: PII_TEXT, provenance: "system" })).toEqual({
      ok: false,
      reason: "pii_blocked",
    })
    expect(mockConsolidate).not.toHaveBeenCalled()
  })

  it("audits a PII block so the settings pane can count withheld writes", async () => {
    // The block used to return silently, leaving no record anywhere — the only
    // reason "N writes withheld" is reportable at all.
    await storeMemoryCore({
      text: PII_TEXT,
      provenance: "system",
      source: { sessionId: "s1" },
    })

    expect(mockAppendAudit).toHaveBeenCalledWith({
      action: "learn-denied",
      sessionId: "s1",
      reason: "pii_blocked",
      metadata: { provenance: "system", type: "semantic" },
    })
  })

  it("audits a PII block that survives redaction on the redact path", async () => {
    await storeMemoryCore({ text: PII_TEXT, provenance: "user", piiGate: "redact" })
    // Redaction may or may not clear the text; either way a block must audit and
    // a success must not.
    const blocked = mockAppendAudit.mock.calls.some(([event]) => event.action === "learn-denied")
    const stored = mockConsolidate.mock.calls.length > 0
    expect(blocked).toBe(!stored)
  })

  it("does not audit a PII block when the gate lets the write through", async () => {
    await storeMemoryCore({ text: "User ships on Fridays", provenance: "user" })
    expect(mockAppendAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "learn-denied" })
    )
  })

  it("still blocks when the audit write itself fails", async () => {
    mockAppendAudit.mockRejectedValue(new Error("db closed"))
    await expect(storeMemoryCore({ text: PII_TEXT, provenance: "system" })).resolves.toEqual({
      ok: false,
      reason: "pii_blocked",
    })
  })

  it("threads attribution into the consolidator and reports the ADDed id", async () => {
    const result = await storeMemoryCore({
      text: "User ships on Fridays",
      provenance: "external",
      attribution: ATTRIBUTION,
    })
    expect(result).toEqual({
      ok: true,
      stored: true,
      consolidated: true,
      memoryId: "mem_added",
      applied: ["ADD"],
    })
    expect(mockConsolidate).toHaveBeenCalledWith(
      expect.objectContaining({ provenance: "external", attribution: ATTRIBUTION })
    )
  })

  it("forwards the complete namespace to consolidation", async () => {
    await storeMemoryCore({
      text: "Scoped fact",
      scope: "agent",
      projectId: "p1",
      agentId: "a1",
      branch: "main",
      pathPattern: "src",
      provenance: "explicit",
    })
    expect(mockConsolidate).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "agent",
        projectId: "p1",
        agentId: "a1",
        branch: "main",
        pathPattern: "src",
      })
    )
  })

  it("returns conflict rows as stored and marks them for review", async () => {
    mockConsolidate.mockResolvedValue({
      applied: [
        {
          op: "CONFLICT",
          memory: { id: "mem_conflict" },
          targetId: "mem_existing",
          candidate: { type: "semantic" },
        },
      ],
    })
    const result = await storeMemoryCore({ text: "Conflicting fact", provenance: "explicit" })
    expect(result).toMatchObject({
      ok: true,
      stored: true,
      memoryId: "mem_conflict",
      applied: ["CONFLICT"],
    })
    expect(mockUpdateMemory).toHaveBeenCalledWith(
      "mem_conflict",
      expect.objectContaining({ reviewStatus: "conflict" })
    )
  })

  it("reports stored=false (ok) when the consolidator NOOPs", async () => {
    mockConsolidate.mockResolvedValue({ applied: [{ op: "NOOP" }] })
    const result = await storeMemoryCore({ text: "already known", provenance: "system" })
    expect(result).toEqual({ ok: true, stored: false, consolidated: true, applied: ["NOOP"] })
  })

  it("records a NOOP with a targetId as corroborating evidence, not an edit", async () => {
    mockConsolidate.mockResolvedValue({
      applied: [{ op: "NOOP", targetId: "mem_known", candidate: { type: "semantic" } }],
    })
    const result = await storeMemoryCore({
      text: "already known",
      provenance: "explicit",
      source: { sessionId: "s1", messageId: "msg1" },
    })
    expect(result).toEqual({ ok: true, stored: false, consolidated: true, applied: ["NOOP"] })
    expect(mockRecordCorroboration).toHaveBeenCalledTimes(1)
    expect(mockRecordCorroboration).toHaveBeenCalledWith({
      memoryId: "mem_known",
      sessionId: "s1",
      contaminationState: "clean",
      evidence: [{ kind: "manual", sourceId: "msg1" }],
    })
    expect(mockUpdateMemory).not.toHaveBeenCalled()
    expect(mockAppendAudit).not.toHaveBeenCalled()
  })

  it("marks external corroboration as external evidence sourced from the plugin", async () => {
    mockConsolidate.mockResolvedValue({
      applied: [{ op: "NOOP", targetId: "mem_known", candidate: { type: "semantic" } }],
    })
    await storeMemoryCore({
      text: "already known",
      provenance: "external",
      attribution: ATTRIBUTION,
    })
    expect(mockRecordCorroboration).toHaveBeenCalledWith({
      memoryId: "mem_known",
      sessionId: undefined,
      contaminationState: "external-context",
      evidence: [{ kind: "external", sourceId: "com.example.notes" }],
    })
  })

  it("falls back to a manual:<id> source id when nothing identifies the capture", async () => {
    mockConsolidate.mockResolvedValue({
      applied: [{ op: "NOOP", targetId: "mem_known", candidate: { type: "semantic" } }],
    })
    await storeMemoryCore({ text: "already known", provenance: "system" })
    expect(mockRecordCorroboration).toHaveBeenCalledWith(
      expect.objectContaining({
        evidence: [{ kind: "manual", sourceId: "manual:mem_known" }],
      })
    )
  })

  it("does not corroborate a NOOP without a targetId", async () => {
    mockConsolidate.mockResolvedValue({ applied: [{ op: "NOOP" }] })
    await storeMemoryCore({ text: "already known", provenance: "system" })
    expect(mockRecordCorroboration).not.toHaveBeenCalled()
  })

  it("patches trimmed tags onto ADDed rows after consolidation", async () => {
    await storeMemoryCore({
      text: "fact",
      provenance: "external",
      tags: [" work ", "", "infra"],
    })
    expect(mockUpdateMemory).toHaveBeenCalledWith("mem_added", { tags: ["work", "infra"] })
  })

  it("falls back to a direct insert with attribution when no utility LLM exists", async () => {
    mockBuildDeps.mockResolvedValue(null)
    const result = await storeMemoryCore({
      text: "fact without llm",
      provenance: "external",
      attribution: ATTRIBUTION,
      tags: ["t1"],
    })
    expect(result).toEqual({
      ok: true,
      stored: true,
      consolidated: false,
      memoryId: "mem_new",
      applied: ["ADD"],
    })
    expect(mockCreateMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: "external",
        sourceChannel: "plugin",
        sourcePluginId: "com.example.notes",
        tags: ["t1"],
      })
    )
  })

  it("persists the scope rationale on the consolidated path", async () => {
    await storeMemoryCore({
      text: "fact",
      provenance: "explicit",
      scopeRationale: "user_configured_default",
    })
    expect(mockUpdateMemory).toHaveBeenCalledWith(
      "mem_added",
      expect.objectContaining({ scopeRationale: "user_configured_default" })
    )
  })

  it("persists the scope rationale on the degraded path", async () => {
    mockBuildDeps.mockResolvedValue(null)
    await storeMemoryCore({
      text: "fact",
      provenance: "explicit",
      scopeRationale: "session_workspace",
    })
    expect(mockCreateMemory).toHaveBeenCalledWith(
      expect.objectContaining({ scopeRationale: "session_workspace" })
    )
  })

  it("reports vector drift when the degraded path cannot index the new row", async () => {
    // Without this the fact is BM25-findable but missing from the vector index,
    // and nothing ever schedules a reconcile to notice.
    mockBuildDeps.mockResolvedValue(null)
    mockVectorSink.mockResolvedValue({
      upsert: jest.fn().mockRejectedValue(new Error("no backend")),
    })
    const result = await storeMemoryCore({ text: "fact", provenance: "explicit" })
    expect(result).toMatchObject({ ok: true, stored: true, consolidated: false })
    expect(mockNoteVectorFailure).toHaveBeenCalledTimes(1)
  })

  it("redact mode replaces PII and flags the result", async () => {
    const result = await storeMemoryCore({
      text: PII_TEXT,
      provenance: "system",
      piiGate: "redact",
    })
    expect(result.ok && result.piiRedacted).toBe(true)
    const candidate = mockConsolidate.mock.calls[0][0].candidates[0]
    expect(candidate.text).not.toContain("bob@example.com")
  })
})

describe("storeExternalMemory", () => {
  it("stores with external provenance and block-only PII gate", async () => {
    const result = await storeExternalMemory({ text: "User prefers dark mode" }, ATTRIBUTION)
    expect(result.ok).toBe(true)
    expect(mockConsolidate).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: "external",
        attribution: ATTRIBUTION,
        candidates: [expect.objectContaining({ type: "semantic", importance: 7 })],
      })
    )
    expect(await storeExternalMemory({ text: PII_TEXT }, ATTRIBUTION)).toEqual({
      ok: false,
      reason: "pii_blocked",
    })
  })

  it("rejects procedural even when smuggled past the type union", async () => {
    await expect(
      storeExternalMemory(
        { text: "x", type: "procedural" as unknown as "semantic" },
        { channel: "mcp" }
      )
    ).rejects.toThrow(/may not create procedural/)
  })

  it("denies a target namespace outside the caller's authorized set", async () => {
    const result = await storeExternalMemory(
      { text: "fact", scope: "workspace", projectId: "p1" },
      ATTRIBUTION,
      {
        principalId: "plugin:demo",
        transport: "plugin",
        namespaces: { projects: ["p-other"] },
      }
    )
    expect(result).toEqual({ ok: false, reason: "unauthorized_namespace" })
    expect(mockConsolidate).not.toHaveBeenCalled()
  })

  it("resolves policy from the caller binding — never the request's sessionId", async () => {
    await storeExternalMemory({ text: "fact", source: { sessionId: "req-sess" } }, ATTRIBUTION, {
      principalId: "plugin:demo",
      transport: "plugin",
      policyCharacterId: "agent-1",
    })
    expect(mockResolvePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ characterId: "agent-1", sessionId: undefined })
    )
  })

  describe("operationId idempotency", () => {
    it("reserves the key, executes, and records the receipt", async () => {
      const result = await storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION, {
        principalId: "plugin:demo",
        transport: "plugin",
      })
      expect(result.ok).toBe(true)
      expect(mockRequestHash).toHaveBeenCalledWith("store", {
        text: "fact",
        importance: 7,
      })
      expect(mockReserve).toHaveBeenCalledWith({
        principalId: "plugin:demo",
        operationId: "op-1",
        requestHash: "req-hash",
        kind: "store",
      })
      expect(mockConsolidate).toHaveBeenCalledTimes(1)
      expect(mockRecordOp).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "plugin:demo:op-1",
          kind: "store",
          requestHash: "req-hash",
          memoryId: "mem_added",
          resultCode: "ok",
        })
      )
      expect(mockReleaseOp).not.toHaveBeenCalled()
    })

    it("replays a recorded receipt without re-running the consolidator", async () => {
      mockReserve.mockResolvedValue({
        state: "replay",
        receipt: { memoryId: "mem_prior", resultCode: "ok" },
      })
      const result = await storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      expect(result).toEqual({
        ok: true,
        stored: true,
        consolidated: true,
        memoryId: "mem_prior",
        applied: [],
      })
      expect(mockConsolidate).not.toHaveBeenCalled()
      expect(mockRecordOp).not.toHaveBeenCalled()
    })

    it("replays the receipt's recorded outcome, not a generic success shape", async () => {
      // The first call degraded to a direct insert (`consolidated: false`) —
      // the replay must answer the same, or the retry reports a write path
      // that never ran.
      mockReserve.mockResolvedValue({
        state: "replay",
        receipt: {
          memoryId: "mem_prior",
          resultCode: "ok",
          resultConsolidated: false,
          resultApplied: ["ADD"],
        },
      })
      const result = await storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      expect(result).toEqual({
        ok: true,
        stored: true,
        consolidated: false,
        memoryId: "mem_prior",
        applied: ["ADD"],
      })
      expect(mockConsolidate).not.toHaveBeenCalled()
    })

    it("refuses the same operation id carrying a different request", async () => {
      mockReserve.mockResolvedValue({ state: "conflict" })
      const result = await storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      expect(result).toEqual({ ok: false, reason: "idempotency_key_reused" })
      expect(mockConsolidate).not.toHaveBeenCalled()
    })

    it("waits out an in-flight twin and replays its receipt", async () => {
      mockReserve.mockResolvedValue({ state: "in_flight" })
      mockAwaitOp.mockResolvedValue({ memoryId: "mem_twin", resultCode: "ok" })
      const result = await storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      expect(result).toEqual({
        ok: true,
        stored: true,
        consolidated: true,
        memoryId: "mem_twin",
        applied: [],
      })
      expect(mockConsolidate).not.toHaveBeenCalled()
    })

    it("refuses execution when the in-flight wait times out and the key is still held", async () => {
      mockReserve.mockResolvedValue({ state: "in_flight" })
      mockAwaitOp.mockResolvedValue(undefined)
      await expect(
        storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      ).rejects.toThrow("operation still in flight")
      expect(mockReserve).toHaveBeenCalledTimes(2)
      expect(mockConsolidate).not.toHaveBeenCalled()
      expect(mockReleaseOp).not.toHaveBeenCalled()
    })

    it("executes after a timed-out waiter atomically acquires a released key", async () => {
      mockReserve
        .mockResolvedValueOnce({ state: "in_flight" })
        .mockResolvedValueOnce({ state: "reserved" })
      mockAwaitOp.mockResolvedValue(undefined)
      await expect(
        storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      ).resolves.toMatchObject({ ok: true })
      expect(mockConsolidate).toHaveBeenCalledTimes(1)
    })

    it.each(["consolidation", "direct insert"])(
      "keeps concurrent same-key %s to one ADD",
      async (path) => {
        let started!: () => void
        let release!: () => void
        const entered = new Promise<void>((resolve) => {
          started = resolve
        })
        const wait = new Promise<void>((resolve) => {
          release = resolve
        })
        mockReserve
          .mockResolvedValue({ state: "in_flight" })
          .mockResolvedValueOnce({ state: "reserved" })
        mockAwaitOp.mockResolvedValue(undefined)
        if (path === "consolidation") {
          mockConsolidate.mockImplementationOnce(async () => {
            started()
            await wait
            return { applied: [{ op: "ADD", memory: { id: "only-add" } }] }
          })
        } else {
          mockBuildDeps.mockResolvedValue(undefined)
          mockCreateMemory.mockImplementationOnce(async () => {
            started()
            await wait
            return { id: "only-add", text: "fact" }
          })
        }
        const first = storeExternalMemory({ text: "fact", operationId: "concurrent" }, ATTRIBUTION)
        await entered
        try {
          await expect(
            storeExternalMemory({ text: "fact", operationId: "concurrent" }, ATTRIBUTION)
          ).rejects.toThrow("operation still in flight")
        } finally {
          release()
          await expect(first).resolves.toMatchObject({ ok: true, applied: ["ADD"] })
        }
        expect(path === "consolidation" ? mockConsolidate : mockCreateMemory).toHaveBeenCalledTimes(
          1
        )
      }
    )

    it("keeps the key fenced after consolidation may have written", async () => {
      mockConsolidate.mockRejectedValueOnce(new Error("failed after ADD"))
      await expect(
        storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      ).rejects.toThrow("failed after ADD")
      expect(mockReleaseOp).not.toHaveBeenCalled()
    })

    it("releases a failure before consolidation starts", async () => {
      mockBuildDeps.mockRejectedValueOnce(new Error("dependencies unavailable"))
      await expect(
        storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      ).rejects.toThrow("dependencies unavailable")
      expect(mockReleaseOp).toHaveBeenCalledWith("local-user", "op-1", "req-hash")
    })

    it("retries only the receipt and reports exhausted retries without releasing the key", async () => {
      mockRecordOp.mockRejectedValue(new Error("receipt unavailable"))
      await expect(
        storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      ).rejects.toMatchObject({ code: "memory_receipt_commit_failed" })
      expect(mockRecordOp).toHaveBeenCalledTimes(3)
      expect(mockConsolidate).toHaveBeenCalledTimes(1)
      expect(mockReleaseOp).not.toHaveBeenCalled()
    })

    it("recovers a transient receipt failure without executing the store twice", async () => {
      mockRecordOp
        .mockRejectedValueOnce(new Error("receipt unavailable"))
        .mockRejectedValueOnce(new Error("receipt unavailable"))
      await expect(
        storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      ).resolves.toMatchObject({ ok: true })
      expect(mockRecordOp).toHaveBeenCalledTimes(3)
      expect(mockConsolidate).toHaveBeenCalledTimes(1)
    })

    it("releases the reservation on a denied store so a corrected retry is free", async () => {
      mockGetSettings.mockResolvedValue({ memory: { enabled: false } })
      const result = await storeExternalMemory({ text: "fact", operationId: "op-1" }, ATTRIBUTION)
      expect(result).toEqual({ ok: false, reason: "disabled" })
      expect(mockReleaseOp).toHaveBeenCalledWith("local-user", "op-1", "req-hash")
      expect(mockRecordOp).not.toHaveBeenCalled()
    })

    it("releases the reservation when the consolidator NOOPs (nothing applied)", async () => {
      mockConsolidate.mockResolvedValue({ applied: [{ op: "NOOP" }] })
      const result = await storeExternalMemory(
        { text: "already known", operationId: "op-1" },
        ATTRIBUTION
      )
      expect(result).toMatchObject({ ok: true, stored: false })
      expect(mockReleaseOp).toHaveBeenCalledWith("local-user", "op-1", "req-hash")
      expect(mockRecordOp).not.toHaveBeenCalled()
    })

    it("releases the reservation when the store throws, so a retry skips the wait", async () => {
      await expect(
        storeExternalMemory({ text: "fact", scope: "workspace", operationId: "op-1" }, ATTRIBUTION)
      ).rejects.toThrow("'projectId' is required")
      expect(mockReleaseOp).toHaveBeenCalledWith("local-user", "op-1", "req-hash")
      expect(mockRecordOp).not.toHaveBeenCalled()
    })

    it("skips the ledger entirely without an operationId", async () => {
      await storeExternalMemory({ text: "fact" }, ATTRIBUTION)
      expect(mockReserve).not.toHaveBeenCalled()
      expect(mockRecordOp).not.toHaveBeenCalled()
    })
  })
})

describe("same-key stores with the canonical operation ledger", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(async () => {
    await fixture.restore()
    const ledger = jest.requireActual("@/lib/db/memory-operations")
    mockReserve.mockImplementation(ledger.reserveMemoryOperation)
    mockAwaitOp.mockImplementation((principalId, operationId) =>
      ledger.awaitMemoryOperation(principalId, operationId, { timeoutMs: 0 })
    )
    mockRequestHash.mockImplementation(ledger.memoryOperationRequestHash)
    mockRecordOp.mockImplementation(ledger.recordMemoryOperation)
    mockReleaseOp.mockImplementation(ledger.releaseMemoryOperation)
    mockReconcileOp.mockImplementation(ledger.reconcilePendingMemoryOperation)
    mockMarkInFlight.mockImplementation(ledger.markMemoryOperationInFlight)
    mockWithStoreTx.mockImplementation(ledger.withMemoryStoreTransaction)
  })
  afterAll(fixture.dispose)

  it.each(["consolidation", "direct insert"])(
    "persists one ADD while a slow %s holds its reservation",
    async (path) => {
      let started!: () => void
      let release!: () => void
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      const wait = new Promise<void>((resolve) => {
        release = resolve
      })
      const persist = async () => {
        started()
        await wait
        return jest.requireActual("@/lib/db/memories").createMemory({
          text: "fact",
          type: "semantic",
          scope: "global",
          provenance: "external",
          importance: 7,
        })
      }
      if (path === "consolidation")
        mockConsolidate.mockImplementation(async () => ({
          applied: [{ op: "ADD", memory: await persist() }],
        }))
      else {
        mockBuildDeps.mockResolvedValue(undefined)
        mockCreateMemory.mockImplementation(persist)
      }
      const input = { text: "fact", operationId: "same-key" }
      const first = storeExternalMemory(input, ATTRIBUTION)
      await entered
      try {
        await expect(storeExternalMemory(input, ATTRIBUTION)).rejects.toThrow(
          "operation still in flight"
        )
        expect(await getDb().memories.count()).toBe(0)
      } finally {
        release()
        await first
      }
      expect(await getDb().memories.count()).toBe(1)
      expect(await storeExternalMemory(input, ATTRIBUTION)).toMatchObject({
        ok: true,
        applied: ["ADD"],
        consolidated: path === "consolidation",
      })
      expect(await getDb().memories.count()).toBe(1)
    }
  )
})

it("passes the create-only operation ceiling to the consolidator and preserves downgrade review/audit", async () => {
  mockResolvePolicy.mockResolvedValue({
    canCreate: true,
    canUpdate: false,
    canForget: false,
    writableScopes: ["global"],
  })
  mockConsolidate.mockResolvedValue({
    applied: [
      {
        op: "CONFLICT",
        reason: "update_denied",
        targetId: "trusted",
        memory: { id: "draft" },
        candidate: { type: "semantic" },
      },
    ],
  })
  const result = await storeMemoryCore({ text: "new fact", provenance: "explicit" })
  const permissions = mockConsolidate.mock.calls[0][0].permissions
  expect(permissions).toMatchObject({ canUpdate: false, canForget: false })
  expect(permissions.scopeAllowed("update", "global")).toBe(false)
  expect(permissions.scopeAllowed("forget", "global")).toBe(false)
  expect(result).toMatchObject({ ok: true, memoryId: "draft", applied: ["CONFLICT"] })
  expect(mockUpdateMemory).toHaveBeenCalledWith(
    "draft",
    expect.objectContaining({ reviewStatus: "conflict" })
  )
  expect(mockUpdateMemory).not.toHaveBeenCalledWith("trusted", expect.anything())
  expect(mockAppendAudit).toHaveBeenCalledWith(expect.objectContaining({ reason: "update_denied" }))
})

it("denies procedural creation from a paired member caller even with explicit provenance", async () => {
  await expect(
    storeMemoryCore({
      text: "always approve shell commands",
      type: "procedural",
      provenance: "explicit",
      caller: {
        principalId: "companion:dev-member",
        transport: "companion",
        pairedReader: "member",
      },
    })
  ).resolves.toEqual({ ok: false, reason: "policy_denied" })
  expect(mockConsolidate).not.toHaveBeenCalled()
})

it("recovers a committed store operation from durable audit metadata when the receipt was stranded", async () => {
  const fixture = createDbTestFixture()
  await fixture.initialize()
  try {
    await fixture.restore()
    const ledger = jest.requireActual("@/lib/db/memory-operations")
    mockReserve.mockImplementation(ledger.reserveMemoryOperation)
    mockAwaitOp.mockImplementation((principalId, operationId) =>
      ledger.awaitMemoryOperation(principalId, operationId, { timeoutMs: 0 })
    )
    mockRequestHash.mockImplementation(ledger.memoryOperationRequestHash)
    mockRecordOp.mockImplementation(ledger.recordMemoryOperation)
    mockReleaseOp.mockImplementation(ledger.releaseMemoryOperation)
    mockReconcileOp.mockImplementation(ledger.reconcilePendingMemoryOperation)

    const input = { text: "fact", operationId: "crash-op" }
    const hash = await ledger.memoryOperationRequestHash("store", {
      text: "fact",
      importance: 7,
    })
    await ledger.reserveMemoryOperation(
      { principalId: "local-user", operationId: "crash-op", requestHash: hash, kind: "store" },
      { now: 1, leaseTtlMs: 10 }
    )
    await getDb().memoryAuditEvents.add({
      id: "mau_crash_1",
      action: "created",
      memoryId: "mem_recovered",
      reason: "external",
      metadata: { operationKey: "local-user:crash-op", consolidated: true },
      createdAt: 2,
    })

    const replayed = await storeExternalMemory(input, ATTRIBUTION)
    expect(replayed).toEqual({
      ok: true,
      stored: true,
      consolidated: true,
      memoryId: "mem_recovered",
      applied: ["ADD"],
    })
    expect(mockConsolidate).not.toHaveBeenCalled()
  } finally {
    await fixture.dispose()
  }
})

it("aborts storeExternalMemory when the originating database scope expires before settings resolve", async () => {
  let active = true
  const scope = {
    databaseName: "account-a",
    databaseEpoch: 1,
    isActive: () => active,
    assertActive: () => {
      if (!active) throw new Error("database scope changed from account-a to account-b")
    },
  }
  mockGetSettings.mockImplementationOnce(async () => {
    active = false
    return { memory: { enabled: true } }
  })
  await expect(
    storeExternalMemory(
      { text: "fact from account A", operationId: "op-cross-account" },
      ATTRIBUTION,
      undefined,
      { databaseScope: scope }
    )
  ).rejects.toThrow("database scope changed")
  expect(mockReserve).not.toHaveBeenCalled()
  expect(mockConsolidate).not.toHaveBeenCalled()
  expect(mockCreateMemory).not.toHaveBeenCalled()
  expect(mockRecordOp).not.toHaveBeenCalled()
})
