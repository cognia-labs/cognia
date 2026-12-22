/**
 * @jest-environment jsdom
 */

import { listCollabIssues } from "@/lib/db/collab-issue-mirror"
import { replaceCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import type { CollabClient, CollabIssue } from "./client"
import { DELTA_OVERLAP_MS, forgetMirrorPullState, FULL_RECONCILE_MS } from "./mirror-pull"
import { forgetCollabOrg, pullCollabActivity, pullCollabIssues } from "./sync"

const ORG = "org_1"
const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  forgetMirrorPullState()
  await directory("ws_1", "ws_2")
})
afterAll(dbFixture.dispose)

async function directory(...ids: string[]) {
  await replaceCollabWorkspaces(
    ORG,
    ids.map((id) => ({ id, orgId: ORG, name: id, createdAt: 1, updatedAt: 1, fetchedAt: 1 }))
  )
}

function issue(id: string, updatedAt: number, overrides: Partial<CollabIssue> = {}): CollabIssue {
  return {
    id,
    orgId: ORG,
    workspaceId: "ws_1",
    issueProjectId: "cont_1",
    title: id,
    status: "todo",
    priority: "medium",
    boardOrder: 1,
    createdBy: { kind: "human", id: "usr_1" },
    createdAt: 1,
    updatedAt,
    ...overrides,
  }
}

/** A server holding `rows`; `delta` is whether it knows `updatedSince`. */
function server(rows: CollabIssue[], delta = true, baseUrl = "https://collab.test") {
  const state = { rows, now: 1_000_000 }
  const listIssues = jest.fn(async (_org: string, query: { workspaceId?: string } = {}) =>
    state.rows.filter((row) => !query.workspaceId || row.workspaceId === query.workspaceId)
  )
  const listUpdatedSince = jest.fn(async (_org: string, _resource: string, since: number) =>
    delta ? state.rows.filter((row) => row.updatedAt >= since) : null
  )
  const client = {
    baseUrl,
    listIssues,
    listUpdatedSince,
  } as unknown as CollabClient
  return {
    state,
    listIssues,
    listUpdatedSince,
    pull: (scope: Partial<Parameters<typeof pullCollabIssues>[1]> = {}) =>
      pullCollabIssues(client, { orgId: ORG, ...scope }, { now: () => state.now }),
  }
}

const titles = async () =>
  Object.fromEntries((await listCollabIssues({ orgId: ORG })).map((row) => [row.id, row.title]))

it("reads everything once, then only what was written since", async () => {
  const s = server([issue("a", 500_000), issue("b", 900_000)])
  await s.pull()
  s.state.rows = [
    issue("a", 500_000),
    issue("b", 950_000, { title: "edited" }),
    issue("c", 960_000),
  ]
  const write = jest.spyOn(getDb().collabIssues, "bulkPut")
  const result = await s.pull()
  expect(result.count).toBe(3)
  expect(s.listIssues).toHaveBeenCalledTimes(1)
  expect(s.listUpdatedSince).toHaveBeenCalledWith(ORG, "issues", 900_000 - DELTA_OVERLAP_MS)
  expect(write.mock.calls.flatMap(([rows]) => rows.map((row) => row.id)).sort()).toEqual(["b", "c"])
  write.mockRestore()
  expect(await titles()).toEqual({ a: "a", b: "edited", c: "c" })

  // The next one starts from the newest row now held.
  await s.pull()
  expect(s.listUpdatedSince).toHaveBeenLastCalledWith(ORG, "issues", 960_000 - DELTA_OVERLAP_MS)
})

it("reads back past a slow listing: a row can move while its pages are read", async () => {
  const s = server([issue("a", 900_000)])
  s.listIssues.mockImplementationOnce(async () => {
    s.state.now += 200_000
    return s.state.rows
  })
  await s.pull()
  await s.pull()
  expect(s.listUpdatedSince).toHaveBeenCalledWith(
    ORG,
    "issues",
    900_000 - DELTA_OVERLAP_MS - 200_000
  )
})

