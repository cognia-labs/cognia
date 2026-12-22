import {
  findUserIdByExternalIdentity,
  findUserIdByProviderSubject,
  listWorkspaceRoster,
  replaceWorkspaceRoster,
  replaceWorkspaceRosters,
  resolvePersonStanding,
  getOrg,
  getOrgMembership,
  getUser,
  getWorkspaceMembership,
  linkExternalIdentity,
  listExternalIdentities,
  listOrgMembers,
  listUsers,
  listWorkspaceMembers,
  listWorkspacesForUser,
  putOrgMembership,
  putWorkspaceMembership,
  pruneWorkspaceRosters,
  removeOrgMembership,
  removeOrgMembershipProjection,
  removeWorkspaceMembership,
  removeWorkspaceRoster,
  replaceUserMemberships,
  resolveWorkspaceAccessFor,
  unlinkExternalIdentity,
  upsertOrg,
  upsertUser,
} from "./identity"
import { activateAccountDatabase, clearAccountDatabaseSelection, CogniaDB, getDb } from "./schema"
import { createRecreatedDbTestFixture } from "./test-fixture"

const dbFixture = createRecreatedDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  const db = getDb()
  await Promise.all([
    db.users.clear(),
    db.orgs.clear(),
    db.orgMemberships.clear(),
    db.workspaceMemberships.clear(),
    db.externalIdentities.clear(),
  ])
})
afterAll(dbFixture.dispose)

const ada = { id: "usr_ada", displayName: "Ada", createdAt: 1, updatedAt: 1 }
const bob = { id: "usr_bob", displayName: "Bob", createdAt: 1, updatedAt: 1 }
const acme = { id: "org_acme", displayName: "Acme", createdAt: 1, updatedAt: 1 }

describe("users and orgs", () => {
  it("upserts and reads back", async () => {
    await upsertUser(ada)
    await upsertOrg(acme)
    expect(await getUser("usr_ada")).toMatchObject({ displayName: "Ada" })
    expect(await getOrg("org_acme")).toMatchObject({ displayName: "Acme" })
    expect(await getUser("usr_nobody")).toBeUndefined()
  })

  it("bulk-reads only the people that exist, without holes in the array", async () => {
    await upsertUser(ada)
    expect(await listUsers([])).toEqual([])
    expect((await listUsers(["usr_ada", "usr_ghost"])).map((u) => u.id)).toEqual(["usr_ada"])
  })
})

describe("org membership", () => {
  it("keys on the pair, so re-inviting updates instead of duplicating", async () => {
    const first = await putOrgMembership({
      orgId: "org_acme",
      userId: "usr_ada",
      role: "member",
      now: 10,
    })
    const second = await putOrgMembership({
      orgId: "org_acme",
      userId: "usr_ada",
      role: "admin",
      now: 20,
    })

    expect(second.id).toBe(first.id)
    expect(second.role).toBe("admin")
    expect(second.createdAt).toBe(10)
    expect(second.updatedAt).toBe(20)
    expect(await listOrgMembers("org_acme")).toHaveLength(1)
  })

  it("lists one organization's members", async () => {
    await putOrgMembership({ orgId: "org_acme", userId: "usr_ada", role: "owner" })
    await putOrgMembership({ orgId: "org_acme", userId: "usr_bob", role: "member" })
    await putOrgMembership({ orgId: "org_other", userId: "usr_ada", role: "member" })

    expect((await listOrgMembers("org_acme")).map((m) => m.userId).sort()).toEqual([
      "usr_ada",
      "usr_bob",
    ])
  })

  it("removes exactly one pair", async () => {
    await putOrgMembership({ orgId: "org_acme", userId: "usr_ada", role: "member" })
    await putOrgMembership({ orgId: "org_acme", userId: "usr_bob", role: "member" })
    await removeOrgMembership("org_acme", "usr_ada")
    expect(await getOrgMembership("org_acme", "usr_ada")).toBeUndefined()
    expect(await getOrgMembership("org_acme", "usr_bob")).toBeDefined()
  })
})

