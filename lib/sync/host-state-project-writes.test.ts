/**
 * @jest-environment jsdom
 */
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const store = {
  projects: [] as Project[],
  activeProjectId: null as string | null,
  load: jest.fn(async () => undefined),
  updateProjectDurably: jest.fn(async (_id: string, _updates: Partial<Project>) => ({}) as Project),
  deleteProject: jest.fn(async (_id: string, _mode: string) => undefined),
  setActiveProject: jest.fn((id: string | null) => {
    store.activeProjectId = id
  }),
}
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => store },
  pickFallbackActiveProject: (projects: Project[], excludeId?: string | null) =>
    projects.find((project) => project.id !== excludeId && !project.isArchived) ?? null,
}))

import { WorkspaceAppsUnconfirmedError } from "@/lib/db/project-scope"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { IssueRunActiveError } from "@/lib/db/issue-runs"
import { WorkspaceRemovalInProgressError } from "@/lib/workspace/workspace-removal-fence"
import {
  WorkspaceBusyError,
  WorkspaceRemovalIncompleteError,
} from "@/lib/workspace/workspace-removal"

import {
  applyHostProjectIntent,
  HostProjectNotFoundError,
  hostProjectIntentRejection,
  isHostProjectIntent,
  projectUpdatesFromChanges,
  validateHostProjectIntent,
} from "./host-state-project-writes"

function project(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: id,
    roots: [],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: new Date(0),
    ...overrides,
  }
}

describe("host-state-project-writes", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(async () => {
    await fixture.restore()
    store.projects = []
    store.activeProjectId = null
    for (const mock of [store.load, store.updateProjectDurably, store.deleteProject]) {
      mock.mockClear()
    }
    store.setActiveProject.mockClear()
  })
  afterAll(fixture.dispose)

  it("knows the three workspace intents", () => {
    expect(isHostProjectIntent({ kind: "project.remove", projectId: "p", mode: "detach" })).toBe(
      true
    )
    expect(isHostProjectIntent({ kind: "folder.delete", folderId: "f" })).toBe(false)
  })

  it("normalizes a change set as the manager does, keeping a known folder's id", () => {
    const updates = projectUpdatesFromChanges(
      {
        name: "  Docs  ",
        description: null,
        customInstructions: "  Be brief.  ",
        tags: [" a ", "a", "", "b"],
        defaultCharacterId: null,
        roots: [
          { path: " /srv/extra ", label: " extra " },
          { path: "/srv/docs", isPrimary: true },
          { path: "/srv/docs" },
        ],
      },
      { roots: [{ id: "root-keep", path: "/srv/docs", isPrimary: true }] }
    )
    expect(updates).toMatchObject({
      name: "Docs",
      description: undefined,
      customInstructions: "Be brief.",
      tags: ["a", "b"],
      defaultCharacterId: undefined,
    })
    expect(updates.roots).toEqual([
      { id: expect.stringMatching(/^root-/), path: "/srv/extra", label: "extra", isPrimary: false },
      { id: "root-keep", path: "/srv/docs", isPrimary: true },
    ])
    // Absent means unchanged: nothing else is written.
    expect(Object.keys(projectUpdatesFromChanges({ tags: null }, { roots: [] }))).toEqual(["tags"])
  })

  it("refuses an unknown workspace, and archiving or removing Default", async () => {
    await getDb().projects.bulkPut([project("p1"), project("project-default")] as never)
    await expect(
      validateHostProjectIntent({ kind: "project.archive", projectId: "gone", archived: true })
    ).resolves.toMatchObject({ code: "host_state_project_not_found" })
    await expect(
      validateHostProjectIntent({
        kind: "project.remove",
        projectId: "project-default",
        mode: "detach",
      })
    ).resolves.toMatchObject({ code: "host_state_project_default" })
    await expect(
      validateHostProjectIntent({
        kind: "project.update",
        projectId: "project-default",
        changes: { name: "Home" },
      })
    ).resolves.toBeUndefined()
    await expect(
      validateHostProjectIntent({ kind: "project.archive", projectId: "p1", archived: true })
    ).resolves.toBeUndefined()
  })

  it("writes through the Host's own store, after hydrating it", async () => {
    store.projects = [project("p1", { roots: [{ id: "r1", path: "/a", isPrimary: true }] })]
    await applyHostProjectIntent({
      kind: "project.update",
      projectId: "p1",
      changes: { name: "Renamed" },
    })
    expect(store.load).toHaveBeenCalled()
    expect(store.updateProjectDurably).toHaveBeenCalledWith("p1", { name: "Renamed" })

    await applyHostProjectIntent({ kind: "project.remove", projectId: "p1", mode: "delete-data" })
    expect(store.deleteProject).toHaveBeenCalledWith("p1", "delete-data")
  })

  it("moves this Host's active pointer off a workspace it archives", async () => {
    store.projects = [project("p1"), project("p2")]
    store.activeProjectId = "p1"
    store.updateProjectDurably.mockImplementationOnce(async (id, updates) => {
      store.projects = store.projects.map((row) => (row.id === id ? { ...row, ...updates } : row))
      return store.projects[0]!
    })
    await applyHostProjectIntent({ kind: "project.archive", projectId: "p1", archived: true })
    expect(store.updateProjectDurably).toHaveBeenCalledWith("p1", { isArchived: true })
    expect(store.setActiveProject).toHaveBeenCalledWith("p2")

    store.setActiveProject.mockClear()
    await applyHostProjectIntent({ kind: "project.archive", projectId: "p2", archived: false })
    expect(store.setActiveProject).not.toHaveBeenCalled()
  })

  it("refuses a workspace that went away before the write", async () => {
    await expect(
      applyHostProjectIntent({ kind: "project.archive", projectId: "gone", archived: true })
    ).rejects.toBeInstanceOf(HostProjectNotFoundError)
  })

  it("names each refusal the store can make", () => {
    expect(
      hostProjectIntentRejection(new WorkspaceBusyError("p", "session-running"))
    ).toMatchObject({ code: "workspace_busy_session_running" })
    expect(hostProjectIntentRejection(new WorkspaceBusyError("p", "session-locked"))).toMatchObject(
      {
        code: "workspace_busy_session_locked",
      }
    )
    expect(hostProjectIntentRejection(new IssueRunActiveError("i", "r"))).toMatchObject({
      code: "workspace_issue_run_active",
    })
    expect(
      hostProjectIntentRejection(new WorkspaceAppsUnconfirmedError("p", ["app-1"]))
    ).toMatchObject({ code: "workspace_apps_unconfirmed" })
    expect(hostProjectIntentRejection(new WorkspaceRemovalInProgressError("p"))).toMatchObject({
      code: "workspace_removal_in_progress",
    })
    expect(
      hostProjectIntentRejection(
        new WorkspaceRemovalIncompleteError("p", {
          mode: "detach",
          stages: ["contents"],
          startedAt: 1,
        } as never)
      )
    ).toMatchObject({ code: "workspace_removal_incomplete" })
    expect(hostProjectIntentRejection(new HostProjectNotFoundError("p"))).toMatchObject({
      code: "host_state_project_not_found",
    })
    expect(hostProjectIntentRejection(new Error("disk full"))).toBeNull()
  })
})
