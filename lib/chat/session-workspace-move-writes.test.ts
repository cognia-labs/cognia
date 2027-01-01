/**
 * @jest-environment jsdom
 *
 * Which moves are refused, which carrier takes one, and what it writes, on a
 * real database. What commits together is pinned in
 * `session-workspace-move-writes.persist.test.ts`.
 */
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
// null = no Host takes the session (unpaired, or the Host has no snapshot yet).
const enqueue = jest.fn(async (..._a: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: (...a: unknown[]) => enqueue(...a),
}))

import { putProject } from "@/lib/db/projects"
import { getDb } from "@/lib/db/schema"
import { getExecutionBroker } from "@/lib/execution/broker"
import { metadataWithRemovalMarker } from "@/lib/workspace/workspace-removal"
import { fenceWorkspaceForRemoval } from "@/lib/workspace/workspace-removal-fence"
import { useProjectStore } from "@/stores/project/project-store"
import {
  moveSessionWorkspaceLocally,
  moveSessionWorkspaceRouted,
} from "./session-workspace-move-writes"

const project = (id: string, sessionIds: string[], patch: Partial<Project> = {}) =>
  ({
    id,
    name: id,
    roots: [{ id: `root-${id}`, path: `/repos/${id}`, isPrimary: true }],
    knowledgeBase: [],
    sessionIds,
    createdAt: new Date(1),
    updatedAt: new Date(1),
    lastAccessedAt: new Date(1),
    ...patch,
  }) as unknown as Project

const collaboration = {
  orgId: "org",
  workspaceId: "project-a",
  sessionId: "room",
  policyRevision: 1,
  syncCursor: 0,
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  enqueue.mockReset().mockResolvedValue(null)
  jest.spyOn(getExecutionBroker(), "hasActiveSession").mockReturnValue(false)
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  await putProject(project("project-a", ["s1"]))
  await putProject(project("project-b", []))
  await putSession()
  await getDb().messages.put({
    id: "m1",
    sessionId: "s1",
    projectId: "project-a",
    role: "user",
    parts: [],
    createdAt: 1,
  })
})
afterEach(() => jest.restoreAllMocks())

async function putSession(patch: Partial<ChatSession> = {}) {
  await getDb().sessions.put({
    id: "s1",
    title: "S",
    kind: "direct",
    projectId: "project-a",
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  })
}

const row = async () => (await getDb().sessions.get("s1"))!
const rosters = () =>
  Object.fromEntries(useProjectStore.getState().projects.map((p) => [p.id, p.sessionIds]))

/** Neither the conversation, its messages nor a Host heard of the move. */
async function expectNothingMoved() {
  expect((await row()).projectId).toBe("project-a")
  expect((await getDb().messages.get("m1"))?.projectId).toBe("project-a")
  expect((await getDb().projects.get("project-a"))?.sessionIds).toEqual(["s1"])
  expect((await getDb().projects.get("project-b"))?.sessionIds).toEqual([])
}

