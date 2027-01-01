jest.mock("./refresh", () => ({
  refreshCollabPlaneQuietly: jest.fn(async () => ({
    status: "refreshed",
    orgId: "org",
    legs: ["workspaces"],
  })),
}))

import { refreshCollabPlaneQuietly } from "./refresh"
import { requestCollabRefresh } from "./refresh-scheduler"
import {
  assignWorkspaceSeats,
  changeOrgRole,
  changeSharedWorkspace,
  changeWorkspaceRole,
  createSharedWorkspace,
  inviteToOrg,
  inviteToWorkspace,
  leaveWorkspace,
  listInvitations,
  renewWorkspaceSeat,
  offboardFromOrg,
  setOrgMemberPaused,
  removeFromWorkspace,
  revokeInvitation,
  transferOrgOwnership,
  type MembershipAdminClient,
} from "./membership-admin"
import { CollabError, type CollabWorkspace } from "./client"
import type { CurrentCollabContext } from "./runtime-client"

const ORG = "org_acme00000000000000000"

function stubClient(overrides: Partial<MembershipAdminClient> = {}) {
  const issued = {
    id: "inv_1",
    orgId: ORG,
    createdBy: "usr_ada",
    expiresAt: 10,
    createdAt: 1,
    token: "one-time",
  }
  return {
    createInvitation: jest.fn(async () => issued),
    listInvitations: jest.fn(async () => [issued]),
    revokeInvitation: jest.fn(async () => ({ ...issued, revokedAt: 2 })),
    assignWorkspaceMembers: jest.fn(
      async (_org: string, _workspace: string, { userIds }: { userIds: string[] }) =>
        userIds.map((userId) => ({ userId, status: "assigned" as const, role: "member" as const }))
    ),
    changeWorkspaceMemberRole: jest.fn(async () => undefined),
    removeWorkspaceMember: jest.fn(async () => undefined),
    leaveWorkspace: jest.fn(async () => undefined),
    setWorkspaceSeatExpiry: jest.fn(async () => undefined),
    setOrgMemberRole: jest.fn(async () => undefined),
    setOrgMemberPaused: jest.fn(async () => undefined),
    transferOrgOwnership: jest.fn(async () => undefined),
    offboardOrgMember: jest.fn(async () => undefined),
    listWorkspaces: jest.fn(async () => [] as CollabWorkspace[]),
    createSharedWorkspace: jest.fn(async () => ({
      id: "ws_1",
      orgId: ORG,
      name: "Venus",
      createdAt: 1,
      updatedAt: 1,
      state: "active" as const,
    })),
    changeSharedWorkspace: jest.fn(async () => ({
      id: "proj_1",
      orgId: ORG,
      name: "Mercury",
      createdAt: 1,
      updatedAt: 2,
      state: "archived" as const,
    })),
    ...overrides,
  }
}

function context(client: ReturnType<typeof stubClient>): CurrentCollabContext {
  return {
    localAccountId: "acct_a",
    orgId: ORG,
    userId: "usr_ada",
    client: client as unknown as CurrentCollabContext["client"],
  }
}