it.each([
  ["the caller lost change frames", async () => ({ full: true })],
  [
    "the visible workspaces changed",
    async () => {
      await directory("ws_1")
      return {}
    },
  ],
  [
    "the mirror lost rows",
    async () => {
      await getDb().collabIssues.delete("a")
      return {}
    },
  ],
  [
    "the org was forgotten",
    async () => {
      await forgetCollabOrg(ORG)
      return {}
    },
  ],
])("reads everything again when %s", async (_why, disturb) => {
  const s = server([issue("a", 900_000), issue("hidden", 900_000, { workspaceId: "ws_2" })])
  await s.pull()
  const scope = await disturb()
  // Losing access writes no row, so no delta can report it.
  s.state.rows = [issue("a", 900_000)]
  await s.pull(scope)
  expect(s.listIssues).toHaveBeenCalledTimes(2)
  expect(s.listUpdatedSince).not.toHaveBeenCalled()
  expect(await titles()).toEqual({ a: "a" })
})

it("does not resume one server's reading over another server's rows", async () => {
  const a = server([issue("a", 900_000)])
  const b = server([issue("b", 900_000)], true, "https://other.test")
  await a.pull()
  await b.pull()
  expect(await titles()).toEqual({ b: "b" })
  await a.pull()
  expect(a.listUpdatedSince).not.toHaveBeenCalled()
  expect(await titles()).toEqual({ a: "a" })

  // One workspace read from the other server mixes the two just the same.
  await b.pull({ workspaceId: "ws_1" })
  await a.pull()
  expect(a.listUpdatedSince).not.toHaveBeenCalled()
  expect(await titles()).toEqual({ a: "a" })
})

it("reconciles with the whole listing at least once an hour", async () => {
  const s = server([issue("a", 900_000)])
  await s.pull()
  s.state.now += FULL_RECONCILE_MS
  await s.pull()
  expect(s.listIssues).toHaveBeenCalledTimes(2)
  expect(s.listUpdatedSince).not.toHaveBeenCalled()
})

describe("a server without updatedSince", () => {
  it("reads only the workspaces the frames named, and probes once", async () => {
    const s = server([issue("a", 1), issue("b", 1, { workspaceId: "ws_2" })], false)
    await s.pull()
    s.state.rows = [issue("a2", 2), issue("b", 2, { workspaceId: "ws_2", title: "not read" })]
    await s.pull({ changedWorkspaceIds: ["ws_1"] })
    await s.pull({ changedWorkspaceIds: ["ws_1"] })
    expect(s.listIssues.mock.calls.map(([, query]) => query)).toEqual([
      {},
      { workspaceId: "ws_1" },
      { workspaceId: "ws_1" },
    ])
    expect(s.listUpdatedSince).toHaveBeenCalledTimes(1)
    // The named workspace is replaced, deletions included; the other is as it was.
    expect(await titles()).toEqual({ a2: "a2", b: "b" })
  })

  it("reads everything when no workspace is named, or an unknown one is", async () => {
    const s = server([issue("a", 1)], false)
    await s.pull()
    await s.pull()
    await s.pull({ changedWorkspaceIds: ["ws_new"] })
    expect(s.listIssues.mock.calls.map(([, query]) => query)).toEqual([{}, {}, {}])
  })
})

it("keeps what it holds, and what it remembers, when a pull fails", async () => {
  const s = server([issue("a", 900_000)])
  await s.pull()
  s.listUpdatedSince.mockRejectedValueOnce(new Error("offline"))
  await expect(s.pull()).rejects.toThrow("offline")
  expect(await titles()).toEqual({ a: "a" })
  await s.pull()
  expect(s.listUpdatedSince).toHaveBeenLastCalledWith(ORG, "issues", 900_000 - DELTA_OVERLAP_MS)
})

it("tracks plans and runs apart from each other", async () => {
  const listUpdatedSince = jest.fn(async () => [])
  const client = {
    baseUrl: "https://collab.test",
    listPlans: jest.fn(async () => [
      { id: "p", orgId: ORG, workspaceId: "ws_1", updatedAt: 700_000 },
    ]),
    listRuns: jest.fn(async () => [
      { id: "r", orgId: ORG, workspaceId: "ws_1", updatedAt: 800_000 },
    ]),
    listUpdatedSince,
  } as unknown as CollabClient
  const pull = () => pullCollabActivity(client, { orgId: ORG }, { now: () => 1_000_000 })
  expect(await pull()).toMatchObject({ plans: 1, runs: 1 })
  expect(await pull()).toMatchObject({ plans: 1, runs: 1 })
  expect(listUpdatedSince.mock.calls).toEqual([
    [ORG, "plans", 700_000 - DELTA_OVERLAP_MS],
    [ORG, "runs", 800_000 - DELTA_OVERLAP_MS],
  ])
})