describe("workspace membership", () => {
  it("narrows to one org through the compound index", async () => {
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: "org_acme",
      userId: "usr_ada",
      role: "member",
    })
    await putWorkspaceMembership({
      workspaceId: "proj_2",
      orgId: "org_acme",
      userId: "usr_ada",
      role: "viewer",
    })
    await putWorkspaceMembership({
      workspaceId: "proj_3",
      orgId: "org_other",
      userId: "usr_ada",
      role: "maintainer",
    })

    expect((await listWorkspacesForUser("usr_ada")).map((m) => m.workspaceId).sort()).toEqual([
      "proj_1",
      "proj_2",
      "proj_3",
    ])
    expect(
      (await listWorkspacesForUser("usr_ada", "org_acme")).map((m) => m.workspaceId).sort()
    ).toEqual(["proj_1", "proj_2"])
  })

  it("lists a workspace's roster and removes one seat", async () => {
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: "org_acme",
      userId: "usr_ada",
      role: "maintainer",
    })
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: "org_acme",
      userId: "usr_bob",
      role: "viewer",
    })
    expect(await listWorkspaceMembers("org_acme", "proj_1")).toHaveLength(2)

    await removeWorkspaceMembership("org_acme", "proj_1", "usr_bob")
    expect(await getWorkspaceMembership("org_acme", "proj_1", "usr_bob")).toBeUndefined()
    expect(await getWorkspaceMembership("org_acme", "proj_1", "usr_ada")).toBeDefined()
  })
})

describe("external identities", () => {
  it("uses an explicit database for both external identity lookup and linking", async () => {
    const owningDb = new CogniaDB("cognia-identity-explicit-owner-test")
    await owningDb.open()
    try {
      await linkExternalIdentity(
        { userId: "usr_owner", provider: "github", subject: "owned" },
        owningDb
      )
      expect(await findUserIdByExternalIdentity("github", "owned", undefined, owningDb)).toBe(
        "usr_owner"
      )
      expect(await findUserIdByExternalIdentity("github", "owned")).toBeUndefined()
    } finally {
      await owningDb.delete()
    }
  })

  it("is idempotent on provider, tenant and subject", async () => {
    await linkExternalIdentity({ userId: "usr_ada", provider: "logto", subject: "sub_1" })
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "logto",
      subject: "sub_1",
      label: "Ada",
    })
    const rows = await listExternalIdentities("usr_ada")
    expect(rows).toHaveLength(1)
    expect(rows[0].label).toBe("Ada")
  })

  it("re-links a subject to a different person as an update, not a second row", async () => {
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "lark",
      subject: "ou_1",
      tenant: "t1",
    })
    await linkExternalIdentity({
      userId: "usr_bob",
      provider: "lark",
      subject: "ou_1",
      tenant: "t1",
    })

    expect(await findUserIdByExternalIdentity("lark", "ou_1", "t1")).toBe("usr_bob")
    expect(await listExternalIdentities("usr_ada")).toHaveLength(0)
    expect(await listExternalIdentities("usr_bob")).toHaveLength(1)
  })

  it("keeps the same subject in two tenants apart", async () => {
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "lark",
      subject: "ou_1",
      tenant: "t1",
    })
    await linkExternalIdentity({
      userId: "usr_bob",
      provider: "lark",
      subject: "ou_1",
      tenant: "t2",
    })
    expect(await findUserIdByExternalIdentity("lark", "ou_1", "t1")).toBe("usr_ada")
    expect(await findUserIdByExternalIdentity("lark", "ou_1", "t2")).toBe("usr_bob")
  })

  it("returns undefined for a subject nobody claimed, and unlinks", async () => {
    expect(await findUserIdByExternalIdentity("github", "octocat")).toBeUndefined()
    await linkExternalIdentity({ userId: "usr_ada", provider: "github", subject: "octocat" })
    await unlinkExternalIdentity("github", "octocat")
    expect(await findUserIdByExternalIdentity("github", "octocat")).toBeUndefined()
  })
})

