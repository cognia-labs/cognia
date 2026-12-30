const mockBind = jest.fn()
const mockAudit = jest.fn()
const mockAddWitnesses = jest.fn()

jest.mock("@/lib/db/memory-governance", () => ({
  bindMemoryGovernanceOutcome: (...a: unknown[]) => mockBind(...a),
  appendMemoryAuditEvent: (...a: unknown[]) => mockAudit(...a),
  addMemoryWitnesses: (...a: unknown[]) => mockAddWitnesses(...a),
}))

import {
  messageWitnesses,
  recordMemoryCorroboration,
  recordMemoryJobOutcome,
} from "./record-memory-outcome"
import type { ConsolidationOp } from "@cognia/memory/write"

const JOB = { id: "job-1", sessionId: "s1" }
const EVIDENCE = messageWitnesses([{ id: "m2", role: "user" }])

function add(id: string, type = "semantic"): ConsolidationOp {
  return {
    op: "ADD",
    memory: { id, type },
    candidate: { type, text: "x", importance: 5 },
  } as unknown as ConsolidationOp
}

async function record(operations: ConsolidationOp[]) {
  await recordMemoryJobOutcome({
    job: JOB,
    operations,
    contaminationState: "clean",
    evidence: EVIDENCE,
    auditReason: "automatic_learning",
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockBind.mockResolvedValue({})
  mockAudit.mockResolvedValue({})
  mockAddWitnesses.mockResolvedValue(1)
})

describe("recordMemoryJobOutcome", () => {
  it("propagates binding failures when evidence is part of a canonical transaction", async () => {
    mockBind.mockRejectedValueOnce(new Error("evidence storage failed"))
    await expect(
      recordMemoryJobOutcome({
        job: JOB,
        operations: [add("m1")],
        contaminationState: "clean",
        evidence: EVIDENCE,
        auditReason: "automatic_learning",
        propagateErrors: true,
      })
    ).rejects.toThrow("evidence storage failed")
    expect(mockAudit).not.toHaveBeenCalled()
  })
  it("writes the patch, evidence and audit in one transaction", async () => {
    await record([add("m1")])
    expect(mockBind).toHaveBeenCalledTimes(1)
    expect(mockBind).toHaveBeenCalledWith({
      memoryId: "m1",
      patch: {
        evidenceState: "supported",
        reviewStatus: "unreviewed",
        contaminationState: "clean",
        sensitivity: "normal",
      },
      evidence: [
        {
          kind: "message",
          sourceId: "m2",
          messageId: "m2",
          sessionId: "s1",
          contaminationState: "clean",
          reviewed: false,
          sourceRole: "user",
        },
      ],
      audit: { action: "created", sessionId: "s1", reason: "automatic_learning" },
    })
  })

  it("holds a procedural memory back for review", async () => {
    await record([add("m1", "procedural")])
    expect(mockBind).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({ reviewStatus: "pending_instruction" }),
      })
    )
  })

  it("marks a conflict as one", async () => {
    const conflict = {
      op: "CONFLICT",
      memory: { id: "m1", type: "semantic" },
      candidate: { type: "semantic", text: "x", importance: 5 },
    } as unknown as ConsolidationOp
    await record([conflict])
    expect(mockBind).toHaveBeenCalledWith(
      expect.objectContaining({ patch: expect.objectContaining({ reviewStatus: "conflict" }) })
    )
  })

  it("lets each operation name the messages it came from", async () => {
    await recordMemoryJobOutcome({
      job: JOB,
      operations: [add("m1"), add("m2")],
      contaminationState: "clean",
      evidence: (operation) =>
        messageWitnesses(
          "memory" in operation && operation.memory.id === "m1"
            ? [{ id: "u1", role: "user" }]
            : [
                { id: "u1", role: "user" },
                { id: "a1", role: "assistant" },
              ]
        ),
      auditReason: "session_distillation",
    })
    const sources = mockBind.mock.calls.map(([call]) =>
      call.evidence.map((row: { messageId: string }) => row.messageId)
    )
    expect(sources).toEqual([["u1"], ["u1", "a1"]])
  })

  it("skips operations that touched no row", async () => {
    const noop = { op: "NOOP", candidate: { type: "semantic", text: "x", importance: 5 } }
    await record([noop as unknown as ConsolidationOp, add("m1")])
    expect(mockBind).toHaveBeenCalledTimes(1)
    expect(mockBind).toHaveBeenCalledWith(expect.objectContaining({ memoryId: "m1" }))
  })

  it("carries contamination onto both the row and its evidence", async () => {
    await recordMemoryJobOutcome({
      job: JOB,
      operations: [add("m1")],
      contaminationState: "external-context",
      evidence: EVIDENCE,
      auditReason: "automatic_learning",
    })
    expect(mockBind).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({ contaminationState: "external-context" }),
        evidence: [expect.objectContaining({ contaminationState: "external-context" })],
      })
    )
  })

  // `bindMemoryGovernanceOutcome` throws when the row vanished mid-run, where
  // the old `updateMemory` silently no-opped. Failing the job would turn one
  // deleted memory into a retry loop.
  it("records the gap and keeps going when a memory was deleted mid-run", async () => {
    mockBind.mockRejectedValueOnce(new Error("Memory not found"))
    await record([add("gone"), add("m2")])
    expect(mockBind).toHaveBeenCalledTimes(2)
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryId: "gone",
        reason: "governance_projection_failed",
        metadata: { jobId: "job-1" },
      })
    )
  })

  it("never rejects when even the gap record fails", async () => {
    mockBind.mockRejectedValue(new Error("Memory not found"))
    mockAudit.mockRejectedValue(new Error("ledger down"))
    await expect(record([add("gone")])).resolves.toBeUndefined()
  })

  it("omits sessionId entirely for a job that has none", async () => {
    await recordMemoryJobOutcome({
      job: { id: "job-2" },
      operations: [add("m1")],
      contaminationState: "clean",
      evidence: [{ kind: "checkpoint", sourceId: "x" }],
      auditReason: "automatic_learning",
    })
    const [call] = mockBind.mock.calls[0] as [
      { evidence: Record<string, unknown>[]; audit: Record<string, unknown> },
    ]
    expect(call.evidence[0]).not.toHaveProperty("sessionId")
    expect(call.audit).not.toHaveProperty("sessionId")
  })

  it("quarantines sensitive-topic memories unless allowSensitiveTopics is enabled (G3)", async () => {
    const sensitiveAdd = {
      op: "ADD",
      memory: {
        id: "m-sens",
        type: "semantic",
        text: "The user was diagnosed with asthma last year.",
      },
      candidate: {
        type: "semantic",
        text: "The user was diagnosed with asthma last year.",
        importance: 7,
      },
    } as unknown as ConsolidationOp

    await recordMemoryJobOutcome({
      job: JOB,
      operations: [sensitiveAdd],
      contaminationState: "clean",
      allowSensitiveTopics: false,
      evidence: EVIDENCE,
      auditReason: "automatic_learning",
    })
    expect(mockBind).toHaveBeenCalledWith(
      expect.objectContaining({
        memoryId: "m-sens",
        patch: expect.objectContaining({
          sensitivity: "sensitive",
          trustState: "quarantined",
          reviewStatus: "unreviewed",
        }),
        audit: expect.objectContaining({
          reason: "sensitive_topic_quarantined",
          metadata: { sensitiveCategories: "health" },
        }),
      })
    )

    mockBind.mockClear()
    await recordMemoryJobOutcome({
      job: JOB,
      operations: [sensitiveAdd],
      contaminationState: "clean",
      allowSensitiveTopics: true,
      evidence: EVIDENCE,
      auditReason: "automatic_learning",
    })
    const [allowedCall] = mockBind.mock.calls[0] as [Record<string, Record<string, unknown>>]
    expect(allowedCall.patch.sensitivity).toBe("sensitive")
    expect(allowedCall.patch).not.toHaveProperty("trustState")
    expect(allowedCall.audit.reason).toBe("automatic_learning")
  })
})

