/** @jest-environment jsdom */

import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { listCollabIssues } from "@/lib/db/collab-issue-mirror"
import { listWorkspaceRoster, resolvePersonStanding } from "@/lib/db/identity"
import { listCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import { listCollabPlans } from "@/lib/db/collab-plan-mirror"
import { listCollabRuns } from "@/lib/db/collab-run-mirror"
import { saveCollabConnection, forgetCollabConnection } from "./connection"
import { forgetMirrorPullState } from "./mirror-pull"
import { refreshCollabPlane, refreshCollabPlaneQuietly } from "./refresh"
import { readActiveAccessToken } from "@/lib/logto/app-session"

// Every case below injects `accessToken`; this one seam is for the default,
// which must read a token that is good NOW (refreshing if it has to) rather
// than whatever the keyring happens to hold.
jest.mock("@/lib/logto/app-session", () => ({ readActiveAccessToken: jest.fn() }))
const readToken = readActiveAccessToken as jest.Mock

const dbFixture = createDbTestFixture()

const ACCOUNT = "acct_a"
const ORG = "org_acme"
const ADA = "usr_ada"

// The profile these cases refresh is the one this runtime serves.
const servedAccount = process.env.COGNIA_LOCAL_ACCOUNT_ID
beforeAll(() => {
  process.env.COGNIA_LOCAL_ACCOUNT_ID = ACCOUNT
})
afterAll(() => {
  if (servedAccount === undefined) delete process.env.COGNIA_LOCAL_ACCOUNT_ID
  else process.env.COGNIA_LOCAL_ACCOUNT_ID = servedAccount
})

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  const db = getDb()
  await Promise.all([
    db.collabIssues.clear(),
    db.collabOrgWorkspaces.clear(),
    db.collabPlans.clear(),
    db.collabRuns.clear(),
    db.orgMemberships.clear(),
    db.workspaceMemberships.clear(),
    db.users.clear(),
  ])
  forgetCollabConnection(ACCOUNT)
})
afterAll(dbFixture.dispose)

/** A binding registry that answers without a database. */
function registryReturning(binding: unknown) {
  return { get: async () => binding } as never
}

interface Routes {
  memberships?: unknown
  issues?: unknown[]
  workspaces?: unknown[]
  /** Keyed by workspace id. A missing entry answers 403, like a revoked seat. */
  rosters?: Record<string, unknown[]>
  /** Keyed by workspace id: answer the roster with this status instead. */
  rosterStatus?: Record<string, number>
  /** Answer the grant exchange with this status instead of a grant. */
  grantStatus?: number
  /** The body that goes with `grantStatus`. */
  grantBody?: unknown
  plans?: unknown[]
  runs?: unknown[]
}

/** jsdom's `Response` has no static `json`, so build the body by hand. */
function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

function fetchReturning(routes: Routes) {
  const calls: string[] = []
  const impl = async (input: string): Promise<Response> => {
    calls.push(input)
    if (input.endsWith("/grants")) {
      if (routes.grantStatus)
        return new Response(JSON.stringify(routes.grantBody ?? {}), { status: routes.grantStatus })
      return jsonResponse({
        grant: "g",
        userId: ADA,
        orgId: ORG,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })
    }
    if (input.includes("/memberships/me")) {
      return jsonResponse(routes.memberships ?? { userId: ADA, orgId: ORG, workspaces: [] })
    }
    const roster = input.match(/\/workspaces\/([^/]+)\/members$/)
    if (roster) {
      const status = routes.rosterStatus?.[roster[1]!]
      if (status) return new Response("{}", { status })
      const members = routes.rosters?.[roster[1]!]
      if (!members) return new Response("{}", { status: 403 })
      return jsonResponse(members)
    }
    if (input.endsWith("/workspaces")) {
      return jsonResponse(routes.workspaces ?? [])
    }
    if (input.includes("/plans")) return jsonResponse(routes.plans ?? [])
    if (input.includes("/runs")) return jsonResponse(routes.runs ?? [])
    return jsonResponse(routes.issues ?? [])
  }
  return { calls, impl }
}

function deps(routes: Routes, binding: unknown = { localAccountId: ACCOUNT, orgId: ORG }) {
  const { calls, impl } = fetchReturning(routes)
  return {
    calls,
    options: {
      localAccountId: ACCOUNT,
      registry: registryReturning(binding),
      fetchImpl: impl,
      accessToken: async () => "logto-token",
      now: () => 1_000,
    },
  }
}