describe("resolveWorkspaceAccessFor", () => {
  it("grants nothing on org membership alone", async () => {
    await putOrgMembership({ orgId: "org_acme", userId: "usr_ada", role: "member" })
    expect(
      await resolveWorkspaceAccessFor({
        userId: "usr_ada",
        orgId: "org_acme",
        workspaceId: "proj_1",
      })
    ).toBeNull()
  })

  it("lets an org admin traverse, and marks how they got in", async () => {
    await putOrgMembership({ orgId: "org_acme", userId: "usr_ada", role: "admin" })
    expect(
      await resolveWorkspaceAccessFor({
        userId: "usr_ada",
        orgId: "org_acme",
        workspaceId: "proj_1",
      })
    ).toMatchObject({ via: "org-admin", capability: "manage", guest: false })
  })

  it("reports a workspace member with no org membership as a guest", async () => {
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: "org_acme",
      userId: "usr_bob",
      role: "member",
    })
    expect(
      await resolveWorkspaceAccessFor({
        userId: "usr_bob",
        orgId: "org_acme",
        workspaceId: "proj_1",
      })
    ).toMatchObject({ via: "membership", role: "member", guest: true })
  })

  it("keeps org-admin management as the workspace permission floor", async () => {
    await putOrgMembership({ orgId: "org_acme", userId: "usr_ada", role: "admin" })
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: "org_acme",
      userId: "usr_ada",
      role: "viewer",
    })
    expect(
      await resolveWorkspaceAccessFor({
        userId: "usr_ada",
        orgId: "org_acme",
        workspaceId: "proj_1",
      })
    ).toMatchObject({ via: "org-admin", role: "maintainer", capability: "manage" })
  })

  it("gives a stranger nothing", async () => {
    await upsertUser(bob)
    expect(
      await resolveWorkspaceAccessFor({
        userId: "usr_bob",
        orgId: "org_acme",
        workspaceId: "proj_1",
      })
    ).toBeNull()
  })
})

describe("findUserIdByProviderSubject", () => {
  it("finds a subject whose tenant the caller does not know", async () => {
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "logto",
      subject: "logto_ada",
      tenant: "https://logto.example.com/oidc",
      now: 1,
    })

    // The deterministic id encodes the tenant, so the tenant-aware read cannot
    // answer this — and the IM plane holds a `logtoSubject` without an issuer.
    expect(await findUserIdByExternalIdentity("logto", "logto_ada")).toBeUndefined()
    expect(await findUserIdByProviderSubject("logto", "logto_ada")).toBe("usr_ada")
  })

  it("does not cross providers", async () => {
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "lark",
      subject: "shared",
      tenant: "tk_1",
      now: 1,
    })
    expect(await findUserIdByProviderSubject("logto", "shared")).toBeUndefined()
    expect(await findUserIdByProviderSubject("lark", "shared")).toBe("usr_ada")
  })

  it("refuses rather than picking when one subject names two people", async () => {
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "logto",
      subject: "collide",
      tenant: "https://one.example/oidc",
      now: 1,
    })
    await linkExternalIdentity({
      userId: "usr_bob",
      provider: "logto",
      subject: "collide",
      tenant: "https://two.example/oidc",
      now: 1,
    })

    expect(await findUserIdByProviderSubject("logto", "collide")).toBeUndefined()
  })

  it("still answers when one person holds the same subject in two tenants", async () => {
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "lark",
      subject: "on_ada",
      tenant: "tk_1",
      now: 1,
    })
    await linkExternalIdentity({
      userId: "usr_ada",
      provider: "lark",
      subject: "on_ada",
      tenant: "tk_2",
      now: 1,
    })

    // Two rows, one person — not ambiguous.
    expect(await findUserIdByProviderSubject("lark", "on_ada")).toBe("usr_ada")
  })
})

