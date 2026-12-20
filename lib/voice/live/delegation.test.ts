import type { ChatSession } from "@cognia/agent-config-types"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import {
  buildVoiceDelegationId,
  cancelVoiceDelegation,
  listSessionVoiceDelegations,
  submitVoiceDelegation,
} from "./delegation"

describe("voice delegation (PG2)", () => {
  it("generates deterministic idempotency keys regardless of whitespace or case", () => {
    const a = buildVoiceDelegationId("sess-1", "call-1", "Run the deploy checks")
    const b = buildVoiceDelegationId("sess-1", "call-1", "  run   the deploy checks ")
    const c = buildVoiceDelegationId("sess-1", "call-1", "Different task")

    expect(a).toBe(b)
    expect(a).not.toBe(c)
  })

  it("creates a canonical delegation run, registers pending parent adoption, and dispatches once", async () => {
    const seenIds = new Set<string>()
    const acceptDelegation = jest.fn(async (input: { delegationId: string }) => {
      const created = !seenIds.has(input.delegationId)
      seenIds.add(input.delegationId)
      return { runId: `execution:delegation:${input.delegationId}`, created }
    })
    const dispatchComposerAppend = jest.fn(() => true)
    const registerPendingDelegationParent = jest.fn()
    const stageComposerIntent = jest.fn(async () => true)
    const getSession = jest.fn(
      async () => ({ id: "sess-1", projectId: "proj-1" }) as unknown as ChatSession
    )

    const first = await submitVoiceDelegation({
      sessionId: "sess-1",
      callId: "call-42",
      task: "Refactor the billing service and run tests",
      now: () => 1_700_000_000_000,
      deps: {
        acceptDelegation,
        dispatchComposerAppend,
        registerPendingDelegationParent,
        stageComposerIntent,
        getSession,
      },
    })

    expect(first).toMatchObject({
      sessionId: "sess-1",
      summary: "Refactor the billing service and run tests",
      status: "running",
      created: true,
      dispatchedToChat: true,
    })
    expect(registerPendingDelegationParent).toHaveBeenCalledWith("sess-1", first.runId)
    expect(stageComposerIntent).not.toHaveBeenCalled()
    expect(dispatchComposerAppend).toHaveBeenCalledTimes(1)

    // Repeat of the same spoken task in the same call -> deduplicated, no second chat turn!
    const repeat = await submitVoiceDelegation({
      sessionId: "sess-1",
      callId: "call-42",
      task: "  refactor the billing service and run tests ",
      now: () => 1_700_000_005_000,
      deps: {
        acceptDelegation,
        dispatchComposerAppend,
        registerPendingDelegationParent,
        stageComposerIntent,
        getSession,
      },
    })

    expect(repeat.runId).toBe(first.runId)
    expect(repeat.created).toBe(false)
    expect(repeat.dispatchedToChat).toBe(false)
    expect(dispatchComposerAppend).toHaveBeenCalledTimes(1)
  })

  it("stages an auto-send composer intent when a freshly created blank-chat session is not yet mounted", async () => {
    const ensureSession = jest.fn(async () => "sess-new")
    const acceptDelegation = jest.fn(async (input: { delegationId: string }) => ({
      runId: `execution:delegation:${input.delegationId}`,
      created: true,
    }))
    // First synchronous dispatch misses because ComposerAppendBridge has not re-rendered yet.
    const dispatchComposerAppend = jest.fn(() => false)
    const stageComposerIntent = jest.fn(async () => true)
    const registerPendingDelegationParent = jest.fn()

    const record = await submitVoiceDelegation({
      callId: "call-blank",
      task: "Draft release notes",
      ensureSession,
      deps: {
        acceptDelegation,
        dispatchComposerAppend,
        stageComposerIntent,
        registerPendingDelegationParent,
        getSession: jest.fn(async () => undefined),
      },
    })

    expect(ensureSession).toHaveBeenCalledTimes(1)
    expect(record.sessionId).toBe("sess-new")
    expect(record.dispatchedToChat).toBe(true)
    expect(registerPendingDelegationParent).toHaveBeenCalledWith("sess-new", record.runId)
    expect(stageComposerIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-new",
        prompt: "Draft release notes",
      })
    )
  })

  it("cancels a delegated run, clears pending parent latch, and aborts active stream independently of hang-up", async () => {
    const cancelRun = jest.fn(async () => undefined)
    const clearPendingDelegationParent = jest.fn()
    const cancelDirectChatSession = jest.fn(async () => true)
    const onAbortSessionStream = jest.fn()

    await cancelVoiceDelegation("execution:delegation:voice:1", {
      sessionId: "sess-1",
      onAbortSessionStream,
      now: () => 9_999,
      deps: { cancelRun, clearPendingDelegationParent, cancelDirectChatSession },
    })

    expect(clearPendingDelegationParent).toHaveBeenCalledWith(
      "sess-1",
      "execution:delegation:voice:1"
    )
    expect(cancelRun).toHaveBeenCalledWith("execution:delegation:voice:1", 9_999)
    expect(cancelDirectChatSession).toHaveBeenCalledWith("sess-1")
    expect(onAbortSessionStream).toHaveBeenCalledTimes(1)
  })

  it("enriches durable delegations with child waiting status, pending approval counts, and summary detail", async () => {
    const listExecutionRuns = jest.fn(
      async () =>
        [
          {
            id: "execution:delegation:voice:s1:c1:abcd",
            kind: "delegation",
            sourceId: "voice:s1:c1:abcd",
            sessionId: "s1",
            title: "Summarize Q4 metrics",
            status: "running",
            currentRevision: 2,
            startedAt: 1000,
            updatedAt: 2000,
          },
        ] as unknown as ExecutionRun[]
    )
    const listChildExecutionRuns = jest.fn(
      async () =>
        [
          {
            id: "execution:agent-turn:child-1",
            kind: "agent-turn",
            parentRunId: "execution:delegation:voice:s1:c1:abcd",
            sourceId: "child-1",
            sessionId: "s1",
            title: "Chat run",
            status: "waiting",
            currentRevision: 2,
            startedAt: 1100,
            updatedAt: 1900,
            latestSnapshot: {
              summary: "Awaiting shell approval",
            },
          },
        ] as unknown as ExecutionRun[]
    )
    const countPendingInterrupts = jest.fn(async () => 1)

    const items = await listSessionVoiceDelegations("s1", {
      listExecutionRuns,
      listChildExecutionRuns,
      countPendingInterrupts,
    })
    expect(items).toEqual([
      {
        runId: "execution:delegation:voice:s1:c1:abcd",
        delegationId: "voice:s1:c1:abcd",
        sessionId: "s1",
        summary: "Summarize Q4 metrics",
        status: "waiting",
        createdAt: 1000,
        created: false,
        dispatchedToChat: true,
        pendingApprovals: 1,
        latestDetail: "Awaiting shell approval",
        childRunId: "execution:agent-turn:child-1",
      },
    ])
  })
})