describe("refreshCollabPlane — the states that are not errors", () => {
  it("skips a profile with no collaboration server", async () => {
    const { options, calls } = deps({})
    expect(await refreshCollabPlane(options)).toEqual({
      status: "skipped",
      reason: "not-configured",
    })
    // And asks nothing. A profile that is not set up must not hit the network.
    expect(calls).toEqual([])
  })

  it("skips a profile nobody has signed in on", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { options } = deps({}, null)
    expect(await refreshCollabPlane(options)).toEqual({
      status: "skipped",
      reason: "not-signed-in",
    })
  })

  it("skips a person whose binding names no org", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { options } = deps({}, { localAccountId: ACCOUNT })
    expect(await refreshCollabPlane(options)).toEqual({ status: "skipped", reason: "no-org" })
  })
})

describe("refreshCollabPlane — a configured, signed-in profile", () => {
  beforeEach(() => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
  })

  it("fills both the membership projection and the issue mirror", async () => {
    const { options } = deps({
      memberships: {
        userId: ADA,
        orgId: ORG,
        orgRole: "member",
        workspaces: [{ workspaceId: "proj-1", role: "maintainer" }],
      },
      issues: [
        {
          id: "iss_1",
          orgId: ORG,
          workspaceId: "proj-1",
          issueProjectId: "cont-1",
          title: "Ship it",
          status: "todo",
          priority: "medium",
          boardOrder: 1,
          createdBy: { kind: "human", id: ADA },
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    })

    const result = await refreshCollabPlane(options)
    expect(result).toMatchObject({
      status: "refreshed",
      orgId: ORG,
      userId: ADA,
      issues: 1,
      workspaces: 1,
      orgMember: true,
    })
    expect(await listCollabIssues({ orgId: ORG })).toHaveLength(1)
    expect(await resolvePersonStanding(ADA)).toBe("org-member")
  })

  /**
   * The whole point of ADR-0149 §4, and the thing Batch 5 could describe but
   * nothing could reach: workspace membership without org membership.
   */
  it("lands a guest", async () => {
    const { options } = deps({
      memberships: {
        userId: ADA,
        orgId: ORG,
        workspaces: [{ workspaceId: "proj-1", role: "viewer" }],
      },
    })

    await refreshCollabPlane(options)
    expect(await resolvePersonStanding(ADA)).toBe("guest")
  })

  it("stops calling somebody an org member once the server stops saying so", async () => {
    const member = deps({
      memberships: { userId: ADA, orgId: ORG, orgRole: "member", workspaces: [] },
    })
    await refreshCollabPlane(member.options)
    expect(await resolvePersonStanding(ADA)).toBe("org-member")

    // Removed from the org, kept in a workspace. A stale membership row would
    // keep reading as "org-member" forever.
    const guest = deps({
      memberships: {
        userId: ADA,
        orgId: ORG,
        workspaces: [{ workspaceId: "proj-1", role: "viewer" }],
      },
    })
    await refreshCollabPlane(guest.options)
    expect(await resolvePersonStanding(ADA)).toBe("guest")
  })

  it("keeps the caller's unchanged seats and role intact when only issues change", async () => {
    const { options } = deps({
      memberships: {
        userId: ADA,
        orgId: ORG,
        orgRole: "member",
        workspaces: [
          { workspaceId: "proj-1", role: "member" },
          { workspaceId: "proj-2", role: "viewer", expiresAt: 88888 },
        ],
      },
    })
    await refreshCollabPlane({ ...options, legs: ["issues"] })
    await refreshCollabPlane({ ...options, legs: ["issues"], now: () => 9_000 })
    const db = getDb()
    expect((await db.orgMemberships.toArray()).map((row) => row.updatedAt)).toEqual([1000])
    expect((await db.workspaceMemberships.toArray()).map((row) => row.updatedAt)).toEqual([
      1000, 1000,
    ])
  })

  it("drops a workspace the server no longer lists", async () => {
    const before = deps({
      memberships: {
        userId: ADA,
        orgId: ORG,
        workspaces: [
          { workspaceId: "proj-1", role: "member" },
          { workspaceId: "proj-2", role: "member" },
        ],
      },
    })
    await refreshCollabPlane(before.options)

    const after = deps({
      memberships: {
        userId: ADA,
        orgId: ORG,
        workspaces: [{ workspaceId: "proj-1", role: "member" }],
      },
    })
    expect(await refreshCollabPlane(after.options)).toMatchObject({ workspaces: 1 })
    expect(await getDb().workspaceMemberships.count()).toBe(1)
  })

  it("refuses an answer about a different org rather than filing it here", async () => {
    const { options } = deps({
      memberships: { userId: ADA, orgId: "org_somewhere_else", workspaces: [] },
    })
    await expect(refreshCollabPlane(options)).rejects.toThrow(/answered for/)
  })

  it("pulls memberships before issues", async () => {
    // Who you are decides what you may see of the board, so refreshing the
    // rows before the standing that explains them shows a wrong badge.
    const { options, calls } = deps({ memberships: { userId: ADA, orgId: ORG, workspaces: [] } })
    await refreshCollabPlane(options)
    const membershipCall = calls.findIndex((url) => url.includes("/memberships/me"))
    const issuesCall = calls.findIndex((url) => url.includes("/issues"))
    expect(membershipCall).toBeGreaterThanOrEqual(0)
    expect(issuesCall).toBeGreaterThan(membershipCall)
  })
})

describe("refreshCollabPlaneQuietly", () => {
  it("retains independent roster outcomes when an issue read also fails", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { options } = deps({
      workspaces: ["first", "second"].map((id) => ({
        id,
        orgId: ORG,
        name: id,
        createdAt: 1,
        updatedAt: 1,
      })),
      rosters: { first: [] },
      rosterStatus: { second: 503 },
    })
    const result = await refreshCollabPlaneQuietly({
      ...options,
      fetchImpl: (url) =>
        url.includes("/issues")
          ? Promise.resolve(new Response("{}", { status: 503 }))
          : options.fetchImpl(url),
    })
    expect(result).toMatchObject({
      status: "partial",
      rosters: { updated: ["first"], failed: ["second"] },
      failedLegs: ["workspaces", "issues"],
    })
  })
  it("swallows a failure so a boot path is never blocked by it", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const options = {
      localAccountId: ACCOUNT,
      registry: registryReturning({ localAccountId: ACCOUNT, orgId: ORG }) as never,
      fetchImpl: async () => {
        throw new Error("network down")
      },
      accessToken: async () => "logto-token",
    }
    expect(await refreshCollabPlaneQuietly(options)).toBeNull()
  })
})

