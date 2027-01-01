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
import { putWorkspaceMembership, upsertOrg } from "@/lib/db/identity"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useProjectStore } from "@/stores/project/project-store"

import { useSharedWorkspaceResults } from "./use-shared-workspace-results"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  act(() => {
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: true })
  })
})
afterAll(dbFixture.dispose)

const readOrgId = async () => "org_a"
const readSelf = async () => ({ userId: "usr_ada" })

const row = (id: string) => ({
  id,
  orgId: "org_a",
  name: id,
  createdAt: 1,
  updatedAt: 2,
  fetchedAt: 3,
})

describe("useSharedWorkspaceResults (G01)", () => {
  it("names the org and this person's own role there", async () => {
    await replaceCollabWorkspaces("org_a", [row("ws_1"), row("ws_2")])
    await upsertOrg({ id: "org_a", displayName: "Acme", createdAt: 1, updatedAt: 1 })
    const seat = { orgId: "org_a", workspaceId: "ws_1" }
    await putWorkspaceMembership({ ...seat, userId: "usr_ada", role: "viewer" })
    await putWorkspaceMembership({ ...seat, userId: "usr_cleo", role: "maintainer" })

    const { result } = renderHook(() => useSharedWorkspaceResults({ readOrgId, readSelf }))
    await waitFor(() => expect(result.current[0]?.role).toBe("viewer"))
    expect(result.current.map((entry) => [entry.id, entry.orgName, entry.role])).toEqual([
      ["ws_1", "Acme", "viewer"],
      ["ws_2", "Acme", undefined],
    ])
  })

  it("lists the workspaces while nothing about the org is mirrored yet", async () => {
    await replaceCollabWorkspaces("org_a", [row("ws_1")])
    const { result } = renderHook(() =>
      useSharedWorkspaceResults({ readOrgId, readSelf: async () => null })
    )
    await waitFor(() => expect(result.current).toHaveLength(1))
    expect(result.current[0]).not.toHaveProperty("role")
    expect(result.current[0]).not.toHaveProperty("orgName")
  })
})
