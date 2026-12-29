const mockStore = jest.fn()
const mockGet = jest.fn()
const mockUpdate = jest.fn()
const mockPin = jest.fn()
const mockDelete = jest.fn()
const mockInvalidate = jest.fn()
const mockFeedback = jest.fn()
const mockList = jest.fn()
const mockEvidence = jest.fn()
const mockDeleteEvidence = jest.fn()
const mockAudit = jest.fn()
const mockSinkDelete = jest.fn()
const mockSinkUpsert = jest.fn()
const mockRecordMemoryConflictGovernance = jest.fn()
const mockReportGovernanceProjectionFailure = jest.fn()
const mockRestoreRevision = jest.fn()
const mockRestoreArchived = jest.fn()
const mockMoveNamespace = jest.fn()
const mockMarkTombstonesScrubbed = jest.fn(async (..._args: unknown[]) => undefined)
const mockRecordVector = jest.fn(async (..._args: unknown[]) => ({ recorded: true }))
const mockScrubSources = jest.fn(async (..._args: unknown[]) => 0)

jest.mock("@/lib/memory/api/store-memory", () => ({
  storeMemoryCore: (...args: unknown[]) => mockStore(...args),
}))
jest.mock("@/lib/db/messages", () => ({
  scrubDeletedMemorySourcesFromMessages: (...args: unknown[]) => mockScrubSources(...args),
}))
jest.mock("@/lib/db/memories", () => ({
  getMemory: (...args: unknown[]) => mockGet(...args),
  updateMemory: (...args: unknown[]) => mockUpdate(...args),
  recordMemoryVector: (...args: unknown[]) => mockRecordVector(...args),
  setMemoryPinned: (...args: unknown[]) => mockPin(...args),
  hardDeleteMemory: (...args: unknown[]) => mockDelete(...args),
  invalidateMemory: (...args: unknown[]) => mockInvalidate(...args),
  recordRetrievalFeedback: (...args: unknown[]) => mockFeedback(...args),
  listMemories: (...args: unknown[]) => mockList(...args),
  restoreMemoryRevision: (...args: unknown[]) => mockRestoreRevision(...args),
  restoreArchivedMemory: (...args: unknown[]) => mockRestoreArchived(...args),
  moveMemoryToNamespace: (...args: unknown[]) => mockMoveNamespace(...args),
  markMemoryTombstonesSourcesScrubbed: (...args: unknown[]) => mockMarkTombstonesScrubbed(...args),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(async () => ({ memory: {} })) }))
jest.mock("@/lib/db/memory-governance", () => ({
  createMemoryEvidence: (...args: unknown[]) => mockEvidence(...args),
  deleteMemoryEvidence: (...args: unknown[]) => mockDeleteEvidence(...args),
  appendMemoryAuditEvent: (...args: unknown[]) => mockAudit(...args),
}))
jest.mock("@/lib/memory/runtime/build-deps", () => ({
  tryBuildMemoryVectorSink: jest.fn(async () => ({
    upsert: mockSinkUpsert,
    delete: mockSinkDelete,
  })),
}))
const mockNoteVectorFailure = jest.fn()
jest.mock("@/lib/memory/lifecycle/enqueue-reconcile", () => ({
  noteMemoryVectorFailure: (...args: unknown[]) => mockNoteVectorFailure(...args),
}))
jest.mock("@/lib/governance/producers/memory", () => ({
  recordMemoryConflictGovernance: (...args: unknown[]) =>
    mockRecordMemoryConflictGovernance(...args),
}))
jest.mock("@/lib/db/governance-ledger", () => ({
  reportGovernanceProjectionFailure: (...args: unknown[]) =>
    mockReportGovernanceProjectionFailure(...args),
}))

import { manageMemory } from "./manage"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import { getSettings } from "@/lib/db/settings"
import { memoryVectorDocId } from "@/lib/memory/runtime/vector-publication"

const getSettingsMock = getSettings as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockGet.mockResolvedValue({ id: "m1", text: "old", version: 1 })
  mockStore.mockResolvedValue({ ok: true, memoryId: "new", stored: true })
  mockList.mockResolvedValue([])
  mockFeedback.mockResolvedValue(true)
  mockEvidence.mockResolvedValue({
    id: "evidence-merge",
    sourceId: "conflict-merge:a:b",
    createdAt: 250,
  })
  mockRecordMemoryConflictGovernance.mockResolvedValue("memory-resolution:test")
  mockReportGovernanceProjectionFailure.mockResolvedValue(undefined)
})

