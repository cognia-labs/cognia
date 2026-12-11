/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("@/lib/task-workspace/client", () => ({
  installTaskWorkspaceEventListener: jest.fn(),
  listTaskRuns: jest.fn(),
  listTaskWorkspaces: jest.fn(),
  onTaskWorkspaceLedgerChange: jest.fn(),
}))

import {
  installTaskWorkspaceEventListener,
  listTaskRuns,
  listTaskWorkspaces,
  onTaskWorkspaceLedgerChange,
} from "@/lib/task-workspace/client"
import type { TaskRun, TaskWorkspace } from "@/lib/task-workspace/types"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"

import { orderSessionLedgerRuns, useSessionLedgerRuns } from "./use-session-ledger-runs"

const listTaskWorkspacesMock = jest.mocked(listTaskWorkspaces)
const listTaskRunsMock = jest.mocked(listTaskRuns)
const onLedgerChangeMock = jest.mocked(onTaskWorkspaceLedgerChange)
const installListenerMock = jest.mocked(installTaskWorkspaceEventListener)

function makeTask(taskId: string, over: Partial<TaskWorkspace> = {}): TaskWorkspace {
  return {
    taskId,
    sessionId: "s1",
    workspaceRoot: `/repo/${taskId}`,
    state: "applied",
    revision: 1,
    createdAt: 100,
    expiresAt: 1000,
    pinned: false,
    ...over,
  }
}

function makeRun(
  runId: string,
  taskId: string,
  createdAt: number,
  over: Partial<TaskRun> = {}
): TaskRun {
  return {
    runId,
    taskId,
    parentRunId: null,
    agentId: "agent-1",
    agentKind: "chat",
    executionRoot: `/exec/${runId}`,
    isolationKind: "shadow",
    isolationRef: null,
    workspaceId: null,
    base: { kind: "localHead" },
    workspaceKey: null,
    executionRunId: null,
    traceId: null,
    turnId: null,
    attemptId: null,
    providerAttemptId: null,
    surface: null,
    trackingPolicy: { generatedOutputRoots: [], autoDetect: true },
    baselineRevision: 0,
    state: "ready",
    createdAt,
    settledAt: createdAt + 10,
    ...over,
  }
}

describe("orderSessionLedgerRuns", () => {
  it("flattens tasks and orders runs oldest first with runId tie-breaking", () => {
    const taskA = makeTask("task-a")
    const taskB = makeTask("task-b")
    const ordered = orderSessionLedgerRuns([
      {
        task: taskA,
        runs: [makeRun("run-c", "task-a", 300), makeRun("run-b", "task-a", 200)],
      },
      {
        task: taskB,
        runs: [makeRun("run-a", "task-b", 200), makeRun("run-0", "task-b", 100)],
      },
    ])

    expect(ordered.map((entry) => [entry.run.runId, entry.task.taskId])).toEqual([
      ["run-0", "task-b"],
      ["run-a", "task-b"],
      ["run-b", "task-a"],
      ["run-c", "task-a"],
    ])
  })

  it("returns an empty array when tasks have no runs", () => {
    expect(orderSessionLedgerRuns([])).toEqual([])
    expect(orderSessionLedgerRuns([{ task: makeTask("task-a"), runs: [] }])).toEqual([])
  })
})