describe("moveSessionWorkspaceRouted", () => {
  it("writes the move here when no Host takes the session", async () => {
    await getDb().sessionFolders.put({
      id: "f-a",
      projectId: "project-a",
      name: "F",
      order: 0,
    } as never)
    await putSession({ folderId: "f-a" })

    await expect(moveSessionWorkspaceRouted("s1", "project-b")).resolves.toEqual({
      status: "moved",
    })

    expect(enqueue).toHaveBeenCalledTimes(1)
    const moved = await row()
    expect(moved.projectId).toBe("project-b")
    expect(moved.executionContext).toMatchObject({
      projectId: "project-b",
      projectRoot: "/repos/project-b",
    })
    // A folder of the old workspace cannot hold it in the new one.
    expect(moved.folderId).toBeUndefined()
    expect(rosters()).toMatchObject({ "project-a": [], "project-b": ["s1"] })
    // The conversation's own rows follow it, so deleting the workspace it
    // left keeps its history (F10).
    expect((await getDb().messages.get("m1"))?.projectId).toBe("project-b")
  })

  it("re-files an SSH conversation without re-pointing it, from the row and not the caller's copy (W02)", async () => {
    const workspaceBinding = { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" } as const
    await putSession({
      executionContext: {
        location: "local",
        projectId: "project-a",
        projectRoot: "",
        workspaceBinding,
        taskWorkspace: { taskId: "t", workspaceKey: "w" },
      },
    })
    await moveSessionWorkspaceRouted("s1", "project-b")
    expect((await row()).executionContext).toMatchObject({
      workspaceBinding,
      projectRoot: "",
      projectId: "project-b",
    })
  })

  it("refuses to move a conversation whose row is gone", async () => {
    await expect(moveSessionWorkspaceRouted("gone", "project-b")).rejects.toThrow("not found")
    expect(enqueue).not.toHaveBeenCalled()
  })

  it("does not move into a partially removed workspace after the lease is released", async () => {
    await putProject(
      project("project-b", [], {
        metadata: metadataWithRemovalMarker(undefined, {
          mode: "detach",
          done: ["contents"],
          schedules: [],
          startedAt: 1,
          residue: [],
        }),
      })
    )
    await expect(moveSessionWorkspaceRouted("s1", "project-b")).resolves.toEqual({
      status: "refused",
      reason: "unknown-workspace",
    })
    await expectNothingMoved()
  })

  it("refuses a destination whose removal is running (F27)", async () => {
    const release = fenceWorkspaceForRemoval("project-b")
    try {
      await expect(moveSessionWorkspaceRouted("s1", "project-b")).resolves.toEqual({
        status: "refused",
        reason: "unknown-workspace",
      })
    } finally {
      release()
    }
    await expectNothingMoved()
  })

  it.each(["project-a", "project-b"])(
    "refuses while another process is removing %s (F27 / X11)",
    async (removing) => {
      await putProject(
        project(removing, removing === "project-a" ? ["s1"] : [], {
          metadata: metadataWithRemovalMarker(undefined, {
            mode: "detach",
            startedAt: Date.now() - 1_000,
            done: [],
            schedules: [],
            residue: [],
            lease: { ownerId: "other-process", expiresAt: Date.now() + 60_000 },
          }),
        })
      )
      await expect(moveSessionWorkspaceRouted("s1", "project-b")).resolves.toEqual({
        status: "refused",
        reason: "unknown-workspace",
      })
      await expectNothingMoved()
    }
  )

  it("does not fall back to a workspace another process already deleted (F27 / X11)", async () => {
    await useProjectStore.getState().load()
    await getDb().projects.delete("project-b")
    expect(useProjectStore.getState().projects.map((p) => p.id)).toContain("project-b")
    await expect(moveSessionWorkspaceRouted("s1", "project-b")).resolves.toEqual({
      status: "refused",
      reason: "unknown-workspace",
    })
  })

  it("hands the move to the Host and writes nothing on a paired client", async () => {
    enqueue.mockResolvedValueOnce({ id: "job-1" })

    await expect(moveSessionWorkspaceRouted("s1", "project-b")).resolves.toEqual({
      status: "sent-to-host",
    })
    // The client's plan is never sent: only the destination travels.
    expect(enqueue).toHaveBeenCalledWith({
      sessionId: "s1",
      action: { kind: "session.workspace", projectId: "project-b" },
    })
    await expectNothingMoved()
  })

  it.each([
    ["same-workspace", {}, "project-a", false],
    ["unknown-workspace", {}, "project-missing", false],
    ["session-archived", { archivedAt: 5 }, "project-b", false],
    [
      "session-locked",
      { handoffLock: { ticketId: "t", state: "frozen", at: 1 } },
      "project-b",
      false,
    ],
    ["session-running", {}, "project-b", true],
    // The collaboration server decides where a shared room is (W08).
    ["session-shared", { collaboration }, "project-b", false],
  ] as const)(
    "refuses %s before anything is written or sent",
    async (reason, patch, target, running) => {
      await putSession(patch as Partial<ChatSession>)
      jest.mocked(getExecutionBroker().hasActiveSession).mockReturnValue(running)
      await expect(moveSessionWorkspaceRouted("s1", target)).resolves.toEqual({
        status: "refused",
        reason,
      })
      expect(enqueue).not.toHaveBeenCalled()
      await expectNothingMoved()
    }
  )

  it("hydrates the workspace store before it plans", async () => {
    expect(useProjectStore.getState().loaded).toBe(false)
    await moveSessionWorkspaceRouted("s1", "project-b")
    expect(useProjectStore.getState().loaded).toBe(true)
    expect(rosters()["project-b"]).toEqual(["s1"])
  })

  it("throws a failed local write and leaves the rosters alone", async () => {
    const fail = () => {
      throw new Error("db closed")
    }
    getDb().sessions.hook("updating", fail)
    try {
      await expect(moveSessionWorkspaceRouted("s1", "project-b")).rejects.toThrow("db closed")
    } finally {
      getDb().sessions.hook("updating").unsubscribe(fail)
    }
    expect(rosters()).toMatchObject({ "project-a": ["s1"], "project-b": [] })
    await expectNothingMoved()
  })

  it("propagates a full outbox rather than silently writing locally", async () => {
    enqueue.mockRejectedValueOnce(new Error("mobile_outbound_queue_full"))
    await expect(moveSessionWorkspaceRouted("s1", "project-b")).rejects.toThrow(
      "mobile_outbound_queue_full"
    )
    await expectNothingMoved()
  })
})

describe("moveSessionWorkspaceLocally", () => {
  it("reads the row from Dexie and moves it here without routing", async () => {
    await expect(moveSessionWorkspaceLocally("s1", "project-b")).resolves.toEqual({
      status: "moved",
    })
    expect(enqueue).not.toHaveBeenCalled()
    expect((await row()).projectId).toBe("project-b")
    expect(rosters()).toMatchObject({ "project-a": [], "project-b": ["s1"] })
  })

  it("re-plans against the current row and drops a move that is no longer valid", async () => {
    jest.mocked(getExecutionBroker().hasActiveSession).mockReturnValue(true)
    await expect(moveSessionWorkspaceLocally("s1", "project-b")).resolves.toEqual({
      status: "refused",
      reason: "session-running",
    })
    await expectNothingMoved()
  })

  it("throws when the row is gone", async () => {
    await expect(moveSessionWorkspaceLocally("s-missing", "project-b")).rejects.toThrow(
      "session s-missing not found"
    )
  })
})