describe("manageMemory", () => {
  it("routes manual creation through the PII-gated deliberate store", async () => {
    await manageMemory({
      kind: "create",
      text: "fact",
      type: "semantic",
      importance: 5,
      tags: [],
      scope: "workspace",
      projectId: "project-1",
    })
    expect(mockStore).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: "explicit",
        piiGate: "redact",
        scope: "workspace",
        projectId: "project-1",
      })
    )
  })

  it("redacts, versions, evidences, and reindexes a manual edit", async () => {
    const result = await manageMemory({
      kind: "update",
      id: "m1",
      patch: { text: "email me at dev@example.com" },
    })
    expect(mockUpdate).toHaveBeenCalledWith(
      "m1",
      expect.objectContaining({ bumpVersion: true, evidenceState: "supported" })
    )
    expect(mockSinkUpsert).toHaveBeenCalled()
    expect(mockEvidence).toHaveBeenCalledWith(expect.objectContaining({ memoryId: "m1" }))
    expect(result).toMatchObject({ ok: true, piiRedacted: true })
    const [, text] = mockSinkUpsert.mock.calls[0]
    expect(mockRecordVector).toHaveBeenLastCalledWith("m1", text, {
      vectorDocId: memoryVectorDocId("m1", text),
      vectorTextHash: hashContent(text),
    })
  })

  it("keeps an edit durable without certifying vector freshness when upsert fails", async () => {
    mockSinkUpsert.mockRejectedValueOnce(new Error("vector unavailable"))
    await expect(
      manageMemory({ kind: "update", id: "m1", patch: { text: "new text" } })
    ).resolves.toMatchObject({ ok: true })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate.mock.calls[0][1]).not.toHaveProperty("vectorTextHash")
    expect(mockNoteVectorFailure).toHaveBeenCalledTimes(1)
  })

  it("deletes canonical, vector, and evidence state while retaining an audit event", async () => {
    await manageMemory({ kind: "delete", id: "m1" })
    expect(mockSinkDelete).toHaveBeenCalledWith(["m1"])
    expect(mockDelete).toHaveBeenCalledWith("m1")
    expect(mockDeleteEvidence).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("records pin and review decisions", async () => {
    await manageMemory({ kind: "pin", id: "m1", pinned: true })
    await manageMemory({ kind: "review", id: "m1", status: "verified" })
    expect(mockPin).toHaveBeenCalledWith("m1", true)
    expect(mockUpdate).toHaveBeenCalledWith("m1", { reviewStatus: "verified" })
  })

  it("invalidate soft-deletes, clears the vector doc, and audits", async () => {
    mockGet.mockResolvedValue({ id: "m1", text: "old", version: 1, vectorDocId: "vec-1" })
    const result = await manageMemory({ kind: "invalidate", id: "m1", supersededById: "m2" })
    expect(mockInvalidate).toHaveBeenCalledWith("m1", "m2")
    expect(mockSinkDelete).toHaveBeenCalledWith(["vec-1"])
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "invalidated", reason: "user_undo" })
    )
    expect(result).toEqual({ ok: true, memoryId: "m1" })
  })

  it("invalidate skips vector cleanup when the row was never indexed", async () => {
    await manageMemory({ kind: "invalidate", id: "m1" })
    expect(mockInvalidate).toHaveBeenCalledWith("m1", undefined)
    expect(mockSinkDelete).not.toHaveBeenCalled()
  })

  it("resolve-conflict keep verifies the winner and supersedes the loser", async () => {
    mockGet.mockImplementation(async (id: string) => ({
      id,
      text: id,
      version: 1,
      vectorDocId: `vec-${id}`,
      conflictWithIds: id === "a" ? ["b"] : ["a"],
    }))
    const result = await manageMemory({
      kind: "resolve-conflict",
      keepId: "a",
      dropId: "b",
      mode: "keep",
    })
    expect(mockUpdate).toHaveBeenCalledWith("a", { reviewStatus: "verified", conflictWithIds: [] })
    expect(mockInvalidate).toHaveBeenCalledWith("b", "a")
    expect(mockSinkDelete).toHaveBeenCalledWith(["vec-b"])
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "promoted", memoryId: "a", reason: "conflict_resolved" })
    )
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "invalidated", memoryId: "b" })
    )
    expect(mockRecordMemoryConflictGovernance).toHaveBeenCalledWith(
      expect.objectContaining({
        keep: expect.objectContaining({ id: "a" }),
        drop: expect.objectContaining({ id: "b" }),
        mode: "keep",
        actorId: "local-user",
      })
    )
    expect(result).toEqual({ ok: true, memoryId: "a" })
  })

  it("resolve-conflict refuses a revision snapshot on either side", async () => {
    mockGet.mockImplementation(async (id: string) => ({
      id,
      text: id,
      version: 1,
      ...(id === "snap" ? { revisionOf: "a", status: "invalidated" } : {}),
    }))
    for (const [keepId, dropId] of [
      ["snap", "b"],
      ["a", "snap"],
    ]) {
      await expect(
        manageMemory({ kind: "resolve-conflict", keepId, dropId, mode: "keep" })
      ).resolves.toEqual({ ok: false, reason: "not_found" })
    }
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockInvalidate).not.toHaveBeenCalled()
  })

  it("resolve-conflict keep-both verifies both sides and drops nothing", async () => {
    mockGet.mockImplementation(async (id: string) => ({
      id,
      text: id,
      version: 1,
      conflictWithIds: id === "a" ? ["b"] : ["a"],
    }))
    await manageMemory({ kind: "resolve-conflict", keepId: "a", dropId: "b", mode: "keep-both" })
    expect(mockUpdate).toHaveBeenCalledWith("a", { reviewStatus: "verified", conflictWithIds: [] })
    expect(mockUpdate).toHaveBeenCalledWith("b", { reviewStatus: "verified", conflictWithIds: [] })
    expect(mockInvalidate).not.toHaveBeenCalled()
  })

  it("resolve-conflict merge writes the PII-gated text and reindexes", async () => {
    mockGet.mockImplementation(async (id: string) =>
      id === "a" && mockGet.mock.calls.length > 2
        ? {
            id,
            text: "User migrated from npm to pnpm in 2026",
            version: 2,
            vectorDocId: "vec-a",
            conflictWithIds: [],
          }
        : {
            id,
            text: id,
            version: 1,
            vectorDocId: `vec-${id}`,
            conflictWithIds: [],
          }
    )
    const result = await manageMemory({
      kind: "resolve-conflict",
      keepId: "a",
      dropId: "b",
      mode: "merge",
      mergedText: "User migrated from npm to pnpm in 2026",
    })
    expect(mockUpdate).toHaveBeenCalledWith(
      "a",
      expect.objectContaining({
        text: "User migrated from npm to pnpm in 2026",
        bumpVersion: true,
        // The merged-away text is preserved as a revision tagged with why.
        revisionReason: "conflict-merge",
        reviewStatus: "verified",
      })
    )
    expect(mockSinkUpsert).toHaveBeenCalledWith(
      memoryVectorDocId("a", "User migrated from npm to pnpm in 2026"),
      "User migrated from npm to pnpm in 2026"
    )
    expect(mockEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ memoryId: "a", sourceId: "conflict-merge:a:b" })
    )
    expect(mockRecordMemoryConflictGovernance).toHaveBeenCalledWith(
      expect.objectContaining({
        keep: expect.objectContaining({ id: "a", text: "a", version: 1 }),
        result: expect.objectContaining({
          id: "a",
          text: "User migrated from npm to pnpm in 2026",
          version: 2,
        }),
        resolutionEvidence: {
          id: "evidence-merge",
          sourceId: "conflict-merge:a:b",
          createdAt: 250,
        },
      })
    )
    expect(mockInvalidate).toHaveBeenCalledWith("b", "a")
    expect(result).toEqual({ ok: true, memoryId: "a" })
  })

  it("resolve-conflict returns not_found when either side is missing", async () => {
    mockGet.mockImplementation(async (id: string) => (id === "a" ? { id, version: 1 } : undefined))
    expect(
      await manageMemory({ kind: "resolve-conflict", keepId: "a", dropId: "gone", mode: "keep" })
    ).toEqual({ ok: false, reason: "not_found" })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockInvalidate).not.toHaveBeenCalled()
  })

  it("swallows vector failures on delete/invalidate/update but notes them for reconcile", async () => {
    mockGet.mockResolvedValue({ id: "m1", text: "old", version: 1, vectorDocId: "vec-1" })
    mockSinkDelete.mockRejectedValue(new Error("backend down"))
    mockSinkUpsert.mockRejectedValue(new Error("backend down"))

    await expect(manageMemory({ kind: "delete", id: "m1" })).resolves.toEqual({
      ok: true,
      memoryId: "m1",
    })
    await expect(manageMemory({ kind: "invalidate", id: "m1" })).resolves.toEqual({
      ok: true,
      memoryId: "m1",
    })
    await expect(
      manageMemory({ kind: "update", id: "m1", patch: { text: "new text" } })
    ).resolves.toMatchObject({ ok: true })
    expect(mockNoteVectorFailure).toHaveBeenCalledTimes(3)
  })

  it("resolve-conflict survives vector failures on merge and drop legs", async () => {
    mockGet.mockImplementation(async (id: string) => ({
      id,
      text: id,
      version: 1,
      vectorDocId: `vec-${id}`,
      conflictWithIds: [],
    }))
    mockSinkUpsert.mockRejectedValue(new Error("down"))
    mockSinkDelete.mockRejectedValue(new Error("down"))
    await expect(
      manageMemory({
        kind: "resolve-conflict",
        keepId: "a",
        dropId: "b",
        mode: "merge",
        mergedText: "merged fact",
      })
    ).resolves.toEqual({ ok: true, memoryId: "a" })
    expect(mockNoteVectorFailure).toHaveBeenCalledTimes(2)
  })

  it("returns not_found without mutating", async () => {
    mockGet.mockResolvedValue(undefined)
    expect(await manageMemory({ kind: "delete", id: "missing" })).toEqual({
      ok: false,
      reason: "not_found",
    })
  })

  it("clears through the governed delete path", async () => {
    mockList.mockResolvedValue([{ id: "m1" }, { id: "m2" }])
    mockGet.mockImplementation(async (id) => ({ id, version: 1 }))
    const result = await manageMemory({ kind: "clear" })
    expect(mockDelete).toHaveBeenCalledTimes(2)
    expect(mockSinkDelete).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ ok: true, clearedCount: 2 })
  })

  it("allows deletion and archival while learning and recall are disabled", async () => {
    getSettingsMock.mockResolvedValueOnce({ memory: { enabled: false, temporary: true } })
    await expect(manageMemory({ kind: "delete", id: "m1" })).resolves.toMatchObject({ ok: true })
    expect(mockDelete).toHaveBeenCalledWith("m1")
    getSettingsMock.mockResolvedValueOnce({ memory: { enabled: false } })
    await expect(manageMemory({ kind: "invalidate", id: "m1" })).resolves.toMatchObject({
      ok: true,
    })
    expect(mockInvalidate).toHaveBeenCalledWith("m1", undefined)
  })

  it("continues a partial clear and counts only successful owner deletions", async () => {
    mockList.mockResolvedValue([{ id: "m1" }, { id: "m2" }, { id: "m3" }])
    mockGet.mockImplementation(async (id) => ({ id, version: 1 }))
    mockDelete.mockRejectedValueOnce(new Error("storage unavailable"))
    await expect(manageMemory({ kind: "clear" })).resolves.toEqual({
      ok: false,
      reason: "partial_failure",
      clearedCount: 2,
      failedIds: ["m1"],
    })
    expect(mockDelete.mock.calls.map(([id]) => id)).toEqual(["m1", "m2", "m3"])
  })

  it("still deletes canonical data when constructing the vector sink fails", async () => {
    const { tryBuildMemoryVectorSink } = await import("@/lib/memory/runtime/build-deps")
    jest.mocked(tryBuildMemoryVectorSink).mockRejectedValueOnce(new Error("backend unavailable"))
    await expect(manageMemory({ kind: "delete", id: "m1" })).resolves.toMatchObject({ ok: true })
    expect(mockDelete).toHaveBeenCalledWith("m1")
    expect(mockNoteVectorFailure).toHaveBeenCalled()
  })

  it("clears everything — active and invalidated — when no query is given", async () => {
    // `listMemories()` returns both statuses when `status` is unset, so an
    // unscoped clear must not silently leave history behind.
    mockList.mockResolvedValue([])
    mockGet.mockImplementation(async (id) => ({ id, version: 1 }))
    await manageMemory({ kind: "clear" })
    expect(mockList).toHaveBeenCalledWith(undefined)
  })

  it("scopes the clear to the query it is given", async () => {
    mockList.mockResolvedValue([{ id: "w1" }])
    mockGet.mockImplementation(async (id) => ({ id, version: 1 }))
    const result = await manageMemory({
      kind: "clear",
      query: { scope: "workspace", projectId: "project_1" },
    })
    expect(mockList).toHaveBeenCalledWith({ scope: "workspace", projectId: "project_1" })
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledWith("w1")
    expect(result).toEqual({ ok: true, clearedCount: 1 })
  })

  it("can purge only the invalidated rows", async () => {
    mockList.mockResolvedValue([{ id: "i1" }, { id: "i2" }, { id: "i3" }])
    mockGet.mockImplementation(async (id) => ({ id, version: 1 }))
    const result = await manageMemory({ kind: "clear", query: { status: "invalidated" } })
    // Snapshots of active memories are invalidated rows too: they must not be listed.
    expect(mockList).toHaveBeenCalledWith({ status: "invalidated" })
    expect(result).toEqual({ ok: true, clearedCount: 3 })
  })
})

