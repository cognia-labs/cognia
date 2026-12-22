/**
 * @jest-environment jsdom
 */

import { createDbTestFixture } from "@/lib/db/test-fixture"

import type { CollabIssueMirrorRow } from "./collab-issue-mirror-types"
import { mergeCollabRows, replaceCollabRows, sameCollabRow } from "./collab-mirror-rows"
import { getDb } from "./schema"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

function row(overrides: Partial<CollabIssueMirrorRow> = {}): CollabIssueMirrorRow {
  return {
    id: "iss_1",
    orgId: "org_1",
    workspaceId: "ws_1",
    issueProjectId: "cont_1",
    title: "Ship it",
    body: "details",
    status: "todo",
    priority: "medium",
    boardOrder: 1,
    createdBy: { kind: "human", id: "usr_1" },
    createdAt: 10,
    updatedAt: 20,
    fetchedAt: 30,
    ...overrides,
  }
}

/** The ids each write call stored. */
function watchWrites() {
  const spy = jest.spyOn(getDb().collabIssues, "bulkPut")
  return {
    ids: () => spy.mock.calls.map(([rows]) => rows.map((written) => written.id)),
    restore: () => spy.mockRestore(),
  }
}

describe("sameCollabRow", () => {
  it("ignores when a row was fetched and notices what it says", () => {
    expect(sameCollabRow(row(), row({ fetchedAt: 99 }))).toBe(true)
    expect(sameCollabRow(row(), row({ title: "Other" }))).toBe(false)
    expect(sameCollabRow(row(), row({ createdBy: { kind: "human", id: "usr_2" } }))).toBe(false)
    expect(sameCollabRow(row({ assignee: { kind: "agent", id: "a" } }), row())).toBe(false)
  })
})

describe("mergeCollabRows", () => {
  it("writes only the rows that changed, and nothing when none did", async () => {
    const table = getDb().collabIssues
    await table.bulkPut([row({ id: "a" }), row({ id: "b" })])
    const writes = watchWrites()
    try {
      await mergeCollabRows(table, [
        row({ id: "a", fetchedAt: 99 }),
        row({ id: "b", title: "New" }),
      ])
      await mergeCollabRows(table, [row({ id: "a", fetchedAt: 100 })])
      await mergeCollabRows(table, [])
      expect(writes.ids()).toEqual([["b"]])
    } finally {
      writes.restore()
    }
    expect((await table.get("a"))?.fetchedAt).toBe(30)
    expect((await table.get("b"))?.title).toBe("New")
  })

  it("compares more rows than one slice holds", async () => {
    const table = getDb().collabIssues
    const rows = Array.from({ length: 1_100 }, (_, i) => row({ id: `i${i}`, boardOrder: i }))
    await mergeCollabRows(table, rows)
    const writes = watchWrites()
    try {
      rows[1_050] = { ...rows[1_050]!, title: "New" }
      await mergeCollabRows(table, rows)
      expect(writes.ids()).toEqual([["i1050"]])
    } finally {
      writes.restore()
    }
  })
})

describe("replaceCollabRows", () => {
  it("removes what the scope no longer lists and rewrites nothing else", async () => {
    const table = getDb().collabIssues
    await table.bulkPut([
      row({ id: "kept" }),
      row({ id: "gone" }),
      row({ id: "sibling", workspaceId: "ws_2" }),
      row({ id: "foreign", orgId: "org_2" }),
    ])
    const writes = watchWrites()
    try {
      await replaceCollabRows(table, { orgId: "org_1", workspaceId: "ws_1" }, [
        row({ id: "kept", fetchedAt: 99 }),
      ])
      expect(writes.ids()).toEqual([])
    } finally {
      writes.restore()
    }
    expect((await table.toCollection().primaryKeys()).sort()).toEqual([
      "foreign",
      "kept",
      "sibling",
    ])
  })
})
