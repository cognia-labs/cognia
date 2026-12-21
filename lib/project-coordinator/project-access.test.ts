import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { patchCoordinatorConfig } from "./config"
import {
  __resetProjectCoordinatorHostAdapterForTesting,
  createNoopProjectCoordinatorHostAdapter,
  registerProjectCoordinatorHostAdapter,
} from "./host-adapter"
import {
  getProject,
  isProjectPaused,
  isProjectRoleSessionPaused,
  updateCoordinator,
} from "./project-access"

function project(overrides: Partial<Project> = {}): Project {
  const now = new Date()
  return {
    id: "p1",
    name: "Workspace",
    roots: [],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    ...overrides,
  }
}

describe("project-access", () => {
  beforeEach(() => {
    const projects = new Map<string, Project>([["p1", project()]])
    registerProjectCoordinatorHostAdapter({
      ...createNoopProjectCoordinatorHostAdapter(),
      getProject: (id) => projects.get(id),
      listProjects: () => [...projects.values()],
      updateCoordinator: (id, patch) => {
        const existing = projects.get(id)
        if (!existing) throw new Error(`Workspace ${id} was not found`)
        const updated: Project = {
          ...existing,
          coordinator: patchCoordinatorConfig(existing.coordinator, patch),
        }
        projects.set(id, updated)
        return updated
      },
    })
  })

  afterEach(() => {
    __resetProjectCoordinatorHostAdapterForTesting()
  })

  it("reads a workspace from the store", () => {
    expect(getProject("p1")?.name).toBe("Workspace")
    expect(getProject("nope")).toBeUndefined()
  })

  it("merges a coordinator patch through the store", () => {
    updateCoordinator("p1", { enabled: true, preferences: { dailyThreadCap: 3 } })
    const next = updateCoordinator("p1", { preferences: { autoFixPr: true } })
    expect(next.coordinator).toEqual({
      enabled: true,
      preferences: { dailyThreadCap: 3, autoFixPr: true },
    })
    expect(getProject("p1")?.coordinator?.enabled).toBe(true)
  })

  it("throws for an unknown workspace", () => {
    expect(() => updateCoordinator("nope", { enabled: true })).toThrow(/nope/)
  })

  it("reads whether a project is paused", () => {
    expect(isProjectPaused("p1")).toBe(false)
    expect(isProjectPaused(undefined)).toBe(false)
    expect(isProjectPaused("nope")).toBe(false)
    updateCoordinator("p1", { enabled: true, paused: { at: 1 } })
    expect(isProjectPaused("p1")).toBe(true)
  })

  it("pauses only the coordinator and threads, not ordinary conversations", () => {
    updateCoordinator("p1", { enabled: true, paused: { at: 1 } })
    expect(isProjectRoleSessionPaused({ projectId: "p1", projectRole: "thread" })).toBe(true)
    expect(isProjectRoleSessionPaused({ projectId: "p1", projectRole: "coordinator" })).toBe(true)
    expect(isProjectRoleSessionPaused({ projectId: "p1" })).toBe(false)
    expect(isProjectRoleSessionPaused(null)).toBe(false)
  })
})
