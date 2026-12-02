/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { hasWorkspaceFsBackend } from "@/lib/files/workspace-backend"
import {
  installTaskWorkspaceEventListener,
  listTaskResources,
  listTaskWorkspaces,
} from "@/lib/task-workspace/client"
import type { ResourceChange } from "@/lib/task-workspace/types"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"

import {
  summarizeResourceChanges,
  useSessionResourceChanges,
  type SessionResourceChange,
} from "./use-session-resource-changes"

jest.mock("@/lib/files/workspace-backend", () => ({ hasWorkspaceFsBackend: jest.fn(() => true) }))
jest.mock("@/lib/task-workspace/client", () => ({
  installTaskWorkspaceEventListener: jest.fn(),
  listTaskResources: jest.fn(),
  listTaskWorkspaces: jest.fn(),
}))

function change(path: string, insertions: number | null, deletions: number | null) {
  return { runId: "r1", path, kind: "modified", insertions, deletions } as ResourceChange
}

function tagged(
  path: string,
  insertions: number | null,
  deletions: number | null,
  extra: { taskId?: string; runId?: string } = {}
): SessionResourceChange {
  return { ...change(path, insertions, deletions), taskId: "t1", workspaceRoot: "/repo", ...extra }
}

beforeEach(() => {
  jest.mocked(hasWorkspaceFsBackend).mockReturnValue(true)
  jest.mocked(installTaskWorkspaceEventListener).mockReset().mockResolvedValue(jest.fn())
  jest.mocked(listTaskWorkspaces).mockReset().mockResolvedValue([])
  jest.mocked(listTaskResources).mockReset().mockResolvedValue([])
  useTaskWorkspaceStore.setState({ activeBySession: {}, resourcesByTask: {}, provisionalByRun: {} })
})

describe("summarizeResourceChanges", () => {
  it("sums known line counts", () => {
    expect(summarizeResourceChanges([tagged("a", 3, 1), tagged("b", 10, 0)])).toEqual({
      files: 2,
      changes: 2,
      insertions: 13,
      deletions: 1,
      linesKnown: true,
    })
  })

  it("marks the totals unknown when any file has no counts", () => {
    expect(summarizeResourceChanges([tagged("a", 3, 1), tagged("img.png", null, null)])).toEqual({
      files: 2,
      changes: 2,
      insertions: 3,
      deletions: 1,
      linesKnown: false,
    })
  })

  // A11: one file changed by two runs is one file with two change records.
  it("counts a file changed by several runs once, keeping every change record", () => {
    expect(
      summarizeResourceChanges([
        tagged("same.ts", 4, 2, { runId: "run1" }),
        tagged("same.ts", 3, 1, { runId: "run2" }),
      ])
    ).toEqual({ files: 1, changes: 2, insertions: 7, deletions: 3, linesKnown: true })
  })

  // Each task workspace has its own root, so the same relative path in two of
  // them names two different files.
  it("keeps the same path in two task workspaces as two files", () => {
    expect(
      summarizeResourceChanges([
        tagged("src/index.ts", 1, 0, { taskId: "t1" }),
        tagged("src/index.ts", 1, 0, { taskId: "t2" }),
      ])
    ).toMatchObject({ files: 2, changes: 2 })
  })

  it("reports zero files for no data", () => {
    expect(summarizeResourceChanges(undefined)).toEqual({
      files: 0,
      changes: 0,
      insertions: 0,
      deletions: 0,
      linesKnown: true,
    })
  })
})