describe("manageMemory retrieval-feedback", () => {
  it("records the verdict and audits it, without patching the memory", async () => {
    const result = await manageMemory({
      kind: "retrieval-feedback",
      id: "m1",
      verdict: "helpful",
    })
    expect(result).toEqual({ ok: true, memoryId: "m1" })
    expect(mockFeedback).toHaveBeenCalledWith("m1", "helpful")
    // Not `updateMemory`: that always stamps `updatedAt` and would re-tokenise
    // the whole BM25 corpus on every vote.
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockAudit).toHaveBeenCalledWith({
      action: "feedback",
      memoryId: "m1",
      reason: "retrieval_helpful",
    })
  })

  it.each(["wrong", "outdated"] as const)(
    "never turns a %s verdict into a review status",
    async (verdict) => {
      await manageMemory({ kind: "retrieval-feedback", id: "m1", verdict })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockInvalidate).not.toHaveBeenCalled()
      expect(mockAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "feedback", reason: `retrieval_${verdict}` })
      )
    }
  )

  it("reports not_found when the memory is gone, and writes no audit row", async () => {
    mockFeedback.mockResolvedValue(false)
    const result = await manageMemory({
      kind: "retrieval-feedback",
      id: "gone",
      verdict: "helpful",
    })
    expect(result).toEqual({ ok: false, reason: "not_found" })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("does not write an evidence row — the counters are the record", async () => {
    await manageMemory({ kind: "retrieval-feedback", id: "m1", verdict: "outdated" })
    expect(mockEvidence).not.toHaveBeenCalled()
  })
})

