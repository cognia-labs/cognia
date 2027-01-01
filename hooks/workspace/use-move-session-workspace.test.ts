/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectSwitch: jest.fn(),
    dispatchSessionLinked: jest.fn(),
    dispatchSessionUnlinked: jest.fn(),
  }),
}))
const toastError = jest.fn()
const toastSuccess = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...a: unknown[]) => toastError(...a),
    success: (...a: unknown[]) => toastSuccess(...a),
  },
}))

// null = no Host takes the session, so the move is written on this device.
const enqueue = jest.fn(async (..._a: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...a: unknown[]) => enqueue(...a),
}))

// Whether the paired Host offers the move; true everywhere but an org
// member's partition.
const mockMoveOffered = jest.fn(() => true)
jest.mock("@/hooks/data/use-host-state-action-offered", () => ({
  useHostStateActionOffered: () => mockMoveOffered(),
}))

import { putProject } from "@/lib/db/projects"
import { getDb } from "@/lib/db/schema"
import { getExecutionBroker } from "@/lib/execution/broker"
import { useProjectStore } from "@/stores/project/project-store"
import {
  useBulkMoveSessionWorkspace,
  useMoveSessionWorkspace,
  useSessionWorkspaceMoveMenu,
  type BulkMovableSession,
  type MovableSession,
} from "./use-move-session-workspace"

const session: MovableSession = { id: "s1", projectId: "project-a" }
const collaboration = {
  orgId: "org",
  workspaceId: "project-a",
  sessionId: "room",
  policyRevision: 1,
  syncCursor: 0,
}

/** The writer reads the conversation's own row, so a row a surface holds is stored first. */
async function stored<T extends { id: string }>(row: T): Promise<T> {
  await getDb().sessions.put({
    title: "S",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
    ...row,
  } as unknown as ChatSession)
  return row
}

const row = async (id = "s1") => (await getDb().sessions.get(id))!
const roster = (id: string) =>
  useProjectStore.getState().projects.find((project) => project.id === id)?.sessionIds

async function seed(running = false) {
  jest.spyOn(getExecutionBroker(), "hasActiveSession").mockReturnValue(running)
  const project = (id: string, name: string, sessionIds: string[]) =>
    ({
      id,
      name,
      roots: [{ id: `root-${id}`, path: `/repos/${id}`, isPrimary: true }],
      knowledgeBase: [],
      sessionIds,
      createdAt: new Date(1),
      updatedAt: new Date(1),
      lastAccessedAt: new Date(1),
    }) as unknown as Project
  await putProject(project("project-a", "Alpha", ["s1"]))
  await putProject(project("project-b", "Beta", []))
  useProjectStore.setState({ projects: [], activeProjectId: "project-a", loaded: false })
  await useProjectStore.getState().load()
}

/** Every conversation write fails until the returned function is called. */
function failSessionWrites(message: string): () => void {
  const fail = () => {
    throw new Error(message)
  }
  getDb().sessions.hook("updating", fail)
  return () => getDb().sessions.hook("updating").unsubscribe(fail)
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  enqueue.mockReset().mockResolvedValue(null)
  toastError.mockClear()
  toastSuccess.mockClear()
})
afterEach(() => jest.restoreAllMocks())