function corroborate(targetId: string): ConsolidationOp {
  return {
    op: "NOOP",
    targetId,
    candidate: { type: "semantic", text: "x", importance: 5 },
  } as unknown as ConsolidationOp
}

describe("corroboration (NOOP with targetId)", () => {
  it("attaches evidence only: no governance patch and no audit event", async () => {
    await record([corroborate("m7")])
    expect(mockBind).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
    expect(mockAddWitnesses.mock.calls).toEqual([
      [
        "m7",
        [
          {
            kind: "message",
            sourceId: "m2",
            messageId: "m2",
            sessionId: "s1",
            contaminationState: "clean",
            reviewed: false,
            sourceRole: "user",
          },
        ],
      ],
    ])
  })

  it("still binds the other operations of the same job", async () => {
    await record([corroborate("m7"), add("m1")])
    expect(mockAddWitnesses).toHaveBeenCalledWith("m7", expect.anything())
    expect(mockBind).toHaveBeenCalledTimes(1)
    expect(mockBind).toHaveBeenCalledWith(expect.objectContaining({ memoryId: "m1" }))
  })

  it("carries the job contamination onto the corroborating evidence", async () => {
    await recordMemoryJobOutcome({
      job: JOB,
      operations: [corroborate("m7")],
      contaminationState: "external-context",
      evidence: EVIDENCE,
      auditReason: "automatic_learning",
    })
    expect(mockAddWitnesses).toHaveBeenCalledWith("m7", [
      expect.objectContaining({ contaminationState: "external-context" }),
    ])
  })

  it("swallows an evidence write failure and keeps processing the job", async () => {
    mockAddWitnesses.mockRejectedValueOnce(new Error("db down"))
    await expect(record([corroborate("m7"), add("m1")])).resolves.toBeUndefined()
    expect(mockBind).toHaveBeenCalledWith(expect.objectContaining({ memoryId: "m1" }))
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("omits sessionId and sourceRole when absent", async () => {
    await recordMemoryCorroboration({
      memoryId: "m7",
      contaminationState: "clean",
      evidence: [{ kind: "checkpoint", sourceId: "x" }],
    })
    expect(mockAddWitnesses).toHaveBeenCalledWith("m7", [
      { kind: "checkpoint", sourceId: "x", contaminationState: "clean", reviewed: false },
    ])
  })

  it("recordMemoryCorroboration never rejects", async () => {
    mockAddWitnesses.mockRejectedValue(new Error("db down"))
    await expect(
      recordMemoryCorroboration({
        memoryId: "m7",
        sessionId: "s1",
        contaminationState: "clean",
        evidence: EVIDENCE,
      })
    ).resolves.toBeUndefined()
  })
})