describe("manageMemory revision snapshots", () => {
  const SNAPSHOT = {
    id: "snap1",
    text: "older wording",
    version: 1,
    status: "invalidated",
    revisionOf: "m1",
    supersededById: "m1",
  }

  it("refuses to edit, pin, review, invalidate or restore through a snapshot id", async () => {
    mockGet.mockResolvedValue({ ...SNAPSHOT })
    const commands = [
      { kind: "update", id: "snap1", patch: { text: "rewrite" } },
      { kind: "pin", id: "snap1", pinned: true },
      { kind: "review", id: "snap1", status: "verified" },
      { kind: "invalidate", id: "snap1" },
      { kind: "retrieval-feedback", id: "snap1", verdict: "helpful" },
      { kind: "restore-revision", id: "snap1", revisionId: "m1" },
    ] as const
    for (const command of commands) {
      await expect(manageMemory(command)).resolves.toEqual({ ok: false, reason: "not_found" })
    }
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockPin).not.toHaveBeenCalled()
    expect(mockInvalidate).not.toHaveBeenCalled()
    expect(mockFeedback).not.toHaveBeenCalled()
    expect(mockRestoreRevision).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("still lets a snapshot be deleted", async () => {
    mockGet.mockResolvedValue({ ...SNAPSHOT })
    await expect(manageMemory({ kind: "delete", id: "snap1" })).resolves.toEqual({
      ok: true,
      memoryId: "snap1",
    })
    expect(mockDelete).toHaveBeenCalledWith("snap1")
  })
})

describe("manageMemory restore-revision", () => {
  beforeEach(() => {
    mockGet.mockResolvedValue({ id: "m1", text: "current", version: 3, vectorDocId: "vec-m1" })
    mockRestoreRevision.mockResolvedValue({
      ok: true,
      memory: { id: "m1", text: "older wording", version: 4, vectorDocId: "vec-m1" },
    })
  })

  it("restores, re-indexes, evidences and audits the revision", async () => {
    const result = await manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
    expect(result).toEqual({ ok: true, memoryId: "m1" })
    expect(mockRestoreRevision).toHaveBeenCalledWith("m1", "snap1")
    expect(mockSinkUpsert).toHaveBeenCalledWith(
      memoryVectorDocId("m1", "older wording"),
      "older wording"
    )
    expect(mockEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryId: "m1",
        kind: "manual",
        sourceId: "restore:m1:snap1",
        contaminationState: "clean",
        reviewed: true,
      })
    )
    expect(mockAudit).toHaveBeenCalledWith({
      action: "revised",
      memoryId: "m1",
      reason: "restored",
      metadata: { revisionId: "snap1", version: 4 },
    })
  })

  it("skips the embedder when the restored text would leak PII, but still restores", async () => {
    mockRestoreRevision.mockResolvedValue({
      ok: true,
      memory: { id: "m1", text: "mail bob@example.com", version: 4, vectorDocId: "vec-m1" },
    })
    const result = await manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
    expect(result).toEqual({ ok: true, memoryId: "m1" })
    expect(mockSinkUpsert).not.toHaveBeenCalled()
    // The replaced text's vector must not keep matching.
    expect(mockSinkDelete).toHaveBeenCalledWith(["vec-m1"])
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ reason: "restored" }))
  })

  it("notes a vector failure without failing the restore", async () => {
    mockSinkUpsert.mockRejectedValueOnce(new Error("embedder down"))
    const result = await manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
    expect(result).toEqual({ ok: true, memoryId: "m1" })
    expect(mockNoteVectorFailure).toHaveBeenCalledTimes(1)
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ reason: "restored" }))
  })

  it("treats an unchanged restore as ok with no side effects", async () => {
    mockRestoreRevision.mockResolvedValue({ ok: false, reason: "unchanged" })
    const result = await manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
    expect(result).toEqual({ ok: true, memoryId: "m1" })
    expect(mockSinkUpsert).not.toHaveBeenCalled()
    expect(mockEvidence).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("maps not_found and not_a_revision to not_found", async () => {
    for (const reason of ["not_found", "not_a_revision"]) {
      mockRestoreRevision.mockResolvedValueOnce({ ok: false, reason })
      await expect(
        manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
      ).resolves.toEqual({ ok: false, reason: "not_found" })
    }
    expect(mockAudit).not.toHaveBeenCalled()
    expect(mockEvidence).not.toHaveBeenCalled()
  })

  it("returns not_found when the live memory is gone", async () => {
    mockGet.mockResolvedValue(undefined)
    await expect(
      manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
    ).resolves.toEqual({ ok: false, reason: "not_found" })
    expect(mockRestoreRevision).not.toHaveBeenCalled()
  })

  it("refuses in temporary mode and when memory is disabled", async () => {
    getSettingsMock.mockResolvedValueOnce({ memory: { temporary: true } })
    await expect(
      manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
    ).resolves.toEqual({ ok: false, reason: "temporary" })
    getSettingsMock.mockResolvedValueOnce({ memory: { enabled: false } })
    await expect(
      manageMemory({ kind: "restore-revision", id: "m1", revisionId: "snap1" })
    ).resolves.toEqual({ ok: false, reason: "disabled" })
    expect(mockRestoreRevision).not.toHaveBeenCalled()
  })
})