describe("refreshCollabPlane — workspaces and their rosters", () => {
  beforeEach(() => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
  })

  function workspaceRoutes(rosters: Record<string, unknown[]>): Routes {
    return {
      memberships: {
        userId: ADA,
        orgId: ORG,
        orgRole: "member",
        workspaces: [{ workspaceId: "proj-1", role: "member" }],
      },
      workspaces: [{ id: "proj-1", orgId: ORG, name: "Mercury", createdAt: 1, updatedAt: 2 }],
      rosters,
    }
  }

  it("refreshes only the requested roster after a seat edit and leaves the directory intact", async () => {
    const full = deps(workspaceRoutes({ "proj-1": [] }))
    await refreshCollabPlane(full.options)
    const { options, calls } = deps(
      workspaceRoutes({
        "proj-1": [
          {
            userId: "usr_cleo",
            displayName: "Cleo",
            role: "viewer",
            orgMember: true,
            orgRole: "admin",
          },
        ],
      })
    )
    const result = await refreshCollabPlane({
      ...options,
      legs: ["workspaces"],
      rosterWorkspaceIds: ["proj-1"],
    })
    expect(result).toMatchObject({
      status: "refreshed",
      rosters: { updated: ["proj-1"], failed: [], targeted: true },
    })
    expect(await listCollabWorkspaces(ORG)).toHaveLength(1)
    expect(
      calls.some(
        (url) => url.endsWith("/workspaces") || url.includes("/issues") || url.includes("/plans")
      )
    ).toBe(false)
    expect(calls.some((url) => url.endsWith("/proj-1/members"))).toBe(true)
    expect((await getDb().orgMemberships.where("userId").equals("usr_cleo").first())?.role).toBe(
      "admin"
    )
  })

  it("mirrors the name a guest has no other way to learn", async () => {
    // Somebody invited into a workspace they did not create holds no local
    // `projects` row for it, so without this they see an opaque id.
    const { options } = deps(workspaceRoutes({ "proj-1": [] }))
    await refreshCollabPlane(options)
    expect((await listCollabWorkspaces(ORG)).map((row) => row.name)).toEqual(["Mercury"])
  })

  it("fills a roster that shows more than the caller", async () => {
    // `memberships/me` reports only the caller, so without the roster the
    // projection knows exactly one person per workspace — not a roster.
    const { options } = deps(
      workspaceRoutes({
        "proj-1": [
          { userId: ADA, displayName: "Ada", role: "member", orgMember: true },
          { userId: "usr_cleo", displayName: "Cleo", role: "viewer", orgMember: false },
        ],
      })
    )
    const result = await refreshCollabPlane(options)
    expect(result).toMatchObject({ members: 2 })

    const roster = await listWorkspaceRoster(ORG, "proj-1")
    expect(roster.map((entry) => [entry.user?.displayName, entry.guest])).toEqual([
      ["Ada", false],
      ["Cleo", true],
    ])
  })

  it("drops somebody the roster no longer lists", async () => {
    const before = deps(
      workspaceRoutes({
        "proj-1": [
          { userId: ADA, displayName: "Ada", role: "member", orgMember: true },
          { userId: "usr_cleo", displayName: "Cleo", role: "viewer", orgMember: false },
        ],
      })
    )
    await refreshCollabPlane(before.options)

    const after = deps(
      workspaceRoutes({
        "proj-1": [{ userId: ADA, displayName: "Ada", role: "member", orgMember: true }],
      })
    )
    await refreshCollabPlane(after.options)
    expect(await listWorkspaceRoster(ORG, "proj-1")).toHaveLength(1)
  })

  it("keeps a workspace and its roster when the roster read merely fails", async () => {
    // Offline or a 5xx says nothing about who is in it. Emptying a roster
    // because a request failed is the worse answer.
    const seeded = deps(
      workspaceRoutes({
        "proj-1": [{ userId: ADA, displayName: "Ada", role: "member", orgMember: true }],
      })
    )
    await refreshCollabPlane(seeded.options)

    const failing = deps({ ...workspaceRoutes({}), rosterStatus: { "proj-1": 503 } })
    const result = await refreshCollabPlane(failing.options)
    expect(result).toMatchObject({ status: "partial", members: 0, rosters: { failed: ["proj-1"] } })
    expect(await listCollabWorkspaces(ORG)).toHaveLength(1)
    expect(await listWorkspaceRoster(ORG, "proj-1")).toHaveLength(1)
  })

  it.each([403, 404])(
    "drops a workspace and its roster when the roster read is refused with %s (F35)",
    async (status) => {
      // Read access went between the listing and the roster call, and the
      // server said so: the newer answer wins.
      const seeded = deps(
        workspaceRoutes({
          "proj-1": [
            { userId: ADA, displayName: "Ada", role: "member", orgMember: true },
            { userId: "usr_cleo", displayName: "Cleo", role: "viewer", orgMember: false },
          ],
        })
      )
      await refreshCollabPlane(seeded.options)
      expect(await listWorkspaceRoster(ORG, "proj-1")).toHaveLength(2)

      const refused = deps({ ...workspaceRoutes({}), rosterStatus: { "proj-1": status } })
      await refreshCollabPlane(refused.options)
      expect(await listCollabWorkspaces(ORG)).toEqual([])
      expect(await listWorkspaceRoster(ORG, "proj-1")).toEqual([])
    }
  )

  it("drops the roster of a workspace the directory no longer lists (F35)", async () => {
    const seeded = deps({
      ...workspaceRoutes({
        "proj-1": [{ userId: ADA, displayName: "Ada", role: "member", orgMember: true }],
        "proj-2": [{ userId: "usr_cleo", displayName: "Cleo", role: "viewer", orgMember: false }],
      }),
      workspaces: [
        { id: "proj-1", orgId: ORG, name: "Mercury", createdAt: 1, updatedAt: 2 },
        { id: "proj-2", orgId: ORG, name: "Venus", createdAt: 1, updatedAt: 2 },
      ],
    })
    await refreshCollabPlane(seeded.options)
    expect(await listWorkspaceRoster(ORG, "proj-2")).toHaveLength(1)

    // proj-2 vanished from the directory; nobody fetches its roster any more.
    const after = deps(
      workspaceRoutes({
        "proj-1": [{ userId: ADA, displayName: "Ada", role: "member", orgMember: true }],
      })
    )
    await refreshCollabPlane(after.options)
    expect((await listCollabWorkspaces(ORG)).map((row) => row.id)).toEqual(["proj-1"])
    expect(await listWorkspaceRoster(ORG, "proj-2")).toEqual([])
    expect(await listWorkspaceRoster(ORG, "proj-1")).toHaveLength(1)
  })
})