describe("resolvePersonStanding", () => {
  it("reads org-member, guest and unaffiliated off the membership rows", async () => {
    await putOrgMembership({ orgId: "org_acme", userId: "usr_ada", role: "member", now: 1 })
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: "org_acme",
      userId: "usr_bob",
      role: "viewer",
      now: 1,
    })

    expect(await resolvePersonStanding("usr_ada")).toBe("org-member")
    expect(await resolvePersonStanding("usr_bob")).toBe("guest")
    // The state a freshly-bound IM sender is in, and saying so is the point.
    expect(await resolvePersonStanding("usr_stranger")).toBe("unaffiliated")
  })

  it("calls somebody with both memberships an org member, not a guest", async () => {
    await putOrgMembership({ orgId: "org_acme", userId: "usr_ada", role: "member", now: 1 })
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: "org_acme",
      userId: "usr_ada",
      role: "member",
      now: 1,
    })
    expect(await resolvePersonStanding("usr_ada")).toBe("org-member")
  })
})

describe("workspace roster", () => {
  const ORG = "org_acme"
  const WORKSPACE = "proj_1"

  it("applies the org roles reported by the roster, including promotions and demotions", async () => {
    const seat = { userId: "usr_ada", displayName: "Ada", role: "viewer" as const, orgMember: true }
    for (const role of ["member", "admin", "owner", "member"] as const) {
      await replaceWorkspaceRoster({
        workspaceId: WORKSPACE,
        orgId: ORG,
        members: [{ ...seat, orgRole: role }],
      })
      expect((await getOrgMembership(ORG, seat.userId))?.role).toBe(role)
    }
  })

  it("writes several rosters in order, all or none", async () => {
    const seat = { userId: "usr_ada", displayName: "Ada", role: "viewer" as const, orgMember: true }
    const rosters = [
      { workspaceId: "proj_1", members: [{ ...seat, orgRole: "member" as const }] },
      { workspaceId: "proj_2", members: [{ ...seat, orgRole: "admin" as const }] },
    ]
    await replaceWorkspaceRosters({ orgId: ORG, rosters: [] })
    const put = jest
      .spyOn(getDb().workspaceMemberships, "bulkPut")
      .mockImplementationOnce(
        getDb().workspaceMemberships.bulkPut.bind(getDb().workspaceMemberships)
      )
      .mockRejectedValueOnce(new Error("storage failed"))
    try {
      await expect(replaceWorkspaceRosters({ orgId: ORG, rosters })).rejects.toThrow(
        "storage failed"
      )
    } finally {
      put.mockRestore()
    }
    expect(await getWorkspaceMembership(ORG, "proj_1", seat.userId)).toBeUndefined()

    await replaceWorkspaceRosters({ orgId: ORG, rosters })
    expect(await getWorkspaceMembership(ORG, "proj_1", seat.userId)).toBeDefined()
    expect(await getWorkspaceMembership(ORG, "proj_2", seat.userId)).toBeDefined()
    // The last roster to name a person decides their org role.
    expect((await getOrgMembership(ORG, seat.userId))?.role).toBe("admin")
  })

  it("commits only changed rows and preserves timestamps across identical pulls", async () => {
    const seat = { userId: "usr_ada", displayName: "Ada", role: "viewer" as const, orgMember: true }
    const roster = { workspaceId: WORKSPACE, orgId: ORG, members: [seat] }
    await replaceWorkspaceRoster({ ...roster, now: 1 })
    await replaceWorkspaceRoster({ ...roster, now: 2 })
    expect((await getWorkspaceMembership(ORG, WORKSPACE, seat.userId))?.updatedAt).toBe(1)
    expect((await getUser(seat.userId))?.updatedAt).toBe(1)
    await replaceWorkspaceRoster({ ...roster, members: [{ ...seat, role: "member" }], now: 3 })
    expect(await getWorkspaceMembership(ORG, WORKSPACE, seat.userId)).toMatchObject({
      role: "member",
      updatedAt: 3,
      createdAt: 1,
    })
    expect((await getUser(seat.userId))?.updatedAt).toBe(1)
  })

  it("marks the member without Org membership as a guest", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true },
        { userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: false },
      ],
      now: 1,
    })

    const roster = await listWorkspaceRoster(ORG, WORKSPACE)
    expect(roster.map((entry) => [entry.user?.displayName, entry.guest])).toEqual([
      ["Ada", false],
      ["Bob", true],
    ])
  })

  it("keeps a seat's end as the server last said it, and drops it once cleared (F06)", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        {
          userId: "usr_bob",
          displayName: "Bob",
          role: "viewer",
          orgMember: false,
          expiresAt: 9_000,
        },
      ],
      now: 1,
    })
    expect((await listWorkspaceRoster(ORG, WORKSPACE))[0]?.membership.expiresAt).toBe(9_000)
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: false }],
      now: 2,
    })
    expect((await listWorkspaceRoster(ORG, WORKSPACE))[0]?.membership).not.toHaveProperty(
      "expiresAt"
    )
  })

  it("stops calling somebody a guest the moment they join the Org", async () => {
    // Derived on every read, so a promotion needs no second write. A stored
    // flag would still say "guest" here.
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: false }],
      now: 1,
    })
    expect((await listWorkspaceRoster(ORG, WORKSPACE))[0]?.guest).toBe(true)

    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: true }],
      now: 2,
    })
    expect((await listWorkspaceRoster(ORG, WORKSPACE))[0]?.guest).toBe(false)
  })

  it("keeps the membership fact without manufacturing a role", async () => {
    await replaceWorkspaceRoster({
      orgId: ORG,
      workspaceId: WORKSPACE,
      members: [{ userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: true }],
    })
    expect(await getOrgMembership(ORG, "usr_bob")).toBeUndefined()
    expect(await resolvePersonStanding("usr_bob")).toBe("org-member")
    expect(
      await resolveWorkspaceAccessFor({ orgId: ORG, workspaceId: WORKSPACE, userId: "usr_bob" })
    ).toMatchObject({ guest: false, role: "viewer" })
    expect((await listWorkspaceRoster(ORG, WORKSPACE))[0]).toMatchObject({
      guest: false,
      membership: { rosterOrgRole: null },
    })
  })

  it("does not demote an existing org role to `member`", async () => {
    // The roster reports THAT somebody is in the org, not with which role.
    // Writing `member` over an owner is a demotion nobody asked for.
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "owner", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "member", orgMember: true }],
      now: 2,
    })
    expect((await getOrgMembership(ORG, "usr_ada"))?.role).toBe("owner")
  })

  it("drops somebody the roster no longer lists, and only in that workspace", async () => {
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "member", orgMember: true },
        { userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: false },
      ],
      now: 1,
    })
    await replaceWorkspaceRoster({
      workspaceId: "proj_2",
      orgId: ORG,
      members: [{ userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: false }],
      now: 1,
    })

    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "member", orgMember: true }],
      now: 2,
    })

    expect(await listWorkspaceRoster(ORG, WORKSPACE)).toHaveLength(1)
    // The other workspace was never mentioned, so it was not touched.
    expect(await listWorkspaceRoster(ORG, "proj_2")).toHaveLength(1)
  })

  it("keeps a person's email and creation time across a roster refresh", async () => {
    // The roster carries a display name and nothing else; overwriting the rest
    // of the person with blanks would lose what sign-in learned.
    await upsertUser({
      id: "usr_ada",
      displayName: "Ada",
      email: "ada@example.dev",
      createdAt: 5,
      updatedAt: 5,
    })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada Lovelace", role: "member", orgMember: true },
      ],
      now: 9,
    })

    const user = await getUser("usr_ada")
    expect(user).toMatchObject({
      displayName: "Ada Lovelace",
      email: "ada@example.dev",
      createdAt: 5,
    })
  })

  it("keeps the same workspace id in two orgs as two rosters (F25)", async () => {
    // The server keys a workspace by (org, id); its id is the creator's local
    // project id, so another org can hold the same one with other people.
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true }],
      now: 1,
    })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: "org_other",
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "viewer", orgMember: false },
        { userId: "usr_cyd", displayName: "Cyd", role: "member", orgMember: true },
      ],
      now: 2,
    })

    expect(
      (await listWorkspaceRoster(ORG, WORKSPACE)).map((entry) => entry.membership.role)
    ).toEqual(["maintainer"])
    expect(
      (await listWorkspaceRoster("org_other", WORKSPACE)).map((entry) => entry.user?.displayName)
    ).toEqual(["Ada", "Cyd"])
    expect((await getWorkspaceMembership(ORG, WORKSPACE, "usr_ada"))?.role).toBe("maintainer")
    expect((await getWorkspaceMembership("org_other", WORKSPACE, "usr_ada"))?.role).toBe("viewer")
    expect(
      await resolveWorkspaceAccessFor({ userId: "usr_ada", orgId: ORG, workspaceId: WORKSPACE })
    ).toMatchObject({ role: "maintainer" })

    // Refreshing one org's roster does not touch the other org's.
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: "org_other",
      members: [],
      now: 3,
    })
    expect(await listWorkspaceRoster(ORG, WORKSPACE)).toHaveLength(1)
  })

  it("replaces a seat stored under another key shape instead of showing it twice (F25)", async () => {
    // A row whose stored key is not the one its fields derive (written before
    // the key carried the org) is in scope and is rewritten, not duplicated.
    await getDb().workspaceMemberships.put({
      id: `${WORKSPACE}:usr_ada`,
      workspaceId: WORKSPACE,
      orgId: ORG,
      userId: "usr_ada",
      role: "member",
      createdAt: 1,
      updatedAt: 1,
    })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_ada", displayName: "Ada", role: "maintainer", orgMember: true }],
      now: 2,
    })
    const rows = await listWorkspaceMembers(ORG, WORKSPACE)
    expect(rows.map((row) => [row.id, row.role])).toEqual([
      [`${ORG}:${WORKSPACE}:usr_ada`, "maintainer"],
    ])
  })

  it("forgets one workspace's roster, or every roster the directory stopped listing (F35)", async () => {
    const member = { displayName: "Ada", role: "member" as const, orgMember: true }
    for (const workspaceId of ["proj_1", "proj_2", "proj_3"]) {
      await replaceWorkspaceRoster({
        workspaceId,
        orgId: ORG,
        members: [{ userId: "usr_ada", ...member }],
        now: 1,
      })
    }
    await replaceWorkspaceRoster({
      workspaceId: "proj_2",
      orgId: "org_other",
      members: [{ userId: "usr_ada", ...member }],
      now: 1,
    })

    await removeWorkspaceRoster(ORG, "proj_1")
    expect(await listWorkspaceRoster(ORG, "proj_1")).toEqual([])
    expect(await listWorkspaceRoster(ORG, "proj_2")).toHaveLength(1)

    await pruneWorkspaceRosters({ orgId: ORG, listed: new Set(["proj_3"]) })
    expect(await listWorkspaceRoster(ORG, "proj_2")).toEqual([])
    expect(await listWorkspaceRoster(ORG, "proj_3")).toHaveLength(1)
    // Another org's same-id workspace is not in this directory's scope.
    expect(await listWorkspaceRoster("org_other", "proj_2")).toHaveLength(1)
  })

  it("removes from the database it read, though another profile opens in between", async () => {
    const seat = {
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "member" as const, orgMember: true },
      ],
      now: 1,
    }
    activateAccountDatabase("acct_other")
    await replaceWorkspaceRoster(seat)
    activateAccountDatabase("acct_first")
    await replaceWorkspaceRoster(seat)

    const proto = Object.getPrototypeOf(getDb().workspaceMemberships.toCollection())
    const read = proto.primaryKeys
    const spy = jest.spyOn(proto, "primaryKeys").mockImplementationOnce(function (this: unknown) {
      return read.call(this).then((keys: unknown) => {
        activateAccountDatabase("acct_other")
        return keys
      })
    })
    await removeWorkspaceRoster(ORG, WORKSPACE).catch(() => undefined)
    spy.mockRestore()
    expect(await listWorkspaceRoster(ORG, WORKSPACE)).toHaveLength(1)
    await getDb().delete()
    clearAccountDatabaseSelection()
  })

  it("leaves the caller's own seats to memberships/me when pruning by the directory (F35)", async () => {
    await replaceWorkspaceRoster({
      workspaceId: "proj_gone",
      orgId: ORG,
      members: [
        { userId: "usr_ada", displayName: "Ada", role: "member", orgMember: true },
        { userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: true },
      ],
      now: 1,
    })

    await pruneWorkspaceRosters({ orgId: ORG, listed: new Set(), exceptUserId: "usr_ada" })
    const left = await listWorkspaceRoster(ORG, "proj_gone")
    expect(left.map((entry) => entry.membership.userId)).toEqual(["usr_ada"])
  })

  it("forgets a whole org's membership projection and nothing else (F35)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "member", now: 1 })
    await putOrgMembership({ orgId: "org_other", userId: "usr_ada", role: "member", now: 1 })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: ORG,
      members: [{ userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: true }],
      now: 1,
    })
    await replaceWorkspaceRoster({
      workspaceId: WORKSPACE,
      orgId: "org_other",
      members: [{ userId: "usr_bob", displayName: "Bob", role: "viewer", orgMember: false }],
      now: 1,
    })

    await removeOrgMembershipProjection(ORG)

    expect(await listOrgMembers(ORG)).toEqual([])
    expect(await listWorkspaceRoster(ORG, WORKSPACE)).toEqual([])
    expect(await getOrgMembership("org_other", "usr_ada")).toBeDefined()
    expect(await listWorkspaceRoster("org_other", WORKSPACE)).toHaveLength(1)
  })

  it("writes only changed seats and clears a previous expiry when renewed indefinitely", async () => {
    const me = {
      userId: "usr_ada",
      orgId: ORG,
      orgRole: "admin",
      workspaces: [
        { workspaceId: "one", role: "member", expiresAt: 5000 },
        { workspaceId: "two", role: "viewer" },
      ],
    } as const
    await replaceUserMemberships(me, 10)
    await replaceUserMemberships(
      { ...me, workspaces: [{ workspaceId: "one", role: "member" }, me.workspaces[1]] },
      20
    )
    expect(await getOrgMembership(ORG, me.userId)).toMatchObject({ role: "admin", updatedAt: 10 })
    expect(await getWorkspaceMembership(ORG, "two", me.userId)).toMatchObject({ updatedAt: 10 })
    const updated = await getWorkspaceMembership(ORG, "one", me.userId)
    expect(updated).toMatchObject({ createdAt: 10, updatedAt: 20 })
    expect(updated?.expiresAt).toBeUndefined()
  })

  it("keeps exactly the listed seats for one person, deleting by the stored key", async () => {
    await putWorkspaceMembership({
      workspaceId: "proj_1",
      orgId: ORG,
      userId: "usr_ada",
      role: "member",
    })
    await putWorkspaceMembership({
      workspaceId: "proj_2",
      orgId: ORG,
      userId: "usr_ada",
      role: "member",
    })
    await putWorkspaceMembership({
      workspaceId: "proj_2",
      orgId: "org_other",
      userId: "usr_ada",
      role: "member",
    })

    await replaceUserMemberships(
      { userId: "usr_ada", orgId: ORG, workspaces: [{ workspaceId: "proj_2", role: "member" }] },
      1000
    )

    expect((await listWorkspacesForUser("usr_ada", ORG)).map((row) => row.workspaceId)).toEqual([
      "proj_2",
    ])
    expect(await listWorkspacesForUser("usr_ada", "org_other")).toHaveLength(1)
  })

  it("is empty for a workspace nobody was recruited into", async () => {
    expect(await listWorkspaceRoster(ORG, "proj_empty")).toEqual([])
  })
})

