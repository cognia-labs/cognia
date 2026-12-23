/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import { useSessionChanges } from "./use-session-changes"
import type { PatchSet, TaskRun, TaskWorkspace } from "@/lib/task-workspace/types"

const listTaskWorkspaces = jest.fn()
const listTaskRuns = jest.fn()
const getTaskPatchSet = jest.fn()
const readTaskResourceDiff = jest.fn()

jest.mock("@/lib/task-workspace/client", () => ({
  listTaskWorkspaces: (...args: unknown[]) => listTaskWorkspaces(...args),
  listTaskRuns: (...args: unknown[]) => listTaskRuns(...args),
  getTaskPatchSet: (...args: unknown[]) => getTaskPatchSet(...args),
  readTaskResourceDiff: (...args: unknown[]) => readTaskResourceDiff(...args),
}))

function workspace(taskId: string): TaskWorkspace {
  return {
    taskId,
    sessionId: "s1",
    workspaceRoot: "/w",
    state: "ready",
    revision: 1,
    createdAt: 1,
    expiresAt: 2,
    pinned: false,
  }
}

function taskRun(runId: string, createdAt: number, state: TaskRun["state"] = "ready"): TaskRun {
  return {
    runId,
    taskId: "task:1",
    parentRunId: null,
    agentId: "a",
    agentKind: "claude",
    executionRoot: "/w",
    isolationKind: "shadow",
    isolationRef: null,
    workspaceId: null,
    base: { kind: "workingState" },
    workspaceKey: null,
    executionRunId: null,
    traceId: null,
    turnId: null,
    attemptId: null,
    providerAttemptId: null,
    surface: null,
    trackingPolicy: { generatedOutputRoots: [], autoDetect: true },
    baselineRevision: 0,
    state,
    createdAt,
    settledAt: null,
  }
}

function patchSet(
  runId: string,
  paths: Array<{
    path: string
    hunks: number
    beforeHash?: string | null
    afterHash?: string | null
  }>
): PatchSet {
  return {
    patchId: `patch:${runId}`,
    taskId: "task:1",
    runId,
    state: "ready",
    baseRevision: 0,
    appliedRevision: null,
    reversible: true,
    createdAt: 5,
    files: paths.map(({ path, hunks, beforeHash = "b", afterHash = "a" }) => ({
      path,
      oldPath: null,
      kind: "modified" as const,
      resourceKind: "file" as const,
      beforeHash,
      afterHash,
      beforeMode: null,
      afterMode: null,
      binary: false,
      hunks: Array.from({ length: hunks }, (_, index) => ({
        id: `hunk:${index}`,
        header: "@@ -1 +1 @@",
        forwardPatchHash: "f",
        inversePatchHash: "i",
        additions: 1,
        deletions: 0,
      })),
    })),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  listTaskWorkspaces.mockResolvedValue([workspace("task:1")])
  listTaskRuns.mockResolvedValue([taskRun("run:1", 10)])
  getTaskPatchSet.mockResolvedValue(patchSet("run:1", [{ path: "src/a.ts", hunks: 1 }]))
  readTaskResourceDiff.mockResolvedValue("@@ -1 +1 @@\n-a\n+b\n")
})

