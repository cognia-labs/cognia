/** @jest-environment jsdom */

jest.mock("@/lib/db/projects", () => ({
  getAllProjects: jest.fn(async () => []),
  loadActiveProjectId: jest.fn(async () => null),
  putProject: jest.fn(async () => undefined),
  changeProject: jest.fn(async () => undefined),
  deleteProjectRow: jest.fn(async () => undefined),
  persistActiveProjectId: jest.fn(async () => undefined),
}))

import { act, renderHook, waitFor } from "@testing-library/react"

import { replaceCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import type { CollabWorkspaceMirrorRow } from "@/lib/db/collab-workspace-mirror-types"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useProjectStore } from "@/stores/project/project-store"

import { useSharedWorkspaces } from "./use-shared-workspaces"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().collabOrgWorkspaces.clear()
  act(() => {
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: true })
  })
})
afterAll(dbFixture.dispose)

function row(overrides: Partial<CollabWorkspaceMirrorRow> = {}): CollabWorkspaceMirrorRow {
  return {
    id: "ws-1",
    orgId: "org_a",
    name: "Mercury",
    createdAt: 1,
    updatedAt: 2,
    fetchedAt: 3,
    ...overrides,
  }
}

describe("useSharedWorkspaces (F30)", () => {
  it("lists the current org's workspaces that no local row stands for", async () => {
    await replaceCollabWorkspaces("org_a", [
      row({ id: "local-too" }),
      row({ id: "invited", name: "Venus" }),
    ])
    await replaceCollabWorkspaces("org_b", [row({ id: "elsewhere", orgId: "org_b" })])
    act(() => {
      useProjectStore.setState({
        projects: [{ id: "local-too", name: "Mine", isArchived: true }] as never,
      })
    })

    const { result } = renderHook(() => useSharedWorkspaces({ readOrgId: async () => "org_a" }))
    await waitFor(() => expect(result.current.map((entry) => entry.id)).toEqual(["invited"]))
    expect(result.current[0]).toMatchObject({ orgId: "org_a", name: "Venus", state: "active" })
  })

  it("follows the directory and the local list as they change", async () => {
    const { result } = renderHook(() => useSharedWorkspaces({ readOrgId: async () => "org_a" }))
    await replaceCollabWorkspaces("org_a", [row({ id: "invited" })])
    await waitFor(() => expect(result.current.map((entry) => entry.id)).toEqual(["invited"]))

    // Opening a folder as that workspace makes it a local one.
    act(() => {
      useProjectStore.setState({ projects: [{ id: "invited", name: "Mercury" }] as never })
    })
    await waitFor(() => expect(result.current).toEqual([]))
  })

  it("is empty without a collaboration org", async () => {
    await replaceCollabWorkspaces("org_a", [row()])
    const { result } = renderHook(() => useSharedWorkspaces({ readOrgId: async () => null }))
    // Give the org read and the live query a chance to settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(result.current).toEqual([])
  })
})