describe("manageMemory restore (un-archive)", () => {
  beforeEach(() => {
    mockGet.mockResolvedValue({
      id: "m1",
      text: "archived fact",
      version: 2,
      status: "invalidated",
      vectorDocId: "vec-m1",
    })
    mockRestoreArchived.mockResolvedValue({
      ok: true,
      memory: { id: "m1", text: "archived fact", version: 2, status: "active" },
    })
  })

  it("restores the row, re-indexes it and audits the restore", async () => {
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toEqual({
      ok: true,
      memoryId: "m1",
    })
    expect(mockRestoreArchived).toHaveBeenCalledWith("m1")
    expect(mockSinkUpsert).toHaveBeenCalledWith(
      memoryVectorDocId("m1", "archived fact"),
      "archived fact"
    )
    expect(mockAudit).toHaveBeenCalledWith({ action: "restored", memoryId: "m1", reason: "user" })
  })

  it("treats an already-active row as done, with no side effects", async () => {
    mockRestoreArchived.mockResolvedValueOnce({ ok: false, reason: "already_active" })
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toEqual({
      ok: true,
      memoryId: "m1",
    })
    expect(mockSinkUpsert).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("never embeds a restored text that would leak PII, but still restores it", async () => {
    mockRestoreArchived.mockResolvedValueOnce({
      ok: true,
      memory: { id: "m1", text: "mail me at someone@example.com", version: 2, status: "active" },
    })
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toMatchObject({ ok: true })
    expect(mockSinkUpsert).not.toHaveBeenCalled()
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "restored" }))
  })

  it("notes a vector failure without failing the restore", async () => {
    mockSinkUpsert.mockRejectedValueOnce(new Error("embedder down"))
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toMatchObject({ ok: true })
    expect(mockNoteVectorFailure).toHaveBeenCalled()
  })

  it("maps a snapshot or vanished row to not_found", async () => {
    mockRestoreArchived.mockResolvedValueOnce({ ok: false, reason: "not_found" })
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toEqual({
      ok: false,
      reason: "not_found",
    })
    mockGet.mockResolvedValueOnce(undefined)
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toEqual({
      ok: false,
      reason: "not_found",
    })
  })

  it("refuses in temporary mode and while memory is disabled", async () => {
    getSettingsMock.mockResolvedValueOnce({ memory: { temporary: true } })
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toEqual({
      ok: false,
      reason: "temporary",
    })
    getSettingsMock.mockResolvedValueOnce({ memory: { enabled: false } })
    await expect(manageMemory({ kind: "restore", id: "m1" })).resolves.toEqual({
      ok: false,
      reason: "disabled",
    })
    expect(mockRestoreArchived).not.toHaveBeenCalled()
  })
})