describe("what a roster read and write touch", () => {
  const ORG = "org_touch"
  const seat = (workspaceId: string, userId: string, extra: object = {}) =>
    putWorkspaceMembership({ workspaceId, orgId: ORG, userId, role: "member", ...extra })

  it("reads the org roles of the people in the workspace, not of the whole org (K01)", async () => {
    await putOrgMembership({ orgId: ORG, userId: "usr_ada", role: "admin" })
    for (let i = 0; i < 20; i++) {
      await putOrgMembership({ orgId: ORG, userId: `usr_other${i}`, role: "member" })
    }
    await seat("w", "usr_ada")
    await seat("w", "usr_guest")
    const read: string[] = []
    // The hook also runs for a key nobody holds.
    const onRead = (row: { userId: string } | undefined) => {
      if (row) read.push(row.userId)
      return row
    }
    getDb().orgMemberships.hook("reading", onRead)
    try {
      const roster = await listWorkspaceRoster(ORG, "w")
      expect(roster.map((entry) => [entry.membership.userId, entry.guest])).toEqual([
        ["usr_ada", false],
        ["usr_guest", true],
      ])
    } finally {
      getDb().orgMemberships.hook("reading").unsubscribe(onRead)
    }
    expect(read).toEqual(["usr_ada"])
  })

  it("applies overlapping rosters in order and leaves unchanged rows alone (K03)", async () => {
    const member = (userId: string, displayName: string, orgMember = true) => ({
      userId,
      displayName,
      role: "member" as const,
      orgMember,
      orgRole: orgMember ? ("member" as const) : undefined,
    })
    const rosters = [
      { workspaceId: "a", members: [member("u1", "Old"), member("u2", "Two")] },
      { workspaceId: "b", members: [member("u1", "New", false)] },
    ]
    await replaceWorkspaceRosters({ orgId: ORG, rosters, now: 10 })
    // The last answer about a person in two rosters wins, for name and org role.
    expect((await getDb().users.get("u1"))?.displayName).toBe("New")
    expect(await getOrgMembership(ORG, "u1")).toBeUndefined()

    await replaceWorkspaceRosters({ orgId: ORG, rosters: [rosters[1]!], now: 20 })
    expect((await getWorkspaceMembership(ORG, "b", "u1"))?.updatedAt).toBe(10)
    await replaceWorkspaceRosters({
      orgId: ORG,
      rosters: [{ workspaceId: "a", members: [member("u2", "Two")] }],
      now: 30,
    })
    expect(await getWorkspaceMembership(ORG, "a", "u1")).toBeUndefined()
    expect((await getWorkspaceMembership(ORG, "a", "u2"))?.updatedAt).toBe(10)
  })

  it("prunes only workspaces the directory dropped, keeping the caller's own seat", async () => {
    await seat("kept", "u1")
    await seat("gone", "u1")
    await seat("gone", "me")
    await pruneWorkspaceRosters({ orgId: ORG, listed: new Set(["kept"]), exceptUserId: "me" })
    const left = await getDb().workspaceMemberships.toArray()
    expect(left.map((row) => `${row.workspaceId}:${row.userId}`).sort()).toEqual([
      "gone:me",
      "kept:u1",
    ])
  })

  it("does not call somebody a guest over a seat that ran out (R03)", async () => {
    await seat("w", "usr_past", { expiresAt: 100 })
    expect(await resolvePersonStanding("usr_past", 99)).toBe("guest")
    expect(await resolvePersonStanding("usr_past", 100)).toBe("unaffiliated")
  })
})
