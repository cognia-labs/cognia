/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

import { useWorkspaceRoot } from "./use-workspace-root"

jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ projects: mockProjects, activeProjectId: mockActiveProjectId }),
}))

let mockProjects: Array<{ id: string; roots: Array<{ path: string; isPrimary?: boolean }> }> = []
let mockActiveProjectId: string | null = null

beforeEach(() => {
  mockProjects = []
  mockActiveProjectId = null
})

describe("useWorkspaceRoot", () => {
  it("is null with no open workspace", () => {
    mockProjects = [{ id: "p1", roots: [{ path: "/repo" }] }]
    expect(renderHook(() => useWorkspaceRoot()).result.current).toBeNull()
  })

  it("is null when the active project is gone or has no folder", () => {
    mockProjects = [{ id: "p1", roots: [] }]
    mockActiveProjectId = "p1"
    expect(renderHook(() => useWorkspaceRoot()).result.current).toBeNull()
    mockActiveProjectId = "missing"
    expect(renderHook(() => useWorkspaceRoot()).result.current).toBeNull()
  })

  it("prefers the primary folder of the active project", () => {
    mockProjects = [
      { id: "p1", roots: [{ path: "/other" }] },
      { id: "p2", roots: [{ path: "/docs" }, { path: "/repo", isPrimary: true }] },
    ]
    mockActiveProjectId = "p2"
    expect(renderHook(() => useWorkspaceRoot()).result.current).toBe("/repo")
    mockActiveProjectId = "p1"
    expect(renderHook(() => useWorkspaceRoot()).result.current).toBe("/other")
  })
})