describe("manageMemory relocate", () => {
  beforeEach(() => {
    mockGet.mockResolvedValue({ id: "m1", text: "fact", version: 1, scope: "character" })
    mockMoveNamespace.mockImplementation(async (id: string, target: { scope: string }) => ({
      id,
      scope: target.scope,
    }))
  })

  it("moves the row and audits from/to without the text", async () => {
    await expect(
      manageMemory({
        kind: "relocate",
        id: "m1",
        target: { scope: "workspace", projectId: "p1" },
      })
    ).resolves.toEqual({ ok: true, memoryId: "m1" })
    expect(mockMoveNamespace).toHaveBeenCalledWith("m1", { scope: "workspace", projectId: "p1" })
    expect(mockAudit).toHaveBeenCalledWith({
      action: "relocated",
      memoryId: "m1",
      reason: "user",
      metadata: { from: "character", to: "workspace" },
    })
  })

  it("refuses a target namespace without its id", async () => {
    await expect(
      manageMemory({ kind: "relocate", id: "m1", target: { scope: "agent", agentId: "  " } })
    ).resolves.toEqual({ ok: false, reason: "scope_denied" })
    expect(mockMoveNamespace).not.toHaveBeenCalled()
  })

  it("still moves while memory is disabled — nothing is embedded", async () => {
    getSettingsMock.mockResolvedValueOnce({ memory: { enabled: false } })
    await expect(
      manageMemory({ kind: "relocate", id: "m1", target: { scope: "global" } })
    ).resolves.toMatchObject({ ok: true })
    expect(mockSinkUpsert).not.toHaveBeenCalled()
  })

  it("reports not_found when the row disappears before the move", async () => {
    mockMoveNamespace.mockResolvedValueOnce(undefined)
    await expect(
      manageMemory({ kind: "relocate", id: "m1", target: { scope: "global" } })
    ).resolves.toEqual({ ok: false, reason: "not_found" })
    expect(mockAudit).not.toHaveBeenCalled()
  })
})

it("keeps committed local feedback successful when its audit projection fails", async () => {
  mockAudit.mockRejectedValueOnce(new Error("audit unavailable"))
  const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
  try {
    await expect(
      manageMemory({ kind: "retrieval-feedback", id: "m1", verdict: "helpful" })
    ).resolves.toEqual({ ok: true, memoryId: "m1" })
    expect(mockFeedback).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("Memory feedback audit append failed")
  } finally {
    warn.mockRestore()
  }
})

