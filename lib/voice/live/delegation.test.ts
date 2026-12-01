import type { ChatSession } from "@cognia/agent-config-types"
import type { ExecutionRun } from "@/types/execution/run"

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

  it("creates a canonical delegation run and dispatches the real chat turn once", async () => {
    const seenIds = new Set<string>()
    const acceptDelegation = jest.fn(async (input: { delegationId: string }) => {
      const created = !seenIds.has(input.delegationId)
      seenIds.add(input.delegationId)
      return { runId: `execution:delegation:${input.delegationId}`, created }
    })
    const dispatchComposerAppend = jest.fn(() => true)
    const getSession = jest.fn(
      async () => ({ id: "sess-1", projectId: "proj-1" }) as unknown as ChatSession
    )

    const first = await submitVoiceDelegation({
      sessionId: "sess-1",
      callId: "call-42",
      task: "Refactor the billing service and run tests",
      now: () => 1_700_000_000_000,
      deps: { acceptDelegation, dispatchComposerAppend, getSession },
    })

    expect(first).toMatchObject({
      sessionId: "sess-1",
      summary: "Refactor the billing service and run tests",
      status: "running",
      created: true,
      dispatchedToChat: true,
    })
    expect(acceptDelegation).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        projectId: "proj-1",
      })
    )
    expect(dispatchComposerAppend).toHaveBeenCalledTimes(1)
    expect(dispatchComposerAppend).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        text: "Refactor the billing service and run tests",
        submit: true,
      })
    )

    // Repeat of the same spoken task in the same call -> deduplicated, no second chat turn!
    const repeat = await submitVoiceDelegation({
      sessionId: "sess-1",
      callId: "call-42",
      task: "  refactor the billing service and run tests ",
      now: () => 1_700_000_005_000,
      deps: { acceptDelegation, dispatchComposerAppend, getSession },
    })

    expect(repeat.runId).toBe(first.runId)
    expect(repeat.created).toBe(false)
    expect(repeat.dispatchedToChat).toBe(false)
    expect(dispatchComposerAppend).toHaveBeenCalledTimes(1)
  })

  it("mints a session via ensureSession when delegating from a blank chat", async () => {
    const ensureSession = jest.fn(async () => "sess-new")
    const acceptDelegation = jest.fn(async (input: { delegationId: string }) => ({
      runId: `execution:delegation:${input.delegationId}`,
      created: true,
    }))
    const dispatchComposerAppend = jest.fn(() => true)

    const record = await submitVoiceDelegation({
      callId: "call-blank",
      task: "Draft release notes",
      ensureSession,
      deps: {
        acceptDelegation,
        dispatchComposerAppend,
        getSession: jest.fn(async () => undefined),
      },
    })

    expect(ensureSession).toHaveBeenCalledTimes(1)
    expect(record.sessionId).toBe("sess-new")
    expect(dispatchComposerAppend).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "sess-new", submit: true })
    )
  })

  it("cancels a delegated run independently of hanging up Live Voice", async () => {
    const cancelRun = jest.fn(async () => undefined)
    const onAbortSessionStream = jest.fn()

    await cancelVoiceDelegation("execution:delegation:voice:1", {
      onAbortSessionStream,
      now: () => 9_999,
      deps: { cancelRun },
    })

    expect(cancelRun).toHaveBeenCalledWith("execution:delegation:voice:1", 9_999)
    expect(onAbortSessionStream).toHaveBeenCalledTimes(1)
  })

  it("lists durable session delegations after call hang-up", async () => {
    const listExecutionRuns = jest.fn(
      async () =>
        [
          {
            id: "execution:delegation:voice:s1:c1:abcd",
            kind: "delegation",
            sourceId: "voice:s1:c1:abcd",
            sessionId: "s1",
            title: "Summarize Q4 metrics",
            status: "completed",
            currentRevision: 3,
            startedAt: 1000,
            updatedAt: 2000,
          },
        ] as unknown as ExecutionRun[]
    )

    const items = await listSessionVoiceDelegations("s1", { listExecutionRuns })
    expect(items).toEqual([
      {
        runId: "execution:delegation:voice:s1:c1:abcd",
        delegationId: "voice:s1:c1:abcd",
        sessionId: "s1",
        summary: "Summarize Q4 metrics",
        status: "completed",
        createdAt: 1000,
        created: false,
        dispatchedToChat: true,
      },
    ])
  })
})