describe("useSessionLedgerRuns", () => {
  let ledgerListener: (() => void) | null
  let unsubscribeLedger: jest.Mock
  let unlistenEvents: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    useTaskWorkspaceStore.getState().clear()
    ledgerListener = null
    unsubscribeLedger = jest.fn()
    unlistenEvents = jest.fn()
    onLedgerChangeMock.mockImplementation((listener) => {
      ledgerListener = listener
      return unsubscribeLedger
    })
    installListenerMock.mockResolvedValue(unlistenEvents)
    listTaskWorkspacesMock.mockResolvedValue([])
    listTaskRunsMock.mockResolvedValue([])
  })

  it("stays idle and does not query when sessionId is null", async () => {
    const { result } = renderHook(() => useSessionLedgerRuns(null))
    expect(result.current.runs).toEqual([])
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(listTaskWorkspacesMock).not.toHaveBeenCalled()
    expect(listTaskRunsMock).not.toHaveBeenCalled()
  })

  it("loads tasks and runs for a session in oldest-first order", async () => {
    const taskA = makeTask("task-a")
    const taskB = makeTask("task-b")
    listTaskWorkspacesMock.mockResolvedValue([taskA, taskB])
    listTaskRunsMock.mockImplementation(async (taskId) =>
      taskId === "task-a"
        ? [makeRun("run-2", "task-a", 200)]
        : [makeRun("run-1", "task-b", 100), makeRun("run-3", "task-b", 200)]
    )

    const { result } = renderHook(() => useSessionLedgerRuns("s1"))
    expect(result.current.loading).toBe(true)

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(listTaskWorkspacesMock).toHaveBeenCalledWith("s1")
    expect(result.current.error).toBeNull()
    expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-1", "run-2", "run-3"])
    // R2C-3: browser shells without a local Host must not stamp `{ kind: "local" }`.
    expect(result.current.runs[0].origin).toBeUndefined()
  })

  it("ignores resource events owned by another session even after own events (R2C-1)", async () => {
    const taskA = makeTask("task-a")
    listTaskWorkspacesMock.mockResolvedValue([taskA])
    listTaskRunsMock.mockResolvedValue([makeRun("run-1", "task-a", 100)])

    const { result } = renderHook(() => useSessionLedgerRuns("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))

    // First emit an event for s1 (advancing s1's counter from 0 -> 1).
    act(() => {
      useTaskWorkspaceStore.getState().activate({
        taskId: "task-a",
        runId: "run-1",
        sessionId: "s1",
        workspaceRoot: "/repo",
        executionRoot: "/repo",
        state: "running",
      })
      useTaskWorkspaceStore.getState().ingestEvent({
        taskId: "task-a",
        runId: "run-1",
        revision: 1,
        changes: [],
        overflow: false,
        resyncRequired: false,
      })
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    listTaskWorkspacesMock.mockClear()

    // Now emit an event on another session s-other: s1's counter must stay
    // monotonic (not drop back to 0) and must NOT trigger a refetch.
    act(() => {
      useTaskWorkspaceStore.getState().activate({
        taskId: "task-other",
        runId: "run-other",
        sessionId: "s-other",
        workspaceRoot: "/other",
        executionRoot: "/other",
        state: "running",
      })
      useTaskWorkspaceStore.getState().ingestEvent({
        taskId: "task-other",
        runId: "run-other",
        revision: 1,
        changes: [],
        overflow: false,
        resyncRequired: false,
      })
    })
    expect(listTaskWorkspacesMock).not.toHaveBeenCalled()
  })

  it("re-lists on Host-only resource events even without local session activation (F01)", async () => {
    const taskA = makeTask("task-a")
    listTaskWorkspacesMock.mockResolvedValue([taskA])
    listTaskRunsMock
      .mockResolvedValueOnce([makeRun("run-1", "task-a", 100)])
      .mockResolvedValueOnce([
        makeRun("run-1", "task-a", 100),
        makeRun("run-host-only", "task-a", 200),
      ])

    const { result } = renderHook(() => useSessionLedgerRuns("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-1"])

    // Ingest a Host-only run event without calling activate() for s1.
    act(() => {
      useTaskWorkspaceStore.getState().ingestEvent({
        taskId: "task-a",
        runId: "run-host-only",
        revision: 1,
        changes: [],
        overflow: false,
        resyncRequired: false,
      })
    })

    await waitFor(() =>
      expect(result.current.runs.map((entry) => entry.run.runId)).toEqual([
        "run-1",
        "run-host-only",
      ])
    )
  })

  it("re-reads on ledger change while keeping prior runs visible without blinking empty", async () => {
    const taskA = makeTask("task-a")
    const firstRun = makeRun("run-1", "task-a", 100)
    const secondRun = makeRun("run-2", "task-a", 200)

    listTaskWorkspacesMock.mockResolvedValueOnce([taskA])
    listTaskRunsMock.mockResolvedValueOnce([firstRun])

    const { result } = renderHook(() => useSessionLedgerRuns("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-1"])

    let resolveNextWorkspaces!: (tasks: TaskWorkspace[]) => void
    listTaskWorkspacesMock.mockImplementationOnce(
      () =>
        new Promise<TaskWorkspace[]>((resolve) => {
          resolveNextWorkspaces = resolve
        })
    )
    listTaskRunsMock.mockResolvedValueOnce([firstRun, secondRun])

    act(() => {
      ledgerListener?.()
    })

    // During same-session refresh, loading flips true while previous runs stay rendered.
    expect(result.current.loading).toBe(true)
    expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-1"])

    await act(async () => {
      resolveNextWorkspaces([taskA])
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-1", "run-2"])
  })

  it("re-reads when provisional resource revision updates for the active session run", async () => {
    const taskA = makeTask("task-a")
    listTaskWorkspacesMock.mockResolvedValue([taskA])
    listTaskRunsMock
      .mockResolvedValueOnce([makeRun("run-1", "task-a", 100)])
      .mockResolvedValueOnce([makeRun("run-1", "task-a", 100), makeRun("run-2", "task-a", 200)])

    const { result } = renderHook(() => useSessionLedgerRuns("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => {
      useTaskWorkspaceStore.getState().activate({
        taskId: "task-a",
        runId: "run-2",
        sessionId: "s1",
        workspaceRoot: "/repo/task-a",
        executionRoot: "/exec/run-2",
        state: "running",
      })
      useTaskWorkspaceStore.getState().ingestEvent({
        taskId: "task-a",
        runId: "run-2",
        revision: 3,
        changes: [],
        overflow: false,
        resyncRequired: false,
      })
    })

    await waitFor(() =>
      expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-1", "run-2"])
    )
  })

  it("clears previous session runs immediately when switching to another session", async () => {
    const taskS1 = makeTask("task-1", { sessionId: "s1" })
    listTaskWorkspacesMock.mockResolvedValueOnce([taskS1])
    listTaskRunsMock.mockResolvedValueOnce([makeRun("run-1", "task-1", 100)])

    const { result, rerender } = renderHook(
      ({ sid }: { sid: string | null }) => useSessionLedgerRuns(sid),
      { initialProps: { sid: "s1" } }
    )
    await waitFor(() => expect(result.current.runs).toHaveLength(1))

    let resolveS2!: (tasks: TaskWorkspace[]) => void
    listTaskWorkspacesMock.mockImplementationOnce(
      () =>
        new Promise<TaskWorkspace[]>((resolve) => {
          resolveS2 = resolve
        })
    )

    rerender({ sid: "s2" })
    expect(result.current.loading).toBe(true)
    expect(result.current.runs).toEqual([])

    const taskS2 = makeTask("task-2", { sessionId: "s2" })
    listTaskRunsMock.mockResolvedValueOnce([makeRun("run-2", "task-2", 200)])
    await act(async () => {
      resolveS2([taskS2])
    })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-2"])
  })

  it("reports Error and non-Error failures and recovers on refresh", async () => {
    listTaskWorkspacesMock.mockRejectedValueOnce(new Error("ledger offline"))

    const { result } = renderHook(() => useSessionLedgerRuns("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe("ledger offline")
    expect(result.current.runs).toEqual([])

    listTaskWorkspacesMock.mockRejectedValueOnce("string failure")
    act(() => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.error).toBe("string failure"))

    const taskA = makeTask("task-a")
    listTaskWorkspacesMock.mockResolvedValueOnce([taskA])
    listTaskRunsMock.mockResolvedValueOnce([makeRun("run-1", "task-a", 100)])
    act(() => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.error).toBeNull())
    expect(result.current.runs.map((entry) => entry.run.runId)).toEqual(["run-1"])
  })

  it("cleans up ledger and event listeners on unmount, including late event-listener resolution", async () => {
    const { unmount } = renderHook(() => useSessionLedgerRuns("s1"))
    await waitFor(() => expect(installListenerMock).toHaveBeenCalledTimes(1))

    unmount()
    expect(unsubscribeLedger).toHaveBeenCalledTimes(1)
    expect(unlistenEvents).toHaveBeenCalledTimes(1)

    // Also cover unmount before installTaskWorkspaceEventListener resolves.
    let resolveLateUnlisten!: (fn: () => void) => void
    const lateUnlisten = jest.fn()
    installListenerMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateUnlisten = resolve
        })
    )
    const late = renderHook(() => useSessionLedgerRuns("s1"))
    late.unmount()
    await act(async () => {
      resolveLateUnlisten(lateUnlisten)
    })
    expect(lateUnlisten).toHaveBeenCalledTimes(1)
  })
})
