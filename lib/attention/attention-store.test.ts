/** @jest-environment jsdom */

import "fake-indexeddb/auto"

const isTauriMock = jest.fn()
jest.mock("@/lib/tauri", () => ({
  isTauri: () => isTauriMock(),
}))

const snapshotMock = jest.fn()
jest.mock("@/lib/tauri/fleet", () => ({
  fleetGetSnapshot: () => snapshotMock(),
}))

type Handler = (e: { payload: unknown }) => void
const handlers = new Map<string, Handler>()
jest.mock("@tauri-apps/api/event", () => ({
  listen: (topic: string, handler: Handler) => {
    handlers.set(topic, handler)
    return Promise.resolve(jest.fn(() => handlers.delete(topic)))
  },
}))

import {
  subscribeAttention,
  getAttentionSnapshot,
  getAttentionReadState,
  retryAttentionRead,
  getAttentionServerSnapshot,
  resetAttentionForTests,
} from "./attention-store"
import { useChatStore } from "@/stores/chat/chat-store"
import { usePendingGatesStore } from "@/stores/agent/pending-gates-store"
import { useApprovalJournalStore } from "@/stores/agent/approval-journal-store"
import { fleetStreamStore } from "@/lib/fleet/fleet-stream-store"
import { FLEET_UPDATE_EVENT } from "@/lib/fleet/types"
import type { PendingApproval } from "@cognia/agent-config-types"
import { waitFor } from "@testing-library/react"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"

const flush = () => new Promise((r) => setTimeout(r, 0))

const approval = (requestId: string, sessionId = "s1"): PendingApproval =>
  ({
    requestId,
    sessionId,
    toolUseID: "tu",
    toolName: "Bash",
    input: {},
  }) as PendingApproval

beforeEach(() => {
  jest.clearAllMocks()
  handlers.clear()
  isTauriMock.mockReturnValue(true)
  snapshotMock.mockResolvedValue({ sessions: [], generatedAt: 0 })
  useChatStore.getState().clear()
  usePendingGatesStore.setState({ gates: [] })
  useApprovalJournalStore.setState({ entries: [] })
  fleetStreamStore.resetForTests()
  resetAttentionForTests()
})