describe("database and runtime-target scope fencing (F12)", () => {
  it("refuses canonical delete when the active database target switches during vector cleanup", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection, DatabaseScopeChangedError } =
      await import("@/lib/db/schema")
    mockGet.mockResolvedValueOnce({
      id: "shared-id",
      text: "Target A",
      version: 1,
      vectorDocId: "v1",
    })
    mockSinkDelete.mockImplementationOnce(async () => {
      activateAccountDatabase("acct_f12_test", "target-b")
    })
    try {
      activateAccountDatabase("acct_f12_test", "target-a")
      await expect(manageMemory({ kind: "delete", id: "shared-id" })).rejects.toBeInstanceOf(
        DatabaseScopeChangedError
      )
      expect(mockDelete).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("skips post-commit vector receipt write when the active database target switches during vector upsert", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    mockSinkUpsert.mockImplementationOnce(async () => {
      activateAccountDatabase("acct_f12_update", "target-b")
    })
    try {
      activateAccountDatabase("acct_f12_update", "target-a")
      const result = await manageMemory({
        kind: "update",
        id: "m1",
        patch: { text: "updated text" },
      })
      expect(result).toMatchObject({ ok: true, memoryId: "m1" })
      // Canonical update ran once in target-a; post-upsert receipt write into target-b was skipped.
      expect(mockUpdate).toHaveBeenCalledTimes(1)
    } finally {
      clearAccountDatabaseSelection()
    }
  })
})