describe("membership administration", () => {
  it("seats people with one request per workspace and reports what the server did (M04, K04, G04)", async () => {
    const client = stubClient({
      assignWorkspaceMembers: jest
        .fn()
        .mockResolvedValueOnce([
          { userId: "usr_a", status: "existing", role: "maintainer" },
          { userId: "usr_b", status: "assigned", role: "viewer", expiresAt: 90 },
        ])
        .mockResolvedValueOnce([
          { userId: "usr_a", status: "failed", reason: "member_paused" },
          { userId: "usr_b", status: "failed", reason: "forbidden" },
        ])
        .mockRejectedValueOnce(new CollabError(409, "workspace_archived", "workspace_archived")),
    })
    const refresh = jest.fn(async () => null)
    const rows = await assignWorkspaceSeats(
      context(client),
      {
        userIds: ["usr_a", "usr_b"],
        workspaceIds: ["w1", "w2", "w3"],
        role: "viewer",
        expiresAt: 90,
        reason: "project",
      },
      { refresh }
    )
    expect(client.assignWorkspaceMembers).toHaveBeenCalledTimes(3)
    expect(client.assignWorkspaceMembers).toHaveBeenNthCalledWith(1, ORG, "w1", {
      userIds: ["usr_a", "usr_b"],
      role: "viewer",
      expiresAt: 90,
      reason: "project",
    })
    expect(rows).toEqual([
      { userId: "usr_a", workspaceId: "w1", status: "existing", role: "maintainer" },
      { userId: "usr_b", workspaceId: "w1", status: "assigned", role: "viewer", expiresAt: 90 },
      {
        userId: "usr_a",
        workspaceId: "w2",
        status: "failed",
        cause: expect.objectContaining({ status: 409, reason: "member_paused" }),
      },
      {
        userId: "usr_b",
        workspaceId: "w2",
        status: "failed",
        cause: expect.objectContaining({ status: 403, reason: "forbidden" }),
      },
      ...["usr_a", "usr_b"].map((userId) => ({
        userId,
        workspaceId: "w3",
        status: "failed",
        cause: expect.objectContaining({ reason: "workspace_archived" }),
      })),
    ])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("splits more people than one request names, and refreshes nothing when nobody was seated", async () => {
    const client = stubClient({
      assignWorkspaceMembers: jest.fn(async (_org, _workspace, { userIds }) =>
        userIds.map((userId: string) => ({ userId, status: "existing", role: "member" }) as const)
      ),
    })
    const refresh = jest.fn(async () => null)
    const rows = await assignWorkspaceSeats(
      context(client),
      {
        userIds: Array.from({ length: 101 }, (_, i) => `usr_${i}`),
        workspaceIds: ["w1"],
        role: "member",
        reason: "project",
      },
      { refresh }
    )
    expect(rows).toHaveLength(101)
    expect(client.assignWorkspaceMembers).toHaveBeenCalledTimes(2)
    expect(refresh).not.toHaveBeenCalled()
  })

  it("re-pulls the roster when somebody else changed the end first, and still says so (M01)", async () => {
    const refusal = new CollabError(409, "seat_expiry_changed", "seat_expiry_changed")
    const client = stubClient({
      setWorkspaceSeatExpiry: jest.fn(async () => {
        throw refusal
      }),
    })
    const refresh = jest.fn(async () => null)
    await expect(
      renewWorkspaceSeat(
        context(client),
        { workspaceId: "w", userId: "u", expiresAt: 9, expectedExpiresAt: 5, reason: "r" },
        { refresh }
      )
    ).rejects.toBe(refusal)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("shapes a workspace invitation and passes the token straight through", async () => {
    const client = stubClient()
    const issued = await inviteToWorkspace(context(client), {
      workspaceId: "proj_1",
      role: "viewer",
      reason: "review access",
      expiresInDays: 1,
    })
    expect(issued.token).toBe("one-time")
    expect(client.createInvitation).toHaveBeenCalledWith(ORG, {
      workspaceId: "proj_1",
      workspaceRole: "viewer",
      reason: "review access",
      expiresInDays: 1,
    })
  })

  it("passes a recipient and a seat term through, and renews a seat (F06)", async () => {
    const client = stubClient()
    const refresh = jest.fn(async () => null)
    await inviteToWorkspace(context(client), {
      workspaceId: "proj_1",
      role: "viewer",
      reason: "contractor",
      recipientEmail: "x@y.org",
      seatExpiresInDays: 30,
    })
    expect(client.createInvitation).toHaveBeenCalledWith(ORG, {
      workspaceId: "proj_1",
      workspaceRole: "viewer",
      reason: "contractor",
      recipientEmail: "x@y.org",
      seatExpiresInDays: 30,
    })
    await renewWorkspaceSeat(
      context(client),
      {
        workspaceId: "proj_1",
        userId: "usr_gus",
        expiresAt: 99,
        expectedExpiresAt: null,
        reason: "extend",
      },
      { refresh }
    )
    expect(client.setWorkspaceSeatExpiry).toHaveBeenCalledWith(ORG, "proj_1", "usr_gus", {
      expiresAt: 99,
      expectedExpiresAt: null,
      reason: "extend",
    })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("creates and changes a shared workspace, refreshing after each (F01)", async () => {
    const client = stubClient()
    const refresh = jest.fn(async () => null)
    const created = await createSharedWorkspace(
      context(client),
      { id: "ws_1", name: "Venus", reason: "new team" },
      { refresh }
    )
    expect(created.id).toBe("ws_1")
    expect(client.createSharedWorkspace).toHaveBeenCalledWith(ORG, {
      id: "ws_1",
      name: "Venus",
      reason: "new team",
    })
    const changed = await changeSharedWorkspace(
      context(client),
      { workspaceId: "proj_1", state: "archived", expectedUpdatedAt: 1, reason: "done" },
      { refresh }
    )
    expect(changed.state).toBe("archived")
    expect(client.changeSharedWorkspace).toHaveBeenCalledWith(ORG, "proj_1", {
      state: "archived",
      expectedUpdatedAt: 1,
      reason: "done",
    })
    await changeSharedWorkspace(
      context(client),
      { workspaceId: "proj_1", name: "Mars", expectedUpdatedAt: 2, reason: "rename" },
      { refresh }
    )
    expect(client.changeSharedWorkspace).toHaveBeenLastCalledWith(ORG, "proj_1", {
      name: "Mars",
      expectedUpdatedAt: 2,
      reason: "rename",
    })
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  describe("a retry of a create whose answer was lost (O01)", () => {
    const row = { id: "ws_1", orgId: ORG, name: "Venus", createdAt: 1, updatedAt: 7 }
    const exists = jest.fn(async () => {
      throw new CollabError(409, "workspace_exists", "workspace_exists")
    })
    const create = (client: ReturnType<typeof stubClient>, name = "Venus") =>
      createSharedWorkspace(
        context(client),
        { id: "ws_1", name, reason: "new team" },
        { refresh: jest.fn(async () => null) }
      )

    it("answers with the workspace the first attempt made", async () => {
      const client = stubClient({
        createSharedWorkspace: exists,
        listWorkspaces: jest.fn(async () => [{ ...row, id: "ws_0" }, row]),
      })
      await expect(create(client)).resolves.toEqual(row)
      expect(client.changeSharedWorkspace).not.toHaveBeenCalled()
    })

    it("renames it when the person corrected the name before retrying", async () => {
      const client = stubClient({
        createSharedWorkspace: exists,
        listWorkspaces: jest.fn(async () => [row]),
      })
      await create(client, "Mars")
      expect(client.changeSharedWorkspace).toHaveBeenCalledWith(ORG, "ws_1", {
        name: "Mars",
        expectedUpdatedAt: 7,
        reason: "new team",
      })
    })

    it("still refuses an id that is taken by something this person cannot see", async () => {
      await expect(create(stubClient({ createSharedWorkspace: exists }))).rejects.toMatchObject({
        reason: "workspace_exists",
      })
    })
  })

  it("leaves the expiry to the server when the caller does not choose one", async () => {
    const client = stubClient()
    await inviteToOrg(context(client), { role: "member", reason: "hire" })
    expect(client.createInvitation).toHaveBeenCalledWith(ORG, { orgRole: "member", reason: "hire" })
  })

  /**
   * The projection is a mirror with one writer. A role change here is a
   * server call followed by a refresh, and nothing else.
   */
  it("queues a roster read behind a pre-write issues refresh", async () => {
    const client = stubClient()
    let finish!: () => void
    const read = requestCollabRefresh(
      "acct_a",
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: "refreshed", legs: ["issues"] } as never)
        })
    )
    const refresh = jest.fn(async () => null)
    const write = changeWorkspaceRole(
      context(client),
      { workspaceId: "ws", userId: "usr_cleo", role: "viewer", reason: "assigned" },
      { refresh }
    )
    await Promise.resolve()
    finish()
    await Promise.all([read, write])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("restricts a seat change to the affected roster", async () => {
    await changeWorkspaceRole(context(stubClient()), {
      workspaceId: "ws",
      userId: "usr_cleo",
      role: "viewer",
      reason: "assigned",
    })
    expect(refreshCollabPlaneQuietly).toHaveBeenCalledWith({
      localAccountId: "acct_a",
      legs: ["workspaces"],
      rosterWorkspaceIds: ["ws"],
    })
  })

  it("lets People re-read an organization role while the other roster mirrors catch up", async () => {
    let finish!: () => void
    const refresh = jest.fn(
      () =>
        new Promise<null>((resolve) => {
          finish = () => resolve(null)
        })
    )
    let completed = false
    const change = changeOrgRole(
      context(stubClient()),
      { userId: "usr_cleo", role: "admin", reason: "lead" },
      { refresh }
    ).then(() => {
      completed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    try {
      expect(refresh).toHaveBeenCalled()
      expect(completed).toBe(true)
    } finally {
      finish()
      await change
    }
  })

  it("follows every membership write with a refresh of the projection", async () => {
    const client = stubClient()
    const refresh = jest.fn(async () => null)
    const ctx = context(client)
    await changeWorkspaceRole(
      ctx,
      { workspaceId: "proj_1", userId: "usr_cleo", role: "maintainer", reason: "lead" },
      { refresh }
    )
    await removeFromWorkspace(ctx, { workspaceId: "proj_1", userId: "usr_cleo" }, { refresh })
    await changeOrgRole(ctx, { userId: "usr_cleo", role: "admin", reason: "promoted" }, { refresh })
    await offboardFromOrg(ctx, { userId: "usr_cleo", reason: "left" }, { refresh })

    expect(client.changeWorkspaceMemberRole).toHaveBeenCalledWith(ORG, "proj_1", "usr_cleo", {
      role: "maintainer",
      reason: "lead",
    })
    expect(client.removeWorkspaceMember).toHaveBeenCalledWith(ORG, "proj_1", "usr_cleo", undefined)
    expect(client.setOrgMemberRole).toHaveBeenCalledWith(ORG, "usr_cleo", {
      role: "admin",
      reason: "promoted",
    })
    expect(client.offboardOrgMember).toHaveBeenCalledWith(ORG, "usr_cleo", "left")
    expect(refresh).toHaveBeenCalledTimes(4)
    expect(refresh).toHaveBeenCalledWith("acct_a")
  })

  it("re-pulls the roster when the seat it meant to change is gone, and still fails", async () => {
    const gone = new CollabError(409, "seat changed", "seat_changed")
    const client = stubClient({
      changeWorkspaceMemberRole: jest.fn(async () => Promise.reject(gone)),
    })
    const input = {
      workspaceId: "proj_1",
      userId: "usr_cleo",
      role: "maintainer" as const,
      reason: "lead",
    }
    const refresh = jest.fn(async () => null)
    await expect(changeWorkspaceRole(context(client), input, { refresh })).rejects.toBe(gone)
    expect(refresh).toHaveBeenCalledTimes(1)
    // A refresh that fails too does not hide why the change was refused.
    const offline = jest.fn(async () => Promise.reject(new Error("offline")))
    await expect(changeWorkspaceRole(context(client), input, { refresh: offline })).rejects.toBe(
      gone
    )
    // Any other refusal says nothing about the roster being out of date.
    const denied = stubClient({
      changeWorkspaceMemberRole: jest.fn(async () =>
        Promise.reject(new CollabError(403, "forbidden"))
      ),
    })
    const quiet = jest.fn(async () => null)
    await expect(changeWorkspaceRole(context(denied), input, { refresh: quiet })).rejects.toThrow()
    expect(quiet).not.toHaveBeenCalled()
  })

  it("refreshes every affected roster only after a pause is saved", async () => {
    const client = stubClient()
    const refresh = jest.fn(async () => null)
    const input = { userId: "usr_cleo", paused: true, reason: "leave" }
    await setOrgMemberPaused(context(client), input, { refresh })
    expect(client.setOrgMemberPaused).toHaveBeenCalledWith(ORG, "usr_cleo", {
      paused: true,
      reason: "leave",
    })
    expect(refresh).toHaveBeenCalledWith("acct_a")
    jest.mocked(client.setOrgMemberPaused).mockRejectedValueOnce(new Error("offline"))
    await expect(setOrgMemberPaused(context(client), input, { refresh })).rejects.toThrow("offline")
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("leaves a workspace with or without a successor, then refreshes", async () => {
    const client = stubClient()
    const refresh = jest.fn(async () => null)
    const ctx = context(client)
    await leaveWorkspace(ctx, { workspaceId: "proj_1" }, { refresh })
    await leaveWorkspace(
      ctx,
      { workspaceId: "proj_1", successorUserId: "usr_cleo", reason: "moving teams" },
      { refresh }
    )
    expect(client.leaveWorkspace).toHaveBeenNthCalledWith(1, ORG, "proj_1", {})
    expect(client.leaveWorkspace).toHaveBeenNthCalledWith(2, ORG, "proj_1", {
      successorUserId: "usr_cleo",
      reason: "moving teams",
    })
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it("transfers ownership in one server call and then refreshes", async () => {
    const client = stubClient()
    const refresh = jest.fn(async () => null)
    await transferOrgOwnership(
      context(client),
      { toUserId: "usr_cleo", previousOwnerRole: "admin", reason: "handing over" },
      { refresh }
    )
    expect(client.transferOrgOwnership).toHaveBeenCalledWith(ORG, {
      toUserId: "usr_cleo",
      previousOwnerRole: "admin",
      reason: "handing over",
    })
    expect(client.setOrgMemberRole).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledWith("acct_a")
  })

  it("surfaces a refused write as the server's error and skips the refresh", async () => {
    const client = stubClient({
      setOrgMemberRole: jest.fn(async () => {
        throw new CollabError(403, "only an owner may do that")
      }),
    })
    const refresh = jest.fn(async () => null)
    await expect(
      changeOrgRole(
        context(client),
        { userId: "usr_cleo", role: "owner", reason: "x" },
        { refresh }
      )
    ).rejects.toMatchObject({ status: 403 })
    expect(refresh).not.toHaveBeenCalled()
  })

  /**
   * Production passes no `refresh`. The default is the quiet plane refresh,
   * keyed by the profile, and this is the only test that runs that branch.
   */
  it("refreshes through the quiet plane refresh when nothing is injected", async () => {
    const client = stubClient()
    await changeOrgRole(context(client), { userId: "usr_cleo", role: "admin", reason: "promoted" })
    expect(refreshCollabPlaneQuietly).toHaveBeenCalledWith({
      localAccountId: "acct_a",
      legs: ["workspaces"],
    })
  })

  it("refreshes a changed peer org role from their current workspace", async () => {
    const client = stubClient()
    await changeOrgRole(context(client), {
      userId: "usr_cleo",
      role: "admin",
      reason: "promoted",
      workspaceId: "proj-a",
    })
    expect(refreshCollabPlaneQuietly).toHaveBeenLastCalledWith({
      localAccountId: "acct_a",
      legs: ["workspaces"],
      rosterWorkspaceIds: ["proj-a"],
    })
    expect(client.setOrgMemberRole).toHaveBeenCalledWith(ORG, "usr_cleo", {
      role: "admin",
      reason: "promoted",
    })
  })

  it("lists invitations straight from the server", async () => {
    const client = stubClient()
    const rows = await listInvitations(context(client))
    expect(rows.map((row) => row.id)).toEqual(["inv_1"])
    expect(client.listInvitations).toHaveBeenCalledWith(ORG, {})
    // The filters and cursor go to the server, which pages after filtering (F37).
    const query = { state: "pending" as const, workspaceId: "proj_1", limit: 20 }
    await listInvitations(context(client), query)
    expect(client.listInvitations).toHaveBeenLastCalledWith(ORG, query)
  })

  it("revokes an invitation without touching the roster", async () => {
    const client = stubClient()
    const revoked = await revokeInvitation(context(client), "inv_1", "sent to the wrong person")
    expect(revoked.revokedAt).toBe(2)
    expect(client.revokeInvitation).toHaveBeenCalledWith(ORG, "inv_1", "sent to the wrong person")
  })
})