describe("useMoveSessionWorkspace", () => {
  it("writes the column, a context rebuilt for the destination, and both rosters", async () => {
    await seed()
    const { result } = renderHook(() => useMoveSessionWorkspace())
    await stored(session)

    let moved = false
    await act(async () => {
      moved = await result.current.move(session, "project-b")
    })

    expect(moved).toBe(true)
    expect(await row()).toMatchObject({
      projectId: "project-b",
      executionContext: { projectRoot: "/repos/project-b" },
    })
    expect(roster("project-a")).toEqual([])
    expect(roster("project-b")).toEqual(["s1"])
    expect(toastSuccess).toHaveBeenCalledWith("Conversation moved")
  })

  it("hands the move to the Host on a paired client and writes nothing here", async () => {
    await seed()
    enqueue.mockResolvedValueOnce({ id: "job-1" })
    const { result } = renderHook(() => useMoveSessionWorkspace())
    await stored(session)

    let moved = false
    await act(async () => {
      moved = await result.current.move(session, "project-b")
    })

    expect(moved).toBe(true)
    expect(enqueue).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.workspace", projectId: "project-b" },
    })
    expect((await row()).projectId).toBe("project-a")
    expect(roster("project-a")).toEqual(["s1"])
    expect(toastSuccess).toHaveBeenCalledWith("Sent to your Host, which will move the conversation")
    expect(result.current.busy).toBe(false)
  })

  it("hydrates the workspace store before it writes the rosters", async () => {
    await seed()
    await stored(session)
    useProjectStore.setState({ projects: [], loaded: false })
    const { result } = renderHook(() => useMoveSessionWorkspace())

    await act(async () => {
      await result.current.move(session, "project-b")
    })

    expect(roster("project-a")).toEqual([])
    expect(roster("project-b")).toEqual(["s1"])
  })

  it.each([
    ["a folder of the old workspace", "f-a", undefined],
    ["an unscoped folder", "f-any", "f-any"],
    ["a folder of the new workspace", "f-b", "f-b"],
    ["a folder that is gone", "f-missing", "f-missing"],
  ])("moves a conversation filed in %s", async (_case, folderId, kept) => {
    await seed()
    for (const folder of [
      { id: "f-a", projectId: "project-a" },
      { id: "f-any" },
      { id: "f-b", projectId: "project-b" },
    ])
      await getDb().sessionFolders.put({ name: folder.id, order: 0, ...folder } as never)
    await stored({ ...session, folderId })
    const { result } = renderHook(() => useMoveSessionWorkspace())

    await act(async () => {
      await result.current.move(session, "project-b")
    })

    expect(await row()).toMatchObject({ projectId: "project-b" })
    expect((await row()).folderId).toBe(kept)
  })

  it.each([
    ["an archived conversation", { archivedAt: 123 }, false, "Archived conversations stay"],
    ["a running conversation", {}, true, "Stop the running turn"],
    ["a shared conversation", { collaboration }, false, "collaboration server decides"],
  ])("refuses %s, says why and writes nothing", async (_case, patch, running, message) => {
    await seed(running)
    const { result } = renderHook(() => useMoveSessionWorkspace())
    await stored({ ...session, ...patch })

    let moved = true
    await act(async () => {
      moved = await result.current.move(session, "project-b")
    })

    expect(moved).toBe(false)
    expect((await row()).projectId).toBe("project-a")
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0][0]).toContain(message)
  })

  it("reports a failed write and leaves the rosters alone", async () => {
    await seed()
    await stored(session)
    const restoreWrites = failSessionWrites("db closed")
    const { result } = renderHook(() => useMoveSessionWorkspace())

    let moved = true
    try {
      await act(async () => {
        moved = await result.current.move(session, "project-b")
      })
    } finally {
      restoreWrites()
    }

    expect(moved).toBe(false)
    expect(String(toastError.mock.calls[0][0])).toContain("db closed")
    expect(roster("project-b")).toEqual([])
    expect(result.current.busy).toBe(false)
  })
})

describe("useSessionWorkspaceMoveMenu", () => {
  it("offers the unarchived workspaces and moves through the shared writer", async () => {
    await seed()
    await stored(session)
    act(() =>
      useProjectStore.setState((state) => ({
        projects: [
          ...state.projects,
          { id: "project-c", name: "Gone", roots: [], sessionIds: [], isArchived: true },
        ] as unknown as Project[],
      }))
    )
    const { result } = renderHook(() => useSessionWorkspaceMoveMenu(session))
    expect(result.current.workspaceTargets.map((workspace) => workspace.id)).toEqual([
      "project-a",
      "project-b",
    ])
    expect(result.current.canMoveWorkspace).toBe(true)
    expect(result.current.workspaceMoveBlockedReason).toBeUndefined()
    act(() => result.current.onMoveWorkspace("project-b"))
    await waitFor(async () => expect((await row()).projectId).toBe("project-b"))
    await waitFor(() => expect(result.current.movingWorkspace).toBe(false))
  })

  it("has nowhere to move a conversation when its workspace is the only one", async () => {
    await seed()
    act(() => useProjectStore.setState((state) => ({ projects: state.projects.slice(0, 1) })))
    const { result } = renderHook(() => useSessionWorkspaceMoveMenu(session))
    expect(result.current.canMoveWorkspace).toBe(false)
  })

  it("offers no move where the paired Host refuses it to this caller", async () => {
    await seed()
    mockMoveOffered.mockReturnValueOnce(false)
    const { result } = renderHook(() => useSessionWorkspaceMoveMenu({ ...session, collaboration }))
    expect(result.current.canMoveWorkspace).toBe(false)
    expect(result.current.workspaceMoveBlockedReason).toBeUndefined()
  })

  it("cannot move an archived conversation, which stays frozen in place", async () => {
    await seed()
    const { result } = renderHook(() => useSessionWorkspaceMoveMenu({ ...session, archivedAt: 1 }))
    expect(result.current.workspaceTargets).toHaveLength(2)
    expect(result.current.canMoveWorkspace).toBe(false)
  })

  it("says why a shared conversation stays where the server put it (W08)", async () => {
    await seed()
    const { result } = renderHook(() => useSessionWorkspaceMoveMenu({ ...session, collaboration }))
    expect(result.current.canMoveWorkspace).toBe(false)
    expect(result.current.workspaceMoveBlockedReason).toContain("collaboration server decides")
  })
})

