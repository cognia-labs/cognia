const mockCall = jest.fn()
const mockIsTauri = jest.fn(() => false)
jest.mock("@/lib/tauri", () => ({
  isTauri: () => mockIsTauri(),
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))

const mockProjects: { projects: unknown[] } = { projects: [] }
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => mockProjects },
}))

import {
  createRestrictedInvitation,
  DORMANT_WORKSPACE_CAPABILITIES,
  grantWorkspaceCapability,
  groupWorkspaceGrants,
  listGrantableWorkspaces,
  listWorkspaceGrants,
  revokeWorkspaceCapability,
  WORKSPACE_CAPABILITIES,
} from "./workspace-grants"

beforeEach(() => {
  mockCall.mockReset()
  mockIsTauri.mockReturnValue(false)
  mockProjects.projects = []
})

describe("listGrantableWorkspaces (ADR-0245)", () => {
  it("lists the desktop Host's own project roots, by the id it registers", async () => {
    mockIsTauri.mockReturnValue(true)
    mockProjects.projects = [
      {
        name: "Alpha",
        roots: [
          { id: "root-a", path: "/a" },
          { id: "root-docs", path: "/docs", label: "Docs" },
        ],
      },
    ]

    await expect(listGrantableWorkspaces()).resolves.toEqual([
      { workspaceId: "root-a", displayName: "Alpha" },
      { workspaceId: "root-docs", displayName: "Docs" },
    ])
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("asks a remote Host for its workspaces and keeps only what a grant names", async () => {
    mockCall.mockResolvedValueOnce([
      { workspaceId: "repo-a", displayName: "repo-a", repositoryState: { isRepo: true } },
    ])

    await expect(listGrantableWorkspaces()).resolves.toEqual([
      { workspaceId: "repo-a", displayName: "repo-a" },
    ])
    expect(mockCall).toHaveBeenCalledWith("git_workspace_list", {})
  })
})

describe("dormant workspace capabilities", () => {
  // `sessions.read` authorizes no Host command yet
  // (`WorkspaceCapability::for_command`), so the picker offers no new grant.
  it("leaves only sessions.read dormant", () => {
    expect(WORKSPACE_CAPABILITIES.filter((cap) => DORMANT_WORKSPACE_CAPABILITIES.has(cap))).toEqual(
      ["sessions.read"]
    )
  })
})

describe("workspace-grants client (ADR-0245 / D2.2)", () => {
  it("lists, grants, revokes workspace capabilities and mints restricted invitations", async () => {
    mockCall.mockResolvedValueOnce({
      invitation: "inv-1",
      expiresAtMs: 999,
      baseUrl: "https://10.0.0.5:27890",
      fingerprint: "fp",
      appVersion: "1.0.0",
      hostId: "h1",
      tenantId: "t1",
      invitationKind: "restricted",
    })
    const inv = await createRestrictedInvitation()
    expect(inv.invitationKind).toBe("restricted")
    expect(mockCall).toHaveBeenCalledWith("companion_create_restricted_invitation", {})

    mockCall.mockResolvedValueOnce([
      {
        id: "g1",
        deviceId: "dev-1",
        workspaceId: "ws-app",
        capability: "files.read",
        createdAt: 100,
      },
    ])
    const list = await listWorkspaceGrants("dev-1")
    expect(list).toHaveLength(1)
    expect(mockCall).toHaveBeenCalledWith("companion_workspace_grants_list", { deviceId: "dev-1" })

    mockCall.mockResolvedValueOnce({
      id: "g2",
      deviceId: "dev-1",
      workspaceId: "ws-app",
      capability: "files.write",
      createdAt: 101,
    })
    await grantWorkspaceCapability({
      deviceId: "dev-1",
      workspaceId: "ws-app",
      capability: "files.write",
    })
    expect(mockCall).toHaveBeenCalledWith("companion_workspace_grant_set", {
      deviceId: "dev-1",
      workspaceId: "ws-app",
      capability: "files.write",
    })

    mockCall.mockResolvedValueOnce({ revoked: true })
    await expect(
      revokeWorkspaceCapability({
        deviceId: "dev-1",
        workspaceId: "ws-app",
        capability: "files.write",
      })
    ).resolves.toBe(true)
  })

  it("groups active workspace grants and ignores revoked entries", () => {
    const grouped = groupWorkspaceGrants([
      { id: "1", deviceId: "d", workspaceId: "ws-1", capability: "files.read", createdAt: 1 },
      { id: "2", deviceId: "d", workspaceId: "ws-1", capability: "sessions.read", createdAt: 2 },
      {
        id: "3",
        deviceId: "d",
        workspaceId: "ws-1",
        capability: "files.write",
        createdAt: 3,
        revokedAt: 4,
      },
    ])
    expect([...(grouped.get("ws-1") ?? [])]).toEqual(["files.read", "sessions.read"])
  })
})