describe("refreshCollabPlane — an org that refuses this person (F35)", () => {
  beforeEach(() => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
  })

  const seededRoutes: Routes = {
    memberships: {
      userId: ADA,
      orgId: ORG,
      orgRole: "member",
      workspaces: [{ workspaceId: "proj-1", role: "member" }],
    },
    workspaces: [{ id: "proj-1", orgId: ORG, name: "Mercury", createdAt: 1, updatedAt: 2 }],
    rosters: { "proj-1": [{ userId: ADA, displayName: "Ada", role: "member", orgMember: true }] },
    plans: [
      {
        id: "plan_1",
        orgId: ORG,
        workspaceId: "proj-1",
        title: "Plan",
        status: "draft",
        totalSteps: 0,
        completedSteps: 0,
        createdBy: { kind: "human", id: ADA },
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }

  it("clears everything mirrored for the org when the grant is refused", async () => {
    await refreshCollabPlane(deps(seededRoutes).options)
    expect(await listCollabWorkspaces(ORG)).toHaveLength(1)

    await expect(
      refreshCollabPlane(deps({ ...seededRoutes, grantStatus: 403 }).options)
    ).rejects.toMatchObject({ status: 403 })
    expect(await listCollabWorkspaces(ORG)).toEqual([])
    expect(await listWorkspaceRoster(ORG, "proj-1")).toEqual([])
    expect(await listCollabPlans({ orgId: ORG })).toEqual([])
    expect(await resolvePersonStanding(ADA)).toBe("unaffiliated")
  })

  it("drops the org's shared conversations with it, and no one else's (C06)", async () => {
    const endpoint = "https://collab.example"
    const seed = async (localId: string, orgId: string, at?: string) => {
      const sharedId = `remote_${localId}`
      await getDb().sessions.put({
        id: localId,
        title: localId,
        kind: "direct",
        createdAt: 1,
        updatedAt: 1,
        ...(orgId
          ? {
              collaboration: {
                ...(at ? { endpoint: at } : {}),
                orgId,
                workspaceId: "proj-1",
                sessionId: sharedId,
                policyRevision: 1,
                syncCursor: 1,
              },
            }
          : {}),
      })
      await getDb().messages.put({
        id: `message_${localId}`,
        sessionId: localId,
        role: "user",
        parts: [{ type: "text", text: "private" }],
        createdAt: 1,
      })
      await getDb().collabChatSyncStates.put({
        sessionId: JSON.stringify([at ?? "", orgId, sharedId]),
        orgId,
        lastSequence: 1,
        policyRevision: 1,
        connected: false,
        updatedAt: 1,
      })
    }
    await seed("revoked", ORG, endpoint)
    await seed("other-org", "org_other", endpoint)
    await seed("other-server", ORG, "https://elsewhere.example")
    await seed("private", "")
    // Cached without ever being projected.
    const cached = JSON.stringify([endpoint, ORG, "remote_cached"])
    await getDb().collabChatSyncStates.put({
      sessionId: cached,
      orgId: ORG,
      lastSequence: 0,
      policyRevision: 1,
      connected: false,
      updatedAt: 1,
    })

    await expect(
      refreshCollabPlane(deps({ ...seededRoutes, grantStatus: 503 }).options)
    ).rejects.toMatchObject({ status: 503 })
    expect(await getDb().sessions.count()).toBe(4)

    // Suspension keeps membership and data; only the directory mirror goes.
    await expect(
      refreshCollabPlane(
        deps({
          ...seededRoutes,
          grantStatus: 403,
          grantBody: { error: "org_suspended", code: "org_suspended" },
        }).options
      )
    ).rejects.toMatchObject({ status: 403, isOrgSuspended: true })
    expect(await getDb().sessions.count()).toBe(4)
    expect(await getDb().collabChatSyncStates.count()).toBe(5)

    await expect(
      refreshCollabPlane(deps({ ...seededRoutes, grantStatus: 403 }).options)
    ).rejects.toMatchObject({ status: 403 })
    const kept = ["other-org", "other-server", "private"]
    expect((await getDb().sessions.toCollection().primaryKeys()).sort()).toEqual(kept)
    expect((await getDb().messages.toCollection().primaryKeys()).sort()).toEqual(
      kept.map((id) => `message_${id}`)
    )
    expect(await getDb().collabChatSyncStates.count()).toBe(3)
    expect(await getDb().collabChatSyncStates.get(cached)).toBeUndefined()
  })

  it("keeps the mirror when the grant exchange merely fails", async () => {
    await refreshCollabPlane(deps(seededRoutes).options)

    await expect(
      refreshCollabPlane(deps({ ...seededRoutes, grantStatus: 503 }).options)
    ).rejects.toMatchObject({ status: 503 })
    expect(await listCollabWorkspaces(ORG)).toHaveLength(1)
    expect(await listWorkspaceRoster(ORG, "proj-1")).toHaveLength(1)
    expect(await listCollabPlans({ orgId: ORG })).toHaveLength(1)
  })
})

describe("refreshCollabPlane — plans and runs (Batch 7c)", () => {
  it("mirrors plan headers and runs, and reports what it stored", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { options, calls } = deps({
      memberships: {
        userId: ADA,
        orgId: ORG,
        orgRole: "member",
        workspaces: [{ workspaceId: "proj-1", role: "member" }],
      },
      plans: [
        {
          id: "plan_1",
          orgId: ORG,
          workspaceId: "proj-1",
          title: "Migrate the store",
          status: "executing",
          totalSteps: 3,
          completedSteps: 1,
          createdBy: { kind: "human", id: ADA },
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      runs: [
        {
          id: "run_1",
          orgId: ORG,
          workspaceId: "proj-1",
          issueId: "iss_1",
          title: "Fix the flake",
          kind: "agent-task",
          status: "running",
          startedBy: { kind: "human", id: ADA },
          startedAt: 5,
          updatedAt: 5,
          artifacts: [{ label: "PR #12", href: "https://example.com/pr/12" }],
        },
      ],
    })

    const result = await refreshCollabPlane(options)
    expect(result).toMatchObject({ status: "refreshed", plans: 1, runs: 1 })

    // One listing each — NOT one request per plan for its steps.
    expect(calls.filter((url) => url.includes("/plans")).length).toBe(1)
    expect(calls.filter((url) => url.includes("/runs")).length).toBe(1)

    const [plan] = await listCollabPlans({ orgId: ORG })
    expect(plan).toMatchObject({ id: "plan_1", totalSteps: 3, completedSteps: 1, fetchedAt: 1_000 })
    // Headers only: a step list nothing renders is not worth a request per plan.
    expect(plan).not.toHaveProperty("steps")

    const [run] = await listCollabRuns({ orgId: ORG })
    expect(run).toMatchObject({ id: "run_1", kind: "agent-task", status: "running" })
    expect(run?.artifacts).toEqual([{ label: "PR #12", href: "https://example.com/pr/12" }])
  })

  it("files nothing another org's server answered with", async () => {
    // Same defence the issue pull takes: a wrong answer must not be stored
    // under the org that was asked.
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { options } = deps({
      memberships: { userId: ADA, orgId: ORG, orgRole: "member", workspaces: [] },
      plans: [
        {
          id: "plan_elsewhere",
          orgId: "org_somewhere_else",
          workspaceId: "proj-9",
          title: "Not ours",
          status: "draft",
          totalSteps: 0,
          completedSteps: 0,
          createdBy: { kind: "human", id: ADA },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    expect(await refreshCollabPlane(options)).toMatchObject({ plans: 0 })
    expect(await listCollabPlans()).toEqual([])
  })

  it("defaults a run with no artifacts key to an empty list", async () => {
    // The wire field is `#[serde(default)]`; an undefined array here would
    // break every `.map` the panel does.
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { options } = deps({
      memberships: { userId: ADA, orgId: ORG, orgRole: "member", workspaces: [] },
      runs: [
        {
          id: "run_bare",
          orgId: ORG,
          workspaceId: "proj-1",
          title: "Ad-hoc sweep",
          kind: "agent-task",
          status: "queued",
          startedBy: { kind: "human", id: ADA },
          startedAt: 5,
          updatedAt: 5,
        },
      ],
    })

    await refreshCollabPlane(options)
    const [run] = await listCollabRuns({ orgId: ORG })
    expect(run?.artifacts).toEqual([])
    expect(run?.issueId).toBeUndefined()
  })
})

describe("the default token source", () => {
  it("reads an active (refreshed) token for the profile, never the raw keyring blob", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    readToken.mockResolvedValue("fresh-token")
    const { calls, impl } = fetchReturning({})
    const result = await refreshCollabPlane({
      localAccountId: ACCOUNT,
      registry: registryReturning({ localAccountId: ACCOUNT, orgId: ORG }),
      fetchImpl: impl,
      now: () => 1_000,
    })
    expect(result.status).toBe("refreshed")
    expect(readToken).toHaveBeenCalledWith(ACCOUNT)
    expect(calls.some((url) => url.endsWith("/grants"))).toBe(true)
  })
})

describe("the server's user id is canonical", () => {
  it("reconciles a binding that still carries a derived id BEFORE pulling anything", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { calls, impl } = fetchReturning({})
    const reconcile = jest.fn(async () => ({ changed: true }))
    const result = await refreshCollabPlane({
      localAccountId: ACCOUNT,
      registry: registryReturning({ localAccountId: ACCOUNT, orgId: ORG, userId: "usr_derived" }),
      fetchImpl: impl,
      accessToken: async () => "logto-token",
      reconcile,
      now: () => 1_000,
    })
    expect(result).toMatchObject({
      status: "refreshed",
      userId: ADA,
      reconciledFrom: "usr_derived",
    })
    expect(reconcile).toHaveBeenCalledWith(
      expect.objectContaining({
        localAccountId: ACCOUNT,
        legacyUserId: "usr_derived",
        canonicalUserId: ADA,
        orgId: ORG,
        accessToken: "logto-token",
      }),
      expect.anything()
    )
    // The grant exchange (which names the canonical id) came first, and the
    // membership pull came after the reconciliation.
    const grantIndex = calls.findIndex((url) => url.endsWith("/grants"))
    const membershipsIndex = calls.findIndex((url) => url.includes("/memberships/me"))
    expect(grantIndex).toBeGreaterThanOrEqual(0)
    expect(grantIndex).toBeLessThan(membershipsIndex)
  })

  it("leaves a binding alone when the server agrees with it", async () => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
    const { impl } = fetchReturning({})
    const reconcile = jest.fn()
    const result = await refreshCollabPlane({
      localAccountId: ACCOUNT,
      registry: registryReturning({ localAccountId: ACCOUNT, orgId: ORG, userId: ADA }),
      fetchImpl: impl,
      accessToken: async () => "logto-token",
      reconcile,
      now: () => 1_000,
    })
    expect(result).not.toHaveProperty("reconciledFrom")
    expect(reconcile).not.toHaveBeenCalled()
  })
})

describe("refreshCollabPlane — refreshing only some legs (ADR-0206)", () => {
  beforeEach(() => {
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
  })

  it("runs identity and memberships always, and only the named legs besides", async () => {
    const { calls, options } = deps({
      memberships: { userId: ADA, orgId: ORG, orgRole: "member", workspaces: [] },
    })
    const result = await refreshCollabPlane({ ...options, legs: ["activity"] })
    expect(result).toMatchObject({ status: "refreshed", legs: ["activity"], issues: 0 })
    expect(calls.some((url) => url.includes("/memberships/me"))).toBe(true)
    expect(calls.some((url) => url.includes("/plans"))).toBe(true)
    expect(calls.some((url) => url.endsWith("/workspaces"))).toBe(false)
    expect(calls.some((url) => /\/issues(\?|$)/.test(url))).toBe(false)
  })

  it("runs every leg when none are named", async () => {
    const { options } = deps({})
    const result = await refreshCollabPlane(options)
    expect(result).toMatchObject({ legs: ["workspaces", "issues", "activity"] })
  })
})

describe("access that changed while the directory could not be read", () => {
  beforeEach(() => {
    forgetMirrorPullState()
    saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" })
  })

  const workspace = (id: string) => ({ id, orgId: ORG, name: id, createdAt: 1, updatedAt: 1 })
  const issue = (id: string, workspaceId: string) => ({
    id,
    orgId: ORG,
    workspaceId,
    issueProjectId: "cont-1",
    title: id,
    status: "todo",
    priority: "medium",
    boardOrder: 1,
    createdBy: { kind: "human", id: ADA },
    createdAt: 1,
    updatedAt: 2,
  })
  const run = (id: string, workspaceId: string) => ({
    id,
    orgId: ORG,
    workspaceId,
    title: id,
    kind: "agent",
    status: "running",
    startedBy: { kind: "human", id: ADA },
    startedAt: 1,
    updatedAt: 2,
    artifacts: [],
  })
  const seats = (orgRole: string, ...ids: string[]) => ({
    userId: ADA,
    orgId: ORG,
    orgRole,
    workspaces: ids.map((workspaceId) => ({ workspaceId, role: "member" })),
  })

  /** `routes`, with the directory down and every delta empty. */
  function flaky(routes: Routes, directory: "up" | "down") {
    // The server lists only what the caller may read.
    const { orgRole, workspaces } = routes.memberships as ReturnType<typeof seats>
    const readable = (rows: unknown[] = []) =>
      (rows as { workspaceId: string }[]).filter(
        (row) => orgRole === "admin" || workspaces.some((s) => s.workspaceId === row.workspaceId)
      )
    const { options, calls } = deps({
      ...routes,
      issues: readable(routes.issues),
      runs: readable(routes.runs),
      rosters: { "proj-1": [], "proj-2": [] },
    })
    const answer = options.fetchImpl
    options.fetchImpl = async (input: string) => {
      if (directory === "down" && input.endsWith("/workspaces"))
        return new Response("{}", { status: 503 })
      if (input.includes("updatedSince=")) {
        calls.push(input)
        return jsonResponse({ items: [], delta: true })
      }
      return answer(input)
    }
    return { options, calls }
  }

  const both: Routes = {
    memberships: seats("member", "proj-1", "proj-2"),
    workspaces: [workspace("proj-1"), workspace("proj-2")],
    issues: [issue("kept", "proj-1"), issue("gone", "proj-2")],
    runs: [run("kept-run", "proj-1"), run("gone-run", "proj-2")],
  }
  const held = async () => (await listCollabIssues({ orgId: ORG })).map((row) => row.id).sort()

  it("hides a workspace at once when the seat is withdrawn", async () => {
    await refreshCollabPlane(flaky(both, "up").options)
    expect(await held()).toEqual(["gone", "kept"])

    const withdrawn = { ...both, memberships: seats("member", "proj-1") }
    await refreshCollabPlaneQuietly({
      ...flaky(withdrawn, "down").options,
      legs: ["workspaces"],
    })
    expect(await held()).toEqual(["kept"])
    expect((await listCollabRuns({ orgId: ORG })).map((row) => row.id)).toEqual(["kept-run"])
    expect((await listCollabWorkspaces(ORG)).map((row) => row.id)).toEqual(["proj-1"])
  })

  it("keeps the offline copy of what is still held, and an admin's whole org", async () => {
    await refreshCollabPlane(flaky(both, "up").options)
    await refreshCollabPlaneQuietly(flaky(both, "down").options)
    expect(await held()).toEqual(["gone", "kept"])
    const admin = { ...both, memberships: seats("admin") }
    await refreshCollabPlaneQuietly(flaky(admin, "down").options)
    expect(await held()).toEqual(["gone", "kept"])
  })

  it("reads the rows again when a retry of the directory alone finds it changed", async () => {
    const one = {
      ...both,
      memberships: seats("member", "proj-1"),
      workspaces: [workspace("proj-1")],
      issues: [issue("kept", "proj-1")],
      runs: [],
    }
    await refreshCollabPlane(flaky(one, "up").options)
    await refreshCollabPlaneQuietly(flaky(both, "down").options)
    expect(await held()).toEqual(["kept"])
    const retry = await refreshCollabPlane({ ...flaky(both, "up").options, legs: ["workspaces"] })
    expect(retry).toMatchObject({ legs: ["workspaces", "issues", "activity"] })
    expect(await held()).toEqual(["gone", "kept"])
  })

  it("leaves the row legs alone when the directory is as it was", async () => {
    await refreshCollabPlane(flaky(both, "up").options)
    const again = await refreshCollabPlane({ ...flaky(both, "up").options, legs: ["workspaces"] })
    expect(again).toMatchObject({ legs: ["workspaces"] })
  })
})

describe("a profile switched while a refresh is out (R01)", () => {
  beforeEach(() => saveCollabConnection(ACCOUNT, { baseUrl: "https://collab.example" }))
  afterEach(() => clearAccountDatabaseSelection())

  async function heldRefresh(run: () => void, routes: Routes) {
    const { options } = deps(routes)
    const answer = options.fetchImpl
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let reached!: () => void
    const waiting = new Promise<void>((resolve) => (reached = resolve))
    options.fetchImpl = async (input: string) => {
      if (input.includes("/memberships/me") || (routes.grantStatus && input.endsWith("/grants"))) {
        reached()
        await held
      }
      return answer(input)
    }
    const refresh = refreshCollabPlane(options)
    await waiting
    run()
    release()
    return refresh
  }

  const seated = {
    memberships: {
      userId: ADA,
      orgId: ORG,
      orgRole: "member",
      workspaces: [{ workspaceId: "proj-1", role: "member" }],
    },
  }

  it.each([
    ["to another profile", () => activateAccountDatabase("acct_second")],
    [
      "away and back",
      () => {
        activateAccountDatabase("acct_second")
        clearAccountDatabaseSelection()
      },
    ],
  ])("writes nothing after a switch %s", async (_name, run) => {
    await expect(heldRefresh(run, seated)).resolves.toEqual({
      status: "skipped",
      reason: "profile-changed",
    })
    expect(await getDb().workspaceMemberships.count()).toBe(0)
  })

  it("does not start for a profile that is no longer the open one", async () => {
    activateAccountDatabase("acct_second")
    const { options, calls } = deps(seated)
    await expect(refreshCollabPlane(options)).resolves.toEqual({
      status: "skipped",
      reason: "profile-changed",
    })
    expect(calls).toEqual([])
  })

  it("writes nothing once the profile points at another server", async () => {
    await expect(
      heldRefresh(() => saveCollabConnection(ACCOUNT, { baseUrl: "https://other.example" }), seated)
    ).resolves.toEqual({ status: "skipped", reason: "profile-changed" })
    expect(await getDb().workspaceMemberships.count()).toBe(0)
  })

  it("does not clear the new profile's mirror over the old one's refusal", async () => {
    await getDb().collabOrgWorkspaces.put({
      id: "w",
      orgId: ORG,
      name: "W",
      createdAt: 1,
      updatedAt: 1,
      fetchedAt: 1,
    })
    activateAccountDatabase(ACCOUNT)
    await expect(
      heldRefresh(() => clearAccountDatabaseSelection(), { grantStatus: 403 })
    ).resolves.toMatchObject({ reason: "profile-changed" })
    expect(await getDb().collabOrgWorkspaces.count()).toBe(1)
  })
})