describe("useSessionResourceChanges", () => {
  it("lists every workspace bound to the session and totals the lines", async () => {
    jest.mocked(listTaskWorkspaces).mockResolvedValue([
      { taskId: "t1", sessionId: "s1" },
      { taskId: "t-other", sessionId: "s2" },
    ] as never)
    jest.mocked(listTaskResources).mockResolvedValue([change("a.ts", 4, 2)])
    const { result } = renderHook(() => useSessionResourceChanges("s1"))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.settled).toBe(true))
    expect(listTaskResources).toHaveBeenCalledTimes(1)
    expect(listTaskResources).toHaveBeenCalledWith("t1")
    expect(result.current.tracked).toBe(true)
    expect(result.current.totals).toEqual({
      files: 1,
      changes: 1,
      insertions: 4,
      deletions: 2,
      linesKnown: true,
    })
  })

  it("reports a failed listing and recovers on retry", async () => {
    jest.mocked(listTaskWorkspaces).mockRejectedValueOnce(new Error("offline"))
    const { result } = renderHook(() => useSessionResourceChanges("s1"))
    await waitFor(() => expect(result.current.failed).toBe(true))
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.failed).toBe(false))
    expect(result.current.settled).toBe(true)
    expect(result.current.tracked).toBe(false)
  })

  it("does nothing on a host without a workspace backend", () => {
    jest.mocked(hasWorkspaceFsBackend).mockReturnValue(false)
    const { result } = renderHook(() => useSessionResourceChanges("s1"))
    expect(result.current).toMatchObject({ available: false, loading: false, failed: false })
    expect(listTaskWorkspaces).not.toHaveBeenCalled()
    expect(installTaskWorkspaceEventListener).not.toHaveBeenCalled()
  })

  it("lists nothing for a surface with no conversation", () => {
    const { result } = renderHook(() => useSessionResourceChanges(null))
    expect(result.current).toMatchObject({ available: false, loading: false, tracked: false })
    expect(result.current.totals.files).toBe(0)
    expect(listTaskWorkspaces).not.toHaveBeenCalled()
    expect(installTaskWorkspaceEventListener).not.toHaveBeenCalled()
  })

  it("shows the cached list for the active run while the refresh is in flight", () => {
    jest.mocked(listTaskWorkspaces).mockReturnValue(new Promise(() => {}))
    useTaskWorkspaceStore.setState({
      activeBySession: {
        s1: { taskId: "t1", runId: "r1", state: "running", workspaceRoot: "/repo" } as never,
      },
      resourcesByTask: { t1: [change("cached.ts", 1, 1)] },
    })
    const { result } = renderHook(() => useSessionResourceChanges("s1"))
    expect(result.current.loading).toBe(false)
    expect(result.current.resources?.map((r) => r.path)).toEqual(["cached.ts"])
    expect(result.current.tracked).toBe(true)
  })

  it("deduplicates event listeners and in-flight IPC fetches across concurrent mounts", async () => {
    const unsubscribe = jest.fn()
    jest.mocked(installTaskWorkspaceEventListener).mockResolvedValue(unsubscribe)
    let resolveWorkspaces!: (rows: Array<{ taskId: string; sessionId: string }>) => void
    jest.mocked(listTaskWorkspaces).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWorkspaces = resolve as never
        })
    )
    jest.mocked(listTaskResources).mockResolvedValue([change("shared.ts", 5, 1)])

    const h1 = renderHook(() => useSessionResourceChanges("s-shared"))
    const h2 = renderHook(() => useSessionResourceChanges("s-shared"))
    const h3 = renderHook(() => useSessionResourceChanges("s-shared"))

    expect(installTaskWorkspaceEventListener).toHaveBeenCalledTimes(1)
    expect(listTaskWorkspaces).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveWorkspaces([{ taskId: "t-shared", sessionId: "s-shared" }])
    })
    await waitFor(() => {
      expect(h1.result.current.settled).toBe(true)
      expect(h2.result.current.settled).toBe(true)
      expect(h3.result.current.settled).toBe(true)
    })

    expect(listTaskResources).toHaveBeenCalledTimes(1)
    expect(h1.result.current.totals.files).toBe(1)
    expect(h2.result.current.totals.files).toBe(1)
    expect(h3.result.current.totals.files).toBe(1)

    h1.unmount()
    h2.unmount()
    expect(unsubscribe).not.toHaveBeenCalled()
    h3.unmount()
    await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1))
  })
})

// A11: one task workspace that cannot be listed must not hide what the others
// returned.
it("keeps the changes other workspaces returned when one workspace fails to list", async () => {
  jest.mocked(listTaskWorkspaces).mockResolvedValue([
    { taskId: "readable", sessionId: "s1" },
    { taskId: "unavailable", sessionId: "s1" },
  ] as never)
  jest.mocked(listTaskResources).mockImplementation(async (taskId) => {
    if (taskId === "unavailable") throw new Error("Workspace listing unavailable")
    return [change("result.ts", 4, 2)]
  })
  const { result } = renderHook(() => useSessionResourceChanges("s1"))
  await waitFor(() => expect(result.current.failed).toBe(true))
  expect(result.current.unreadWorkspaces).toBe(1)
  expect(result.current.settled).toBe(true)
  expect(result.current.tracked).toBe(true)
  expect(result.current.resources).toEqual([
    expect.objectContaining({ taskId: "readable", path: "result.ts" }),
  ])
  expect(result.current.totals).toMatchObject({ files: 1, changes: 1, insertions: 4 })
})

