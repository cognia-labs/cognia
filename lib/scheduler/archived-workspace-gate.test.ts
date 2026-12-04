import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import {
  archivedWorkspaceOfTask,
  archivedWorkspaceSkipMessage,
  taskNamesWorkspace,
  taskWorkspaceIds,
  WORKSPACE_ARCHIVED_TERMINAL_REASON,
} from "./archived-workspace-gate"

function project(id: string, isArchived: boolean) {
  return {
    id,
    name: `Name ${id}`,
    roots: [],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    isArchived,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: new Date(0),
  }
}

describe("archived-workspace-gate", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(async () => {
    await fixture.restore()
    await getDb().projects.bulkPut([project("live", false), project("arch", true)] as never)
    await getDb().sessions.put({
      id: "s-arch",
      title: "t",
      projectId: "arch",
      createdAt: 1,
      updatedAt: 1,
    } as never)
  })
  afterAll(fixture.dispose)

  it("reads the task's binding, its pinned execution context and its conversation", async () => {
    await expect(
      taskWorkspaceIds({
        projectId: "live",
        payload: { executionContext: { projectId: "ctx" }, sessionId: "s-arch" },
      })
    ).resolves.toEqual(["live", "ctx", "arch"])
    await expect(taskWorkspaceIds({ payload: {} })).resolves.toEqual([])
  })

  it("knows without a read whether a task names a workspace", () => {
    expect(taskNamesWorkspace({ payload: {} })).toBe(false)
    expect(taskNamesWorkspace({ projectId: "p", payload: {} })).toBe(true)
    expect(taskNamesWorkspace({ payload: { sessionId: "s" } })).toBe(true)
    expect(taskNamesWorkspace({ payload: { executionContext: { projectId: "p" } } })).toBe(true)
  })

  it("refuses a task bound to an archived workspace", async () => {
    await expect(
      archivedWorkspaceOfTask({ id: "t", projectId: "arch", payload: {} })
    ).resolves.toEqual({ id: "arch", name: "Name arch" })
  })

  it("refuses a task posting into a conversation of an archived workspace", async () => {
    await expect(
      archivedWorkspaceOfTask({ id: "t", projectId: "live", payload: { sessionId: "s-arch" } })
    ).resolves.toEqual({ id: "arch", name: "Name arch" })
  })

  it("lets a task of a live workspace run, and a restored one run again", async () => {
    await expect(
      archivedWorkspaceOfTask({ id: "t", projectId: "live", payload: {} })
    ).resolves.toBeNull()
    await getDb().projects.update("arch", { isArchived: false })
    await expect(
      archivedWorkspaceOfTask({ id: "t", projectId: "arch", payload: {} })
    ).resolves.toBeNull()
  })

  it("names the reason and the way out", () => {
    expect(WORKSPACE_ARCHIVED_TERMINAL_REASON).toBe("workspace-archived")
    expect(archivedWorkspaceSkipMessage({ id: "arch", name: "Docs" })).toBe(
      'Skipped: The workspace "Docs" is archived. Restore the workspace to run this.'
    )
  })
})
