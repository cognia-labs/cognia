/**
 * @jest-environment jsdom
 */
import type { ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const updateSession = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("@/lib/db/sessions", () => ({ updateSession: (...a: unknown[]) => updateSession(...a) }))

const restamp = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("@/lib/db/project-scope", () => ({
  restampSessionOwnedRows: (...a: unknown[]) => restamp(...a),
  // The write's atomicity is pinned on a real database, in
  // `session-workspace-move-writes.persist.test.ts`.
  sessionOwnedRowTables: () => [],
}))

// null = no Host takes the session (unpaired, or the Host has no snapshot yet).
const enqueue = jest.fn(async (..._a: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...a: unknown[]) => enqueue(...a),
}))

const sessionRows = new Map<string, Record<string, unknown>>()
const folderRows = new Map<string, { id: string; projectId?: string }>()
let projectRows: Map<string, Project> | null = null
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    transaction: async (...args: unknown[]) => (args.at(-1) as () => Promise<unknown>)(),
    sessions: { get: async (id: string) => sessionRows.get(id) },
    sessionFolders: { get: async (id: string) => folderRows.get(id) },
    ...(projectRows ? { projects: { get: async (id: string) => projectRows?.get(id) } } : {}),
  }),
}))

import { getExecutionBroker } from "@/lib/execution/broker"
import { fenceWorkspaceForRemoval } from "@/lib/workspace/workspace-removal-fence"
import { useProjectStore } from "@/stores/project/project-store"
import {
  moveSessionWorkspaceLocally,
  moveSessionWorkspaceRouted,
} from "./session-workspace-move-writes"

const session: Partial<ChatSession> & { id: string } = { id: "s1", projectId: "project-a" }

/** Put the conversation's own row in the table, then move it by id as every caller does. */
function moveStored(row: Partial<ChatSession> & { id: string }, targetId: string) {
  sessionRows.set(row.id, row as unknown as Record<string, unknown>)
  return moveSessionWorkspaceRouted(row.id, targetId)
}

function seed(running = false) {
  jest.spyOn(getExecutionBroker(), "hasActiveSession").mockReturnValue(running)
  useProjectStore.setState({
    loaded: true,
    projects: [
      {
        id: "project-a",
        name: "Alpha",
        roots: [{ id: "ra", path: "/repos/a", isPrimary: true }],
        sessionIds: ["s1"],
      },
      {
        id: "project-b",
        name: "Beta",
        roots: [{ id: "rb", path: "/repos/b", isPrimary: true }],
        sessionIds: [],
      },
    ] as unknown as Project[],
  })
}

function rosters(): Record<string, string[]> {
  return Object.fromEntries(
    useProjectStore.getState().projects.map((project) => [project.id, project.sessionIds])
  )
}

beforeEach(() => {
  sessionRows.clear()
  folderRows.clear()
  projectRows = null
  updateSession.mockReset().mockResolvedValue(undefined)
  restamp.mockReset().mockResolvedValue(undefined)
  enqueue.mockReset().mockResolvedValue(null)
})

afterEach(() => jest.restoreAllMocks())