describe("useBulkMoveSessionWorkspace (sidebar audit item 10)", () => {
  const rows = [
    { id: "s1", projectId: "project-a", title: "Plan" },
    { id: "s2", projectId: "project-a", title: "Locked", handoffLock: { ticketId: "t" } },
    { id: "s4", projectId: "project-a", title: "Room", collaboration },
    { id: "s3", projectId: "project-b", title: "Already there" },
  ] as unknown as BulkMovableSession[]

  it("moves each row through the routed writer and says what happened to the rest", async () => {
    await seed()
    const toastWarning = jest.fn()
    jest.requireMock<{ toast: Record<string, unknown> }>("sonner").toast.warning = toastWarning
    const { result } = renderHook(() => useBulkMoveSessionWorkspace())
    expect(result.current.workspaceTargets.map((target) => target.id).sort()).toEqual([
      "project-a",
      "project-b",
    ])
    for (const item of rows) await stored(item)

    let ok = true
    await act(async () => {
      ok = await result.current.moveMany(rows, "project-b")
    })

    // The row already there is skipped; the locked and the shared one are refused, named.
    expect((await row("s1")).projectId).toBe("project-b")
    expect((await row("s2")).projectId).toBe("project-a")
    expect((await row("s4")).projectId).toBe("project-a")
    expect(ok).toBe(false)
    expect(toastWarning).toHaveBeenCalledTimes(1)
    const [summary, options] = toastWarning.mock.calls[0] as [string, { description: string }]
    // One summary, then one line per row that did not move, naming it and why.
    expect(summary).toContain("not moved")
    expect(options.description).toBe(
      [
        "Locked: This conversation was handed off to another host and is read-only here.",
        "Room: Your organization's collaboration server decides which workspace a shared conversation is in, so it can't be moved here.",
      ].join("\n")
    )
  })

  it("hands every row to the Host when one takes them, and counts them", async () => {
    await seed()
    enqueue.mockResolvedValue({ id: "intent" })
    const { result } = renderHook(() => useBulkMoveSessionWorkspace())
    await stored(rows[0]!)
    let ok = false
    await act(async () => {
      ok = await result.current.moveMany([rows[0]!], "project-b")
    })
    expect(ok).toBe(true)
    expect((await row()).projectId).toBe("project-a")
    expect(enqueue).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.workspace", projectId: "project-b" },
    })
    expect(toastSuccess).toHaveBeenCalledTimes(1)
  })

  it("fails loudly, row by row, when nothing moved", async () => {
    await seed()
    await stored(rows[0]!)
    const restoreWrites = failSessionWrites("disk")
    const { result } = renderHook(() => useBulkMoveSessionWorkspace())
    try {
      await act(async () => {
        await result.current.moveMany([rows[0]!], "project-b")
      })
    } finally {
      restoreWrites()
    }
    expect(toastError).toHaveBeenCalledTimes(1)
    const [, options] = toastError.mock.calls[0] as [string, { description: string }]
    expect(options.description).toBe("Plan: could not move it (disk)")
  })

  it("does nothing for a selection already in the workspace", async () => {
    await seed()
    const { result } = renderHook(() => useBulkMoveSessionWorkspace())
    const there = await stored(rows[3]!)
    let ok = false
    await act(async () => {
      ok = await result.current.moveMany([there], "project-b")
    })
    expect(ok).toBe(true)
    expect(toastSuccess).not.toHaveBeenCalled()
  })
})