describe("attention-store", () => {
  it("starts empty and getServerSnapshot is always empty", () => {
    expect(getAttentionSnapshot()).toEqual([])
    expect(getAttentionServerSnapshot()).toEqual([])
  })

  it("projects a chat approval pushed after subscribing", async () => {
    const onChange = jest.fn()
    const unsub = subscribeAttention(onChange)
    await flush()
    useChatStore.getState().pushApproval(approval("r1"))
    expect(onChange).toHaveBeenCalled()
    const items = getAttentionSnapshot()
    expect(items).toHaveLength(1)
    expect(items[0].id).toBe("chat:r1")
    unsub()
  })

  it("projects team gates and fleet permissions together, priority-sorted", async () => {
    const unsub = subscribeAttention(jest.fn())
    await flush()
    useChatStore.getState().pushApproval(approval("r1"))
    usePendingGatesStore.getState().open({
      key: { scope: "agent-team-budget", id: "run-1" },
      gateType: "budget",
      title: "Budget",
      runId: "run-1",
      teamId: "team-1",
    })
    handlers.get(FLEET_UPDATE_EVENT)!({
      payload: {
        generatedAt: 9,
        sessions: [
          {
            agent: "claude-code",
            sessionId: "f1",
            status: "waiting-permission",
            pendingPermission: { requestId: "p", toolName: "bash", detail: null, requestedAt: 1 },
            projectName: "proj",
            capabilities: { approvePermission: true },
            startedAt: 1,
            lastEventAt: 2,
          },
        ],
      },
    })
    const kinds = getAttentionSnapshot().map((i) => i.kind)
    expect(kinds).toEqual(["fleet-permission", "tool-approval", "hitl-gate"])
    unsub()
  })

  it("does not rebuild the snapshot when unrelated chat state changes", async () => {
    const unsub = subscribeAttention(jest.fn())
    await flush()
    useChatStore.getState().pushApproval(approval("r1"))
    const before = getAttentionSnapshot()
    // Unrelated change: message churn does not touch any pendingApprovals array.
    useChatStore.getState().setStatus("streaming")
    expect(getAttentionSnapshot()).toBe(before)
    unsub()
  })

  it("clearing the approval empties the projection", async () => {
    const unsub = subscribeAttention(jest.fn())
    await flush()
    useChatStore.getState().pushApproval(approval("r1"))
    useChatStore.getState().clearApproval("r1", "s1")
    expect(getAttentionSnapshot()).toEqual([])
    unsub()
  })

  it("detaches upstream subscriptions when the last subscriber leaves", async () => {
    const unsub = subscribeAttention(jest.fn())
    await flush()
    unsub()
    // Snapshot no longer updates after detach.
    useChatStore.getState().pushApproval(approval("r9"))
    expect(getAttentionSnapshot()).toEqual([])
  })

  it("stops counting an approval when its deadline passes, with nothing else changing (O12)", async () => {
    await getDb().executionRunInterrupts.add({
      id: "about-to-lapse",
      runId: "run-lapse",
      type: "tool_approval",
      status: "pending",
      title: "Bash",
      createdAt: 1,
      expiresAt: Date.now() + 250,
    })
    const unsub = subscribeAttention(jest.fn())
    try {
      await waitFor(() =>
        expect(getAttentionSnapshot()).toEqual([expect.objectContaining({ stale: false })])
      )
      await waitFor(() =>
        expect(getAttentionSnapshot()).toEqual([expect.objectContaining({ stale: true })])
      )
    } finally {
      unsub()
      await getDb().executionRunInterrupts.delete("about-to-lapse")
    }
  })

  it("tells runs that ask nothing from runs it could not read, and recovers (N03)", async () => {
    const where = jest.spyOn(getDb().executionRunInterrupts, "where")
    where.mockImplementationOnce(() => {
      throw new Error("closed")
    })
    const onChange = jest.fn()
    const unsub = subscribeAttention(onChange)
    expect(getAttentionReadState()).toBe("loading")
    await waitFor(() => expect(getAttentionReadState()).toBe("failed"))
    onChange.mockClear()

    unsub()
    const resubscribed = subscribeAttention(onChange)
    await waitFor(() => expect(getAttentionReadState()).toBe("ready"))
    expect(onChange).toHaveBeenCalled()
    resubscribed()
    where.mockRestore()
  })

  // D05: the retry button read every other queue again.
  it("reads again on request once it failed, for whoever is still subscribed", async () => {
    const where = jest.spyOn(getDb().executionRunInterrupts, "where")
    where.mockImplementationOnce(() => {
      throw new Error("closed")
    })
    retryAttentionRead()
    expect(where).not.toHaveBeenCalled()
    const unsub = subscribeAttention(jest.fn())
    await waitFor(() => expect(getAttentionReadState()).toBe("failed"))
    retryAttentionRead()
    await waitFor(() => expect(getAttentionReadState()).toBe("ready"))
    const reads = where.mock.calls.length
    retryAttentionRead()
    expect(where).toHaveBeenCalledTimes(reads)
    unsub()
    where.mockRestore()
  })

  it("clears previous account executionRunInterrupts immediately on activateAccountDatabase and loads the next account (A5)", async () => {
    const now = Date.now()
    const acctA = "attention-store-switch-a"
    const acctB = "attention-store-switch-b"

    activateAccountDatabase(acctA)
    await getDb().executionRunInterrupts.put({
      id: "int-acct-a",
      runId: "run-a",
      type: "tool_approval",
      status: "pending",
      title: "Account A pending approval",
      toolName: "gmail_send",
      createdAt: now,
      expiresAt: now + 60_000,
    })

    const onChange = jest.fn()
    const unsub = subscribeAttention(onChange)
    await waitFor(() => {
      expect(getAttentionSnapshot().map((i) => i.id)).toContain("run:int-acct-a")
    })

    activateAccountDatabase(acctB)
    // Synchronously cleared on account switch — zero tick of Account A interrupts.
    expect(getAttentionSnapshot().map((i) => i.id)).not.toContain("run:int-acct-a")

    await getDb().executionRunInterrupts.put({
      id: "int-acct-b",
      runId: "run-b",
      type: "bot_approval",
      status: "pending",
      title: "Account B pending approval",
      createdAt: now + 1,
      expiresAt: now + 60_000,
    })
    await waitFor(() => {
      expect(getAttentionSnapshot().map((i) => i.id)).toEqual(["run:int-acct-b"])
    })

    unsub()
    await getDb()
      .delete()
      .catch(() => undefined)
    activateAccountDatabase(acctA)
    await getDb()
      .delete()
      .catch(() => undefined)
    clearAccountDatabaseSelection()
  })

  it("resets snapshot on detach so account switching while detached never leaks Account A on remount (#6)", async () => {
    const now = Date.now()
    const acctA = "attention-detach-a"
    const acctB = "attention-detach-b"

    activateAccountDatabase(acctA)
    await getDb().executionRunInterrupts.put({
      id: "int-detach-a",
      runId: "run-da",
      type: "tool_approval",
      status: "pending",
      title: "Account A detached secret",
      createdAt: now,
      expiresAt: now + 60_000,
    })

    const unsub = subscribeAttention(() => {})
    await waitFor(() => {
      expect(getAttentionSnapshot().map((i) => i.id)).toContain("run:int-detach-a")
    })

    // Unmount all subscribers (lock/logout), switch accounts while detached, then read snapshot before re-subscribing.
    unsub()
    expect(getAttentionSnapshot()).toEqual([])
    activateAccountDatabase(acctB)
    expect(getAttentionSnapshot()).toEqual([])

    await getDb()
      .delete()
      .catch(() => undefined)
    activateAccountDatabase(acctA)
    await getDb()
      .delete()
      .catch(() => undefined)
    clearAccountDatabaseSelection()
  })
})
