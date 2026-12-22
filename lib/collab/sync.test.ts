/**
 * @jest-environment jsdom
 */

import Dexie from "dexie"

import { listCollabIssues, replaceCollabIssues } from "@/lib/db/collab-issue-mirror"
import { listCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { sharedWorkspaceStateOf } from "./shared-workspaces"

import { forgetMirrorPullState } from "./mirror-pull"
import { pullCollabIssues, pullCollabWorkspaces, toMirrorRow } from "./sync"

import type { CollabClient, CollabIssue, CollabWorkspace } from "./client"

const ORG = "org_acme00000000000000000"
const ADA = "usr_aaaaaaaaaaaaaaaaaaaaaaaa"

function issue(overrides: Partial<CollabIssue> = {}): CollabIssue {
  return {
    id: "iss_1",
    orgId: ORG,
    workspaceId: "proj-1",
    issueProjectId: "cont-1",
    title: "Ship it",
    status: "todo",
    priority: "medium",
    boardOrder: 1,
    createdBy: { kind: "human", id: ADA },
    createdAt: 10,
    updatedAt: 20,
    ...overrides,
  }
}

function clientReturning(issues: CollabIssue[] | (() => Promise<never>)): CollabClient {
  return {
    listIssues: typeof issues === "function" ? issues : async () => issues,
  } as unknown as CollabClient
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  forgetMirrorPullState()
})
afterAll(dbFixture.dispose)

describe("toMirrorRow", () => {
  it("copies the server's shape rather than reshaping it", () => {
    const row = toMirrorRow(
      issue({ body: "details", assignee: { kind: "agent", id: "char_7" } }),
      99
    )
    expect(row).toEqual({
      id: "iss_1",
      orgId: ORG,
      workspaceId: "proj-1",
      issueProjectId: "cont-1",
      title: "Ship it",
      body: "details",
      status: "todo",
      priority: "medium",
      boardOrder: 1,
      assignee: { kind: "agent", id: "char_7" },
      createdBy: { kind: "human", id: ADA },
      createdAt: 10,
      updatedAt: 20,
      fetchedAt: 99,
    })
  })

  it("omits absent optionals rather than writing undefined into an index", () => {
    const row = toMirrorRow(issue(), 1)
    expect("assignee" in row).toBe(false)
    expect("body" in row).toBe(false)
  })
})

describe("pullCollabIssues", () => {
  it("replaces the scope wholesale, so a deleted issue leaves the board", async () => {
    // An upsert would leave it there forever with no way to notice.
    await replaceCollabIssues({ orgId: ORG }, [toMirrorRow(issue({ id: "iss_gone" }), 1)])

    const result = await pullCollabIssues(
      clientReturning([issue({ id: "iss_kept" })]),
      { orgId: ORG },
      { now: () => 500 }
    )

    expect(result).toEqual({ count: 1, fetchedAt: 500 })
    const rows = await listCollabIssues({ orgId: ORG })
    expect(rows.map((row) => row.id)).toEqual(["iss_kept"])
  })

  it("a workspace-scoped pull never deletes another workspace's rows", async () => {
    await replaceCollabIssues({ orgId: ORG }, [
      toMirrorRow(issue({ id: "iss_other", workspaceId: "proj-2" }), 1),
    ])

    await pullCollabIssues(
      clientReturning([issue({ id: "iss_1", workspaceId: "proj-1" })]),
      { orgId: ORG, workspaceId: "proj-1" },
      { now: () => 2 }
    )

    const rows = await listCollabIssues({ orgId: ORG })
    expect(rows.map((row) => row.id).sort()).toEqual(["iss_1", "iss_other"])
  })

  it("refuses rows the server filed under another org", async () => {
    const result = await pullCollabIssues(
      clientReturning([issue({ id: "iss_1" }), issue({ id: "iss_alien", orgId: "org_other" })]),
      { orgId: ORG },
      { now: () => 1 }
    )
    expect(result.count).toBe(1)
    expect((await listCollabIssues({ orgId: ORG })).map((row) => row.id)).toEqual(["iss_1"])
  })

  it("leaves the mirror untouched when the pull fails", async () => {
    // Blanking the board on a dropped connection would look like "your team
    // deleted everything".
    await replaceCollabIssues({ orgId: ORG }, [toMirrorRow(issue({ id: "iss_kept" }), 1)])

    await expect(
      pullCollabIssues(
        clientReturning(() => Promise.reject(new Error("offline"))),
        { orgId: ORG }
      )
    ).rejects.toThrow("offline")

    expect((await listCollabIssues({ orgId: ORG })).map((row) => row.id)).toEqual(["iss_kept"])
  })

  it("an empty answer does empty the scope — that is not a failure", async () => {
    await replaceCollabIssues({ orgId: ORG }, [toMirrorRow(issue({ id: "iss_1" }), 1)])
    const result = await pullCollabIssues(clientReturning([]), { orgId: ORG }, { now: () => 3 })
    expect(result.count).toBe(0)
    expect(await listCollabIssues({ orgId: ORG })).toEqual([])
  })
})