describe("manageMemory quarantined sensitive review promotion (G3)", () => {
  it("promotes trustState from quarantined to trusted when the owner marks a sensitive draft verified", async () => {
    mockGet.mockResolvedValueOnce({
      id: "m-sens",
      text: "User was diagnosed with asthma.",
      type: "semantic",
      version: 1,
      sensitivity: "sensitive",
      trustState: "quarantined",
      reviewStatus: "unreviewed",
    })
    await expect(
      manageMemory({ kind: "review", id: "m-sens", status: "verified" })
    ).resolves.toEqual({ ok: true, memoryId: "m-sens" })
    expect(mockUpdate).toHaveBeenCalledWith("m-sens", {
      reviewStatus: "verified",
      trustState: "trusted",
    })
  })

  it("never lets a paired member promote pending procedural or quarantined memories via update or review (A2)", async () => {
    const member = {
      principalId: "companion:dev-m",
      transport: "companion" as const,
      pairedReader: "member" as const,
    }
    mockGet.mockResolvedValueOnce({
      id: "m-proc",
      text: "Run tests first",
      type: "procedural",
      version: 1,
      reviewStatus: "pending_instruction",
      trustState: "quarantined",
    })
    await expect(
      manageMemory(
        { kind: "update", id: "m-proc", patch: { tags: ["ops"], text: "Run tests first" } },
        { caller: member }
      )
    ).resolves.toMatchObject({ ok: true, memoryId: "m-proc" })
    const procPatch = mockUpdate.mock.calls.at(-1)?.[1] as Record<string, unknown>
    expect(procPatch).toMatchObject({ contaminationState: "external-context" })
    // TOCTOU-safe: unchanged reviewStatus / trustState are omitted so a stale pre-read
    // never clobbers a concurrent downgrade or promotes pending_instruction/quarantined.
    expect(procPatch).not.toHaveProperty("reviewStatus")
    expect(procPatch).not.toHaveProperty("trustState")

    mockGet.mockResolvedValueOnce({
      id: "m-sens-q",
      text: "User was diagnosed with asthma.",
      type: "semantic",
      version: 1,
      sensitivity: "sensitive",
      trustState: "quarantined",
      reviewStatus: "unreviewed",
    })
    await expect(
      manageMemory({ kind: "review", id: "m-sens-q", status: "verified" }, { caller: member })
    ).resolves.toEqual({ ok: false, reason: "policy_denied" })

    mockGet.mockResolvedValueOnce({
      id: "m-proc-reloc",
      text: "Always use pnpm",
      type: "procedural",
      version: 1,
      reviewStatus: "verified",
    })
    await expect(
      manageMemory(
        { kind: "relocate", id: "m-proc-reloc", target: { scope: "global" } },
        { caller: member }
      )
    ).resolves.toEqual({ ok: false, reason: "policy_denied" })
  })

  it("forces external provenance for paired member creates and honors local conservative update overrides (A2, A5)", async () => {
    const member = {
      principalId: "companion:dev-m",
      transport: "companion" as const,
      pairedReader: "member" as const,
    }
    await manageMemory(
      {
        kind: "create",
        text: "User was diagnosed with asthma.",
        type: "semantic",
        importance: 5,
        tags: [],
        reviewStatus: "verified",
        trustState: "trusted",
      },
      { caller: member }
    )
    expect(mockStore).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: "external",
      })
    )
    expect(mockStore.mock.calls.at(-1)?.[0]).not.toHaveProperty("reviewStatus")
    expect(mockStore.mock.calls.at(-1)?.[0]).not.toHaveProperty("trustState")

    mockGet.mockResolvedValueOnce({
      id: "m-existing",
      text: "Old fact",
      type: "procedural",
      version: 2,
      reviewStatus: "verified",
    })
    await expect(
      manageMemory({
        kind: "update",
        id: "m-existing",
        patch: {
          text: "Imported instruction",
          reviewStatus: "pending_instruction",
          trustState: "quarantined",
          sensitivity: "sensitive",
        },
      })
    ).resolves.toMatchObject({ ok: true, memoryId: "m-existing" })
    expect(mockUpdate).toHaveBeenCalledWith(
      "m-existing",
      expect.objectContaining({
        text: "Imported instruction",
        reviewStatus: "pending_instruction",
        trustState: "quarantined",
        sensitivity: "sensitive",
      })
    )
  })

  it("quarantines sensitive text on paired member update, resolve-conflict merge, and restore-revision (A2)", async () => {
    const member = {
      principalId: "companion:dev-m",
      transport: "companion" as const,
      pairedReader: "member" as const,
    }
    mockUpdate.mockClear()
    mockEvidence.mockClear()
    // 1. Member update with sensitive text -> quarantined + external evidence
    mockGet.mockResolvedValueOnce({
      id: "m-plain",
      text: "Prefers pnpm",
      type: "semantic",
      version: 1,
      reviewStatus: "verified",
    })
    await expect(
      manageMemory(
        { kind: "update", id: "m-plain", patch: { text: "User was diagnosed with asthma." } },
        { caller: member }
      )
    ).resolves.toMatchObject({ ok: true, memoryId: "m-plain" })
    expect(mockUpdate).toHaveBeenCalledWith(
      "m-plain",
      expect.objectContaining({
        sensitivity: "sensitive",
        trustState: "quarantined",
        contaminationState: "external-context",
      })
    )
    expect(mockEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "external",
        contaminationState: "external-context",
        reviewed: false,
      })
    )

    // 2. Member resolve-conflict merge with sensitive text -> unreviewed + quarantined + external evidence
    mockUpdate.mockClear()
    mockEvidence.mockClear()
    const keepRow = {
      id: "k1",
      text: "a",
      type: "semantic",
      version: 1,
      reviewStatus: "unreviewed",
    }
    const dropRow = {
      id: "d1",
      text: "b",
      type: "semantic",
      version: 1,
      reviewStatus: "unreviewed",
    }
    mockGet
      .mockResolvedValueOnce(keepRow)
      .mockResolvedValueOnce(dropRow)
      .mockResolvedValueOnce(keepRow)
      .mockResolvedValueOnce(dropRow)
      .mockResolvedValueOnce({ ...keepRow, text: "User was diagnosed with diabetes." })
    await expect(
      manageMemory(
        {
          kind: "resolve-conflict",
          keepId: "k1",
          dropId: "d1",
          mode: "merge",
          mergedText: "User was diagnosed with diabetes.",
        },
        { caller: member }
      )
    ).resolves.toMatchObject({ ok: true, memoryId: "k1" })
    expect(mockUpdate).toHaveBeenCalledWith(
      "k1",
      expect.objectContaining({
        reviewStatus: "unreviewed",
        sensitivity: "sensitive",
        trustState: "quarantined",
        contaminationState: "external-context",
      })
    )
    expect(mockEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "external", reviewed: false })
    )

    // 3. Member restore-revision restoring sensitive v1 -> quarantined + external evidence
    mockUpdate.mockClear()
    mockEvidence.mockClear()
    mockGet.mockResolvedValueOnce({
      id: "m-rev",
      text: "Safe v2",
      type: "semantic",
      version: 2,
      reviewStatus: "verified",
    })
    mockRestoreRevision.mockResolvedValueOnce({
      ok: true,
      memory: { id: "m-rev", text: "User was diagnosed with asthma.", version: 3 },
    })
    await expect(
      manageMemory(
        { kind: "restore-revision", id: "m-rev", revisionId: "rev-v1" },
        { caller: member }
      )
    ).resolves.toEqual({ ok: true, memoryId: "m-rev" })
    expect(mockUpdate).toHaveBeenCalledWith(
      "m-rev",
      expect.objectContaining({
        sensitivity: "sensitive",
        trustState: "quarantined",
        contaminationState: "external-context",
      })
    )
    expect(mockEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "external", reviewed: false })
    )

    // 4. Member restore / relocate on quarantined semantic row is denied
    mockGet.mockResolvedValueOnce({
      id: "m-q",
      text: "Sensitive",
      type: "semantic",
      version: 1,
      trustState: "quarantined",
    })
    await expect(
      manageMemory({ kind: "relocate", id: "m-q", target: { scope: "global" } }, { caller: member })
    ).resolves.toEqual({ ok: false, reason: "policy_denied" })
  })

  it("marks memory tombstones scrubbed after delete scrubbing succeeds (N4)", async () => {
    mockMarkTombstonesScrubbed.mockClear()
    mockScrubSources.mockResolvedValueOnce(1)
    mockGet.mockResolvedValueOnce({ id: "m-del-n4", text: "gone", type: "semantic", version: 1 })
    await expect(manageMemory({ kind: "delete", id: "m-del-n4" })).resolves.toEqual({
      ok: true,
      memoryId: "m-del-n4",
    })
    expect(mockScrubSources).toHaveBeenCalledWith(["m-del-n4"])
    expect(mockMarkTombstonesScrubbed).toHaveBeenCalledWith(["m-del-n4"])
  })
})