describe("moveSessionWorkspaceRouted", () => {
  it("writes the move here when no Host takes the session", async () => {
    seed()
    folderRows.set("f-a", { id: "f-a", projectId: "project-a" })

    const result = await moveStored({ ...session, folderId: "f-a" }, "project-b")

    expect(result).toEqual({ status: "moved" })
    expect(enqueue).toHaveBeenCalledTimes(1)
    const [id, patch] = updateSession.mock.calls[0] as [
      string,
      { projectId: string; executionContext?: { projectRoot?: string }; folderId?: string },
    ]
    expect(id).toBe("s1")
    expect(patch.projectId).toBe("project-b")
    expect(patch.executionContext?.projectRoot).toBe("/repos/b")
    // A folder of the old workspace cannot hold it in the new one.
    expect("folderId" in patch).toBe(true)
    expect(patch.folderId).toBeUndefined()
    expect(rosters()).toEqual({ "project-a": [], "project-b": ["s1"] })
    // The conversation's own rows follow it, so deleting the workspace it
    // left keeps its history (F10).
    expect(restamp.mock.calls[0]?.slice(0, 2)).toEqual(["s1", "project-b"])
  })

  it("re-files an SSH conversation without re-pointing it, from the row and not the caller's copy (W02)", async () => {
    seed()
    const workspaceBinding = { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" } as const
    await moveStored(
      {
        ...session,
        executionContext: {
          location: "local",
          projectId: "project-a",
          projectRoot: "",
          workspaceBinding,
          taskWorkspace: { taskId: "t", workspaceKey: "w" },
        },
      },
      "project-b"
    )
    expect(updateSession).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({
        projectId: "project-b",
        executionContext: expect.objectContaining({ workspaceBinding, projectRoot: "" }),
      })
    )
  })

  it("refuses to move a conversation whose row is gone", async () => {
    seed()
    await expect(moveSessionWorkspaceRouted("gone", "project-b")).rejects.toThrow("not found")
    expect(enqueue).not.toHaveBeenCalled()
  })

  it("does not move into a partially removed workspace after the lease is released", async () => {
    seed()
    const { metadataWithRemovalMarker } = await import("@/lib/workspace/workspace-removal")
    projectRows = new Map(useProjectStore.getState().projects.map((p) => [p.id, p]))
    const row = projectRows.get("project-b")!
    row.metadata = metadataWithRemovalMarker(row.metadata, {
      mode: "detach",
      done: ["contents"],
      schedules: [],
      startedAt: 1,
      residue: [],
    })
    expect(await moveStored(session, "project-b")).toEqual({
      status: "refused",
      reason: "unknown-workspace",
    })
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("refuses a destination whose removal is running (F27)", async () => {
    seed()
    const release = fenceWorkspaceForRemoval("project-b")
    try {
      const result = await moveStored(session, "project-b")
      expect(result).toEqual({ status: "refused", reason: "unknown-workspace" })
      expect(updateSession).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it("checks Dexie projects as cross-process truth for target lease, source lease, and deleted target (F27 / X11)", async () => {
    const { metadataWithRemovalMarker } = await import("@/lib/workspace/workspace-removal")
    seed()
    const [projA, projB] = useProjectStore.getState().projects
    const activeLease = metadataWithRemovalMarker(undefined, {
      mode: "detach",
      startedAt: Date.now() - 1_000,
      done: [],
      schedules: [],
      residue: [],
      lease: { ownerId: "other-process", expiresAt: Date.now() + 60_000 },
    })

    // 1) Deleted targetRow in Dexie does NOT fall back to stale storeTarget.
    projectRows = new Map([["project-a", projA]])
    await expect(moveStored(session, "project-b")).resolves.toEqual({
      status: "refused",
      reason: "unknown-workspace",
    })

    // 2) Active cross-process lease on target refuses the move.
    projectRows = new Map([
      ["project-a", projA],
      ["project-b", { ...projB, metadata: activeLease }],
    ])
    await expect(moveStored(session, "project-b")).resolves.toEqual({
      status: "refused",
      reason: "unknown-workspace",
    })

    // 3) Active cross-process lease on source workspace refuses moving out mid-removal.
    projectRows = new Map([
      ["project-a", { ...projA, metadata: activeLease }],
      ["project-b", projB],
    ])
    await expect(moveStored(session, "project-b")).resolves.toEqual({
      status: "refused",
      reason: "unknown-workspace",
    })
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("hands the move to the Host and writes nothing on a paired client", async () => {
    seed()
    enqueue.mockResolvedValueOnce({ id: "job-1" })

    const result = await moveStored(session, "project-b")

    expect(result).toEqual({ status: "sent-to-host" })
    // The client's plan is never sent: only the destination travels.
    expect(enqueue).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.workspace", projectId: "project-b" },
    })
    expect(updateSession).not.toHaveBeenCalled()
    expect(restamp).not.toHaveBeenCalled()
    expect(rosters()).toEqual({ "project-a": ["s1"], "project-b": [] })
  })

  it.each([
    ["same-workspace", session, "project-a", false],
    ["unknown-workspace", session, "project-missing", false],
    ["session-archived", { ...session, archivedAt: 5 }, "project-b", false],
    [
      "session-locked",
      { ...session, handoffLock: { ticketId: "t", state: "frozen", at: 1 } },
      "project-b",
      false,
    ],
    ["session-running", session, "project-b", true],
  ] as const)(
    "refuses %s before anything is written or sent",
    async (reason, input, target, running) => {
      seed(running)
      const result = await moveStored(input as typeof session, target)
      expect(result).toEqual({ status: "refused", reason })
      expect(enqueue).not.toHaveBeenCalled()
      expect(updateSession).not.toHaveBeenCalled()
    }
  )

  it("hydrates the workspace store before it plans", async () => {
    seed()
    const hydrated = useProjectStore.getState()
    const load = jest.fn(async () => {
      useProjectStore.setState({ loaded: true, load: hydrated.load })
    })
    useProjectStore.setState({ loaded: false, load })

    await moveStored(session, "project-b")

    expect(load).toHaveBeenCalledTimes(1)
    expect(rosters()["project-b"]).toEqual(["s1"])
  })

  it("throws a failed local write and leaves the rosters alone", async () => {
    seed()
    updateSession.mockRejectedValueOnce(new Error("db closed"))
    await expect(moveStored(session, "project-b")).rejects.toThrow("db closed")
    expect(rosters()).toEqual({ "project-a": ["s1"], "project-b": [] })
  })

  it("propagates a full outbox rather than silently writing locally", async () => {
    seed()
    enqueue.mockRejectedValueOnce(new Error("mobile_outbound_queue_full"))
    await expect(moveStored(session, "project-b")).rejects.toThrow("mobile_outbound_queue_full")
    expect(updateSession).not.toHaveBeenCalled()
  })
})

describe("moveSessionWorkspaceLocally", () => {
  it("reads the row from Dexie and moves it here without routing", async () => {
    seed()
    sessionRows.set("s1", { id: "s1", projectId: "project-a" })

    await expect(moveSessionWorkspaceLocally("s1", "project-b")).resolves.toEqual({
      status: "moved",
    })

    expect(enqueue).not.toHaveBeenCalled()
    expect(updateSession).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ projectId: "project-b" })
    )
    expect(rosters()).toEqual({ "project-a": [], "project-b": ["s1"] })
  })

  it("re-plans against the current row and drops a move that is no longer valid", async () => {
    seed(true)
    sessionRows.set("s1", { id: "s1", projectId: "project-a" })

    await expect(moveSessionWorkspaceLocally("s1", "project-b")).resolves.toEqual({
      status: "refused",
      reason: "session-running",
    })
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("throws when the row is gone", async () => {
    seed()
    await expect(moveSessionWorkspaceLocally("s-missing", "project-b")).rejects.toThrow(
      "session s-missing not found"
    )
    expect(updateSession).not.toHaveBeenCalled()
  })
})