describe("pullCollabWorkspaces", () => {
  it("publishes the active seat before starting bounded batch reads for the remaining directory", async () => {
    const workspaces = Array.from({ length: 40 }, (_, i) => ({
      id: `proj-${i}`,
      name: "One",
      orgId: ORG,
      createdAt: 1,
      updatedAt: 2,
      rosterBatch: true,
    }))
    const order: string[] = []
    const client = {
      listWorkspaces: async () => workspaces,
      listWorkspaceMembers: async (_: string, id: string) => {
        order.push(id)
        return []
      },
      listWorkspaceRosters: async (_: string, ids: string[]) => {
        order.push("batch-" + ids.length)
        return Object.fromEntries(ids.map((id) => [id, []]))
      },
    } as unknown as CollabClient
    const result = await pullCollabWorkspaces(client, {
      orgId: ORG,
      priorityWorkspaceId: "proj-39",
    })
    expect(order).toEqual(["proj-39", "batch-20", "batch-19"])
    expect(result.rosters.updated).toHaveLength(40)
  })
  it("commits a page of rosters at once, not one workspace at a time (P03)", async () => {
    const workspaces = Array.from({ length: 41 }, (_, i) => ({
      id: `proj-${i}`,
      name: "One",
      orgId: ORG,
      createdAt: 1,
      updatedAt: 2,
      rosterBatch: true,
    }))
    const seat = (id: string) => ({
      workspaceId: id,
      userId: `usr_${id}`,
      displayName: id,
      role: "member" as const,
      orgMember: true,
      orgRole: "member" as const,
    })
    const client = {
      listWorkspaces: async () => workspaces,
      listWorkspaceMembers: async (_: string, id: string) => [seat(id)],
      listWorkspaceRosters: async (_: string, ids: string[]) =>
        // One workspace left the caller's reach between the two reads.
        Object.fromEntries(ids.filter((id) => id !== "proj-7").map((id) => [id, [seat(id)]])),
    } as unknown as CollabClient
    const db = getDb()
    // What wakes a live query over the seats: a commit that wrote one.
    let commits = 0
    const onCommit = (parts: Record<string, unknown>) => {
      if (Object.keys(parts).some((part) => part.includes("/workspaceMemberships/"))) commits += 1
    }
    Dexie.on("storagemutated", onCommit)
    try {
      const result = await pullCollabWorkspaces(client, {
        orgId: ORG,
        priorityWorkspaceId: "proj-40",
      })
      expect(result.members).toBe(40)
      expect(result.rosters.removed).toEqual(["proj-7"])
    } finally {
      Dexie.on.storagemutated.unsubscribe(onCommit)
    }
    // The open workspace, then one per page of 20.
    expect(commits).toBe(3)
    expect(await db.workspaceMemberships.count()).toBe(40)
  })
  it("bounds concurrent roster reads and returns every workspace outcome", async () => {
    const workspaces = Array.from({ length: 12 }, (_, i) => ({
      id: "ws" + i,
      orgId: ORG,
      name: "Workspace " + i,
      createdAt: 1,
      updatedAt: 1,
    }))
    let pending = 0
    let peak = 0
    const client = {
      listWorkspaces: async () => workspaces,
      listWorkspaceMembers: async (_: string, id: string) => {
        peak = Math.max(peak, ++pending)
        await Promise.resolve()
        pending--
        if (id === "ws0") throw new Error("offline")
        return []
      },
    } as unknown as CollabClient
    const result = await pullCollabWorkspaces(client, { orgId: ORG })
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(4)
    expect(result.rosters.failed).toEqual(["ws0"])
    expect(result.rosters.updated).toHaveLength(11)
  })

  it("mirrors each workspace's lifecycle state where the shared view reads it (F01)", async () => {
    const workspaces: CollabWorkspace[] = [
      { id: "proj-a", orgId: ORG, name: "Active", createdAt: 1, updatedAt: 2, state: "active" },
      {
        id: "proj-r",
        orgId: ORG,
        name: "Retired",
        createdAt: 1,
        updatedAt: 3,
        state: "retired",
        retiredAt: 3,
        purgeAfter: 99,
      },
      // A server without lifecycle sends no state.
      { id: "proj-old", orgId: ORG, name: "Old", createdAt: 1, updatedAt: 1 },
    ]
    const client = {
      listWorkspaces: async () => workspaces,
      listWorkspaceMembers: async () => [],
    } as unknown as CollabClient
    await pullCollabWorkspaces(client, { orgId: ORG }, { now: () => 7 })

    const rows = await listCollabWorkspaces(ORG)
    const byId = new Map(rows.map((row) => [row.id, row]))
    expect(byId.get("proj-a")).toMatchObject({ state: "active", fetchedAt: 7 })
    expect(byId.get("proj-r")).toMatchObject({ state: "retired", purgeAfter: 99 })
    expect(byId.get("proj-old")).not.toHaveProperty("state")
    expect(byId.get("proj-old")).not.toHaveProperty("purgeAfter")
    expect(rows.map((row) => [row.id, sharedWorkspaceStateOf(row)]).sort()).toEqual([
      ["proj-a", "active"],
      ["proj-old", "active"],
      ["proj-r", "retired"],
    ])
  })
})