it("reports a total failure when every workspace fails to list, keeping the cache", async () => {
  useTaskWorkspaceStore.setState({
    // A run id no earlier test left an in-flight fetch under.
    activeBySession: {
      s1: { taskId: "t1", runId: "r-total", state: "running", workspaceRoot: "/repo" } as never,
    },
    resourcesByTask: { t1: [change("cached.ts", 1, 1)] },
  })
  jest.mocked(listTaskWorkspaces).mockResolvedValue([{ taskId: "t1", sessionId: "s1" }] as never)
  jest.mocked(listTaskResources).mockRejectedValue(new Error("offline"))
  const { result } = renderHook(() => useSessionResourceChanges("s1"))
  await waitFor(() => expect(result.current.failed).toBe(true))
  expect(result.current.unreadWorkspaces).toBe(0)
  expect(result.current.settled).toBe(false)
  expect(result.current.resources).toEqual([
    expect.objectContaining({ taskId: "t1", path: "cached.ts" }),
  ])
})

it("counts one file when two runs touched it", async () => {
  jest.mocked(listTaskWorkspaces).mockResolvedValue([{ taskId: "t1", sessionId: "s1" }] as never)
  jest.mocked(listTaskResources).mockResolvedValue([
    { ...change("same.ts", 4, 2), runId: "run1" },
    { ...change("same.ts", 3, 1), runId: "run2" },
  ])
  const { result } = renderHook(() => useSessionResourceChanges("s1"))
  await waitFor(() => expect(result.current.settled).toBe(true))
  expect(result.current.totals).toMatchObject({ files: 1, changes: 2, insertions: 7, deletions: 3 })
})

// Gap P1: a change row opens the review of the run that made it, in the
// repository that run changed. The row needs the root (and the Host, when the
// run is remote) as well as the task id.
it("tags each change with its workspace's root, and the active run's Host", async () => {
  useTaskWorkspaceStore.setState({
    activeBySession: {
      s1: {
        taskId: "t-active",
        runId: "r-tag",
        sessionId: "s1",
        workspaceRoot: "/repos/app",
        state: "running",
        origin: { kind: "remote", hostId: "host-1" },
      } as never,
    },
    resourcesByTask: {},
  })
  jest.mocked(listTaskWorkspaces).mockResolvedValue([
    { taskId: "t-lib", sessionId: "s1", workspaceRoot: "/repos/lib" },
    { taskId: "t-active", sessionId: "s1", workspaceRoot: "/repos/app" },
  ] as never)
  jest
    .mocked(listTaskResources)
    .mockImplementation(async (taskId) => [
      { ...change("src/index.ts", 1, 0), runId: `run-${taskId}`, origin: "agent" },
    ])
  const { result } = renderHook(() => useSessionResourceChanges("s1"))
  await waitFor(() => expect(result.current.settled).toBe(true))
  expect(result.current.resources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        taskId: "t-lib",
        workspaceRoot: "/repos/lib",
        runId: "run-t-lib",
        path: "src/index.ts",
      }),
      expect.objectContaining({
        taskId: "t-active",
        workspaceRoot: "/repos/app",
        workspaceOrigin: { kind: "remote", hostId: "host-1" },
        // Who made the change survives the tag saying where it was made.
        origin: "agent",
        runId: "run-t-active",
        path: "src/index.ts",
      }),
    ])
  )
  const lib = result.current.resources?.find((resource) => resource.taskId === "t-lib")
  expect(lib && "workspaceOrigin" in lib).toBe(false)
})

it("tags the active run's cached rows with its root while the listing loads", () => {
  useTaskWorkspaceStore.setState({
    activeBySession: {
      s1: {
        taskId: "t1",
        runId: "r-cache-tag",
        sessionId: "s1",
        workspaceRoot: "/repos/app",
        state: "running",
      } as never,
    },
    resourcesByTask: { t1: [change("cached.ts", 1, 1)] },
  })
  jest.mocked(listTaskWorkspaces).mockReturnValue(new Promise(() => {}))
  const { result } = renderHook(() => useSessionResourceChanges("s1"))
  expect(result.current.resources).toEqual([
    expect.objectContaining({ taskId: "t1", workspaceRoot: "/repos/app", path: "cached.ts" }),
  ])
})