describe("useSessionChanges", () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it("reports untracked when the host kept no workspace for the session", async () => {
    listTaskWorkspaces.mockResolvedValue([])
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.untracked).toBe(true)
    expect(result.current.runs).toEqual([])
    expect(getTaskPatchSet).not.toHaveBeenCalled()
  })

  it("merges runs across every workspace of the session, newest first", async () => {
    listTaskWorkspaces.mockResolvedValue([workspace("task:1"), workspace("task:2")])
    listTaskRuns.mockImplementation(async (taskId: string) =>
      taskId === "task:1" ? [taskRun("run:old", 10)] : [taskRun("run:new", 99)]
    )
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.runs).toHaveLength(2))
    expect(result.current.runs.map((run) => run.runId)).toEqual(["run:new", "run:old"])
    // Newest is selected, so the default view is the latest turn.
    expect(result.current.selectedRunId).toBe("run:new")
  })

  it("opens the newest turn of the execution run a link named", async () => {
    listTaskRuns.mockResolvedValue([
      { ...taskRun("run:first-try", 10), executionRunId: "exec-1" },
      { ...taskRun("run:retry", 20), executionRunId: "exec-1" },
      { ...taskRun("run:later", 30), executionRunId: "exec-2" },
    ])
    const { result, rerender } = renderHook(
      ({ run }: { run: string }) => useSessionChanges("s1", run),
      { initialProps: { run: "exec-1" } }
    )
    await waitFor(() => expect(result.current.selectedRunId).toBe("run:retry"))
    expect(result.current.linkedRunMissing).toBe(false)

    rerender({ run: "exec-gone" })
    await waitFor(() => expect(result.current.selectedRunId).toBe("run:later"))
    expect(result.current.linkedRunMissing).toBe(true)
  })

  it("projects the selected run's patch set", async () => {
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    expect(result.current.changes?.files).toEqual([
      expect.objectContaining({ path: "src/a.ts", availability: "available" }),
    ])
    expect(result.current.untracked).toBe(false)
  })

  it("leaves changes undefined when a run settled without a patch set", async () => {
    // A run that touched nothing has no patch row at all. "No changes" and
    // "not tracked" must stay distinguishable for the surface.
    getTaskPatchSet.mockResolvedValue(null)
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.changes).toBeUndefined()
    expect(result.current.untracked).toBe(false)
  })

  it("switches the patch set when another run is selected", async () => {
    listTaskRuns.mockResolvedValue([taskRun("run:1", 10), taskRun("run:2", 20)])
    getTaskPatchSet.mockImplementation(async (runId: string) =>
      patchSet(runId, [{ path: `${runId}.ts`, hunks: 1 }])
    )
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes?.runId).toBe("run:2"))
    act(() => result.current.selectRun("run:1"))
    await waitFor(() => expect(result.current.changes?.runId).toBe("run:1"))
    expect(result.current.changes?.files[0].path).toBe("run:1.ts")
  })

  it("discards an in-flight diff after another run is selected", async () => {
    listTaskRuns.mockResolvedValue([taskRun("run:old", 20), taskRun("run:new", 10)])
    getTaskPatchSet.mockImplementation(async (runId: string) =>
      patchSet(runId, [{ path: "src/a.ts", hunks: 1 }])
    )
    let resolveOldDiff!: (value: string) => void
    readTaskResourceDiff.mockImplementation(
      async (runId: string) =>
        runId === "run:old"
          ? new Promise<string>((resolve) => {
              resolveOldDiff = resolve
            })
          : "new run diff"
    )

    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes?.runId).toBe("run:old"))
    act(() => result.current.loadDiff("src/a.ts"))
    await waitFor(() => expect(result.current.diffs["src/a.ts"]?.status).toBe("loading"))

    act(() => result.current.selectRun("run:new"))
    await waitFor(() => expect(result.current.changes?.runId).toBe("run:new"))
    await act(async () => resolveOldDiff("old run diff"))

    expect(result.current.diffs["src/a.ts"]).toBeUndefined()
  })

  it("loads a file body on demand and never before", async () => {
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    expect(readTaskResourceDiff).not.toHaveBeenCalled()

    act(() => result.current.loadDiff("src/a.ts"))
    await waitFor(() =>
      expect(result.current.diffs["src/a.ts"]).toEqual({
        status: "loaded",
        text: "@@ -1 +1 @@\n-a\n+b\n",
      })
    )
    expect(readTaskResourceDiff).toHaveBeenCalledWith("run:1", "src/a.ts", false)
  })

  it("never requests a sensitive path, even though the ledger stored hunks for it", async () => {
    getTaskPatchSet.mockResolvedValue(patchSet("run:1", [{ path: "app/.env", hunks: 2 }]))
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    expect(result.current.changes?.files[0].availability).toBe("sensitive")

    act(() => result.current.loadDiff("app/.env"))
    expect(readTaskResourceDiff).not.toHaveBeenCalled()
    expect(result.current.diffs["app/.env"]).toBeUndefined()
  })

  it("never requests a file with no textual diff (metadata-only / equal hashes) (F11)", async () => {
    getTaskPatchSet.mockResolvedValue(
      patchSet("run:1", [{ path: "src/chmod.sh", hunks: 0, beforeHash: "same", afterHash: "same" }])
    )
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    expect(result.current.changes?.files[0].availability).toBe("noTextDiff")
    act(() => result.current.loadDiff("src/chmod.sh"))
    expect(readTaskResourceDiff).not.toHaveBeenCalled()
  })

  it("reconstructs a legacy zero-hunk text record when retained before/after hashes differ (F11)", async () => {
    getTaskPatchSet.mockResolvedValue(
      patchSet("run:1", [{ path: "src/new.ts", hunks: 0, beforeHash: "b", afterHash: "a" }])
    )
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    expect(result.current.changes?.files[0].availability).toBe("available")
    act(() => result.current.loadDiff("src/new.ts"))
    await waitFor(() => expect(readTaskResourceDiff).toHaveBeenCalledWith("run:1", "src/new.ts", false))
  })

  it("distinguishes an empty body from a loaded one", async () => {
    // The host answers "" rather than an error when it has no stored hunks.
    // Rendering that as a diff would read as "this file is unchanged".
    readTaskResourceDiff.mockResolvedValue("   \n")
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    act(() => result.current.loadDiff("src/a.ts"))
    await waitFor(() => expect(result.current.diffs["src/a.ts"]).toEqual({ status: "empty" }))
  })

  it("surfaces a body failure against the file that failed", async () => {
    readTaskResourceDiff.mockRejectedValue(new Error("forbidden"))
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    act(() => result.current.loadDiff("src/a.ts"))
    await waitFor(() =>
      expect(result.current.diffs["src/a.ts"]).toEqual({ status: "error", message: "forbidden" })
    )
  })

  it("does not re-request a body it already holds", async () => {
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    act(() => result.current.loadDiff("src/a.ts"))
    await waitFor(() => expect(result.current.diffs["src/a.ts"]?.status).toBe("loaded"))
    act(() => result.current.loadDiff("src/a.ts"))
    expect(readTaskResourceDiff).toHaveBeenCalledTimes(1)
  })

  it("allows a retry after a failed body, unlike a successful one", async () => {
    readTaskResourceDiff.mockRejectedValueOnce(new Error("timeout"))
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes).toBeDefined())
    act(() => result.current.loadDiff("src/a.ts"))
    await waitFor(() => expect(result.current.diffs["src/a.ts"]?.status).toBe("error"))
    act(() => result.current.loadDiff("src/a.ts"))
    await waitFor(() => expect(result.current.diffs["src/a.ts"]?.status).toBe("loaded"))
    expect(readTaskResourceDiff).toHaveBeenCalledTimes(2)
  })

  it("surfaces a listing failure instead of reporting an untracked session", async () => {
    listTaskWorkspaces.mockRejectedValue(new Error("not paired"))
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe("not paired")
    expect(result.current.untracked).toBe(false)
  })

  it("keeps the still-running state of a run so the surface can say so", async () => {
    listTaskRuns.mockResolvedValue([taskRun("run:1", 10, "running")])
    getTaskPatchSet.mockResolvedValue(null)
    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.runs[0].state).toBe("running")
    expect(result.current.changes).toBeUndefined()
  })

  it("refreshes the selected patch after a running task settles", async () => {
    jest.useFakeTimers()
    listTaskRuns
      .mockResolvedValueOnce([taskRun("run:1", 10, "running")])
      .mockResolvedValueOnce([taskRun("run:1", 10, "ready")])
    getTaskPatchSet
      .mockResolvedValueOnce(null)
      .mockResolvedValue(patchSet("run:1", [{ path: "src/settled.ts", hunks: 1 }]))

    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.runs[0]?.state).toBe("running"))
    expect(result.current.changes).toBeUndefined()

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_500)
    })

    await waitFor(() => expect(result.current.runs[0]?.state).toBe("ready"))
    await waitFor(() => expect(result.current.changes?.runId).toBe("run:1"))
    expect(result.current.changes?.files[0].path).toBe("src/settled.ts")
  })

  it("discovers new runs that start after the session was already idle/settled (F01)", async () => {
    jest.useFakeTimers()
    listTaskRuns
      .mockResolvedValueOnce([taskRun("run:1", 10, "ready")])
      .mockResolvedValueOnce([taskRun("run:2", 20, "ready"), taskRun("run:1", 10, "ready")])
    getTaskPatchSet.mockImplementation(async (runId: string) =>
      patchSet(runId, [{ path: `${runId}.ts`, hunks: 1 }])
    )

    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.runs.map((r) => r.runId)).toEqual(["run:1"]))

    await act(async () => {
      await jest.advanceTimersByTimeAsync(4_000)
    })

    await waitFor(() =>
      expect(result.current.runs.map((r) => r.runId)).toEqual(["run:2", "run:1"])
    )
  })

  it("keeps already-loaded diffs visible when a background discovery poll transiently fails (R3-P1 #5)", async () => {
    jest.useFakeTimers()
    listTaskWorkspaces
      .mockResolvedValueOnce([workspace("task:1")])
      .mockRejectedValueOnce(new Error("transient blip"))
    listTaskRuns.mockResolvedValue([taskRun("run:1", 10, "ready")])
    getTaskPatchSet.mockResolvedValue(patchSet("run:1", [{ path: "src/a.ts", hunks: 1 }]))

    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.changes?.runId).toBe("run:1"))

    await act(async () => {
      await jest.advanceTimersByTimeAsync(4_000)
    })

    expect(result.current.error).toBeUndefined()
    expect(result.current.changes?.runId).toBe("run:1")
  })

  it("preserves a getTaskPatchSet failure across subsequent idle discovery polls (R2C-4)", async () => {
    jest.useFakeTimers()
    listTaskWorkspaces.mockResolvedValue([workspace("task:1")])
    listTaskRuns.mockResolvedValue([taskRun("run:1", 10, "ready")])
    getTaskPatchSet.mockRejectedValue(new Error("patch read failed"))

    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.error).toBe("patch read failed"))

    await act(async () => {
      await jest.advanceTimersByTimeAsync(4_000)
    })

    expect(result.current.error).toBe("patch read failed")
    expect(result.current.changes).toBeUndefined()
  })

  it("clears loadingPatch, patchError, and changes when runs become empty (R3-6)", async () => {
    jest.useFakeTimers()
    listTaskWorkspaces.mockResolvedValue([workspace("task:1")])
    listTaskRuns
      .mockResolvedValueOnce([taskRun("run:1", 10, "ready")])
      .mockResolvedValueOnce([])
    getTaskPatchSet.mockRejectedValue(new Error("patch read failed"))

    const { result } = renderHook(() => useSessionChanges("s1"))
    await waitFor(() => expect(result.current.error).toBe("patch read failed"))

    await act(async () => {
      await jest.advanceTimersByTimeAsync(4_000)
    })

    await waitFor(() => expect(result.current.untracked).toBe(true))
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBeUndefined()
    expect(result.current.changes).toBeUndefined()
  })
})
