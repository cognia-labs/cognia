const mockRemoteActive = jest.fn(() => false)
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: () => mockRemoteActive(),
}))

const mockCall = jest.fn()
const mockIsTauri = jest.fn(() => false)
jest.mock("@/lib/tauri", () => ({
  isTauri: () => mockIsTauri(),
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))

const mockAdminCall = jest.fn()
const mockAdminTargets: string[] = []
const mockHostTransports: Array<{ target: string; call: (...args: unknown[]) => unknown }> = []
jest.mock("@/lib/tauri/host-admin-target", () => ({
  callHostAdmin: (target: string, ...args: unknown[]) => {
    mockAdminTargets.push(target)
    return mockAdminCall(...args)
  },
  hostAdminTransport: (target: string) => {
    const host = {
      target,
      call: (...args: unknown[]) => {
        mockAdminTargets.push(target)
        return mockAdminCall(...args)
      },
    }
    mockHostTransports.push(host)
    return host
  },
}))

const mockIssueLease = jest.fn(
  async (_operations: string[], _ttl?: number, _transport?: unknown) => ({ token: "lease-1" })
)
jest.mock("@/lib/tauri/admin-lease", () => ({
  issueHostAdminLease: (operations: string[], ttl?: number, hostTransport?: unknown) =>
    mockIssueLease(operations, ttl, hostTransport),
}))

let mockRemoteTarget = false
jest.mock("@/lib/tauri/interactive-approval", () => {
  const actual = jest.requireActual("@/lib/tauri/interactive-approval")
  return {
    ...actual,
    withInteractiveApproval: (
      command: string,
      args: Record<string, unknown>,
      deps: {
        isRemote?: () => boolean
        issue?: (operations: string[]) => Promise<{ token: string }>
      } = {}
    ) =>
      actual.withInteractiveApproval(command, args, {
        isRemote: deps.isRemote ?? (() => mockRemoteTarget),
        issue: deps.issue ?? ((operations: string[]) => mockIssueLease(operations)),
      }),
  }
})

const mockProjects: { projects: unknown[] } = { projects: [] }
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => mockProjects },
}))

import {
  createRestrictedInvitation,
  grantRootNames,
  isDormantHistoryGrant,
  readGrantedHistory,
  expiresAtFor,
  grantWorkspaceCapability,
  isWorkspaceGrantExpired,
  promoteRestrictedDevice,
  renewedExpiresAt,
  groupWorkspaceGrants,
  listGrantableWorkspaces,
  listWorkspaceGrants,
  revokeWorkspaceCapability,
  WORKSPACE_CAPABILITIES,
} from "./workspace-grants"

beforeEach(() => {
  mockCall.mockReset()
  mockAdminCall.mockReset()
  mockAdminTargets.length = 0
  mockHostTransports.length = 0
  mockIsTauri.mockReturnValue(false)
  mockRemoteActive.mockReturnValue(false)
  mockProjects.projects = []
  mockRemoteTarget = false
  mockIssueLease.mockClear()
})

describe("temporary workspace grants (ADR-0245 §6)", () => {
  const NOW = 1_800_000_000_000

  it("turns a console duration into an expiry and passes it to the Host", async () => {
    expect(expiresAtFor("never", NOW)).toBeUndefined()
    expect(expiresAtFor("1h", NOW)).toBe(1_800_000_000 + 3_600)
    expect(expiresAtFor("30d", NOW)).toBe(1_800_000_000 + 30 * 86_400)
    mockAdminCall.mockResolvedValueOnce({})
    await grantWorkspaceCapability({
      deviceId: "dev-1",
      workspaceId: "ws-app",
      capability: "files.read",
      expiresAt: 1_800_003_600,
    })
    expect(mockAdminCall).toHaveBeenCalledWith("companion_workspace_grant_set", {
      deviceId: "dev-1",
      workspaceId: "ws-app",
      capability: "files.read",
      expiresAt: 1_800_003_600,
    })
  })

  it("renews a grant for its own term and reads a lapsed one as expired", () => {
    const grant = { createdAt: 1_799_996_400, expiresAt: 1_800_000_000 + 60 }
    expect(renewedExpiresAt(grant, NOW)).toBe(1_800_000_000 + 3_660)
    expect(renewedExpiresAt({ createdAt: 1, expiresAt: null }, NOW)).toBeUndefined()
    expect(isWorkspaceGrantExpired(grant, NOW)).toBe(false)
    expect(isWorkspaceGrantExpired(grant, NOW + 61_000)).toBe(true)
    expect(isWorkspaceGrantExpired({ expiresAt: null, resourceState: "expired" }, NOW)).toBe(true)
    expect(isWorkspaceGrantExpired({ expiresAt: null }, NOW)).toBe(false)
  })
})

describe("restricted device class change (ADR-0245 §1)", () => {
  it("asks this app's own Host, without a lease over the desktop's IPC", async () => {
    mockIsTauri.mockReturnValue(true)
    mockRemoteTarget = true
    mockAdminCall.mockResolvedValueOnce({ deviceId: "dev-1", role: "owner" })
    await promoteRestrictedDevice("dev-1")
    expect(mockAdminCall).toHaveBeenCalledWith("companion_device_promote", { deviceId: "dev-1" })
    expect(mockAdminTargets).toEqual(["self"])
    expect(mockIssueLease).not.toHaveBeenCalled()
  })

  it("carries an admin lease minted against the captured target transport from a paired device", async () => {
    mockRemoteTarget = true
    mockAdminCall.mockResolvedValueOnce({ deviceId: "dev-1", role: "owner" })
    await promoteRestrictedDevice("dev-1")
    expect(mockIssueLease).toHaveBeenCalledWith(
      ["companion_device_promote"],
      undefined,
      mockHostTransports[0]
    )
    expect(mockAdminCall).toHaveBeenCalledWith("companion_device_promote", {
      deviceId: "dev-1",
      adminLease: "lease-1",
    })
  })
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

describe("grantRootNames", () => {
  it("uses registered ids on desktop and exact policy children on headless Hosts", () => {
    const roots = [
      { id: "r-docs", path: "/home/projects/docs/", label: "Docs" },
      { id: "r-other", path: "/elsewhere/docs" },
      { id: "r-child", path: "/home/projects/docs/subfolder" },
    ]
    expect(grantRootNames(roots, []).get("r-docs")).toBe("Docs")
    expect(
      grantRootNames(roots, [{ source: "headless-workspaces-dir", path: "/home/projects/" }])
    ).toEqual(new Map([["docs", "Docs"]]))
  })
})

describe("workspace-scoped conversation history", () => {
  it("requires the Host's scope marker before treating history as active", () => {
    expect(
      WORKSPACE_CAPABILITIES.filter((capability) => isDormantHistoryGrant({ capability }))
    ).toEqual(["sessions.read"])
    expect(
      isDormantHistoryGrant({ capability: "sessions.read", historyScope: "workspace-text-v1" })
    ).toBe(false)
  })
  it("keeps the workspace on list, message and continuation requests", async () => {
    mockCall.mockResolvedValueOnce({
      items: [{ id: "s", title: "Session", updatedAt: 1 }],
      nextPageToken: "p2",
    })
    mockCall.mockResolvedValueOnce({
      items: [{ id: "m", role: "user", createdAt: 2, parts: [{ type: "text", text: "Hello" }] }],
    })
    await expect(readGrantedHistory("ws-a", null)).resolves.toEqual({
      items: [{ id: "s", at: 1, text: "Session" }],
      nextPageToken: "p2",
    })
    expect(mockCall).toHaveBeenCalledWith("session_list", { workspaceId: "ws-a", pageSize: 20 })
    await expect(readGrantedHistory("ws-a", "s", "cursor")).resolves.toEqual({
      items: [{ id: "m", at: 2, role: "user", text: "Hello" }],
    })
    expect(mockCall).toHaveBeenCalledWith("message_get_by_session", {
      workspaceId: "ws-a",
      session_id: "s",
      pageSize: 20,
      pageToken: "cursor",
    })
  })
})

describe("workspace-grants client (ADR-0245 / D2.2)", () => {
  it("lists, grants, revokes workspace capabilities and mints restricted invitations", async () => {
    mockAdminCall.mockResolvedValueOnce({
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
    expect(mockAdminCall).toHaveBeenCalledWith("companion_create_restricted_invitation", {})

    mockAdminCall.mockResolvedValueOnce([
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
    expect(mockAdminCall).toHaveBeenCalledWith("companion_workspace_grants_list", {
      deviceId: "dev-1",
    })

    mockAdminCall.mockResolvedValueOnce({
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
    expect(mockAdminCall).toHaveBeenCalledWith("companion_workspace_grant_set", {
      deviceId: "dev-1",
      workspaceId: "ws-app",
      capability: "files.write",
    })

    mockAdminCall.mockResolvedValueOnce({ revoked: true })
    await expect(
      revokeWorkspaceCapability({
        deviceId: "dev-1",
        workspaceId: "ws-app",
        capability: "files.write",
      })
    ).resolves.toBe(true)
    // This Host's own devices and invitations: never the selected remote Host (A05).
    expect(mockAdminTargets).toEqual(["self", "self", "self", "self"])
    expect(mockCall).not.toHaveBeenCalled()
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

  it("supports explicitly targeting the selected execution Host from the desktop (A05)", async () => {
    mockIsTauri.mockReturnValue(true)
    mockRemoteActive.mockReturnValue(true)
    mockAdminCall.mockResolvedValueOnce([{ workspaceId: "remote-ws", displayName: "Remote Repo" }])
    await expect(listGrantableWorkspaces("execution")).resolves.toEqual([
      { workspaceId: "remote-ws", displayName: "Remote Repo" },
    ])

    mockAdminCall.mockResolvedValueOnce({ deviceId: "dev-r", role: "owner" })
    await promoteRestrictedDevice("dev-r", "execution")
    expect(mockIssueLease).toHaveBeenCalledWith(
      ["companion_device_promote"],
      undefined,
      mockHostTransports[0]
    )
    expect(mockHostTransports[0]?.target).toBe("execution")
    expect(mockAdminCall).toHaveBeenLastCalledWith("companion_device_promote", {
      deviceId: "dev-r",
      adminLease: "lease-1",
    })
    expect(mockAdminTargets).toEqual(["execution", "execution"])
  })
})
