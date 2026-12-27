/**
 * @jest-environment jsdom
 */

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject } from "@/lib/db/issue-projects"
import { createIssueCycle } from "@/lib/db/issue-cycles"
import { getIssue, listIssues } from "@/lib/db/issues"
import { getDb } from "@/lib/db/schema"
import { listLabels } from "@/lib/db/labels"
import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"
import { importIssues, orderForCreation } from "./apply"
import type { ImportedIssue } from "./parse"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN: IssueActor = { kind: "human" }

let containerId: string
beforeEach(async () => {
  containerId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
})

function row(over: Partial<ImportedIssue> & { externalId: string; title: string }): ImportedIssue {
  return { labels: [], ...over }
}

describe("orderForCreation", () => {
  it("puts parents before children and tolerates loops", () => {
    const rows = [
      row({ externalId: "c", title: "C", parentExternalId: "b" }),
      row({ externalId: "b", title: "B", parentExternalId: "a" }),
      row({ externalId: "a", title: "A" }),
      row({ externalId: "x", title: "X", parentExternalId: "y" }),
      row({ externalId: "y", title: "Y", parentExternalId: "x" }),
    ]
    expect(orderForCreation(rows).map((r) => r.externalId)).toEqual(["a", "b", "c", "y", "x"])
  })
})

describe("importIssues", () => {
  it("creates rows with labels, planning fields, refs and parents, then dedupes on re-import", async () => {
    const cycle = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "S1" })
    const rows = [
      row({ externalId: "p", title: "Parent", sourceId: "MERC-1", labels: ["bug"] }),
      row({
        externalId: "c",
        title: "Child",
        parentExternalId: "p",
        status: "done",
        priority: "high",
        assigneeLabel: "Ada",
        dueDate: 5,
        estimate: 3,
        description: "d",
      }),
    ]
    const first = await importIssues({
      projectId: "w1",
      issueProjectId: containerId,
      format: "csv",
      rows,
      defaultStatus: "todo",
      cycleId: cycle.id,
      by: HUMAN,
      now: () => 99,
    })
    expect(first).toMatchObject({ created: 2, skipped: 0, failed: 0 })
    const issues = await listIssues({ projectId: "w1" })
    expect(issues).toHaveLength(2)
    const parent = (await getIssue(first.createdIds[0]))!
    const child = (await getIssue(first.createdIds[1]))!
    expect(parent).toMatchObject({ title: "Parent", status: "todo", cycleId: cycle.id })
    expect(parent.externalRefs).toEqual([
      { provider: "import:csv", externalId: "w1:p", label: "MERC-1", syncedAt: 99 },
    ])
    expect((await listLabels("issue")).some((label) => label.name === "bug")).toBe(true)
    expect(child).toMatchObject({
      title: "Child",
      parentId: parent.id,
      status: "done",
      priority: "high",
      assignee: { kind: "human", label: "Ada" },
      dueDate: 5,
      estimate: 3,
      description: "d",
    })

    const second = await importIssues({
      projectId: "w1",
      issueProjectId: containerId,
      format: "csv",
      rows: [...rows, row({ externalId: "n", title: "New", parentExternalId: "p" })],
      by: HUMAN,
    })
    expect(second).toMatchObject({ created: 1, skipped: 2, failed: 0 })
    expect((await getIssue(second.createdIds[0]))!.parentId).toBe(parent.id)
    expect(await listIssues({ projectId: "w1" })).toHaveLength(3)
  })

  const into = (projectId: string, issueProjectId: string, rows: ImportedIssue[]) =>
    importIssues({ projectId, issueProjectId, format: "json", rows, by: HUMAN })

  it("gives another workspace its own copy of the same tree", async () => {
    const other = await createIssueProject({ projectId: "w2", name: "Venus", key: "VEN" })
    const parent = row({ externalId: "p", title: "P" })
    await into("w1", containerId, [parent])
    const outcome = await into("w2", other.id, [
      parent,
      row({ externalId: "c", title: "C", parentExternalId: "p" }),
    ])
    expect(outcome).toMatchObject({ created: 2, skipped: 0, failed: 0 })
    const [p, c] = await listIssues({ projectId: "w2" })
    expect(c.parentId).toBe(p.id)
  })

  it("finds a parent an earlier file brought in, and names a row whose parent is nowhere", async () => {
    await into("w1", containerId, [row({ externalId: "p", title: "P" })])
    const outcome = await into("w1", containerId, [
      row({ externalId: "c", title: "C", parentExternalId: "p" }),
      row({ externalId: "o", title: "O", parentExternalId: "nowhere" }),
    ])
    expect(outcome).toMatchObject({ created: 2, detached: [{ title: "O" }] })
    const parent = (await listIssues({ projectId: "w1" })).find((issue) => issue.title === "P")!
    expect((await getIssue(outcome.createdIds[0]))!.parentId).toBe(parent.id)
  })

  it("files no child whose parent was refused, so a retry can complete the tree", async () => {
    const outcome = await into("w1", containerId, [
      row({ externalId: "p", title: "  " }),
      row({ externalId: "c", title: "C", parentExternalId: "p" }),
      row({ externalId: "x", title: "X" }),
    ])
    expect(outcome).toMatchObject({ created: 1, failed: 2 })
    expect((await listIssues({ projectId: "w1" })).map((issue) => issue.title)).toEqual(["X"])
  })

  it("leaves an issue renamed since as it is, and says so", async () => {
    await into("w1", containerId, [row({ externalId: "p", title: "Old" })])
    const outcome = await into("w1", containerId, [row({ externalId: "p", title: "New" })])
    expect(outcome).toMatchObject({
      created: 0,
      skipped: 1,
      renamed: [{ title: "New", existing: "Old" }],
    })
  })

  it("counts what was written when two imports of one file run together", async () => {
    const rows = [row({ externalId: "p", title: "P" })]
    const both = await Promise.all([into("w1", containerId, rows), into("w1", containerId, rows)])
    expect(both.map((outcome) => outcome.created).sort()).toEqual([0, 1])
    expect(both.map((outcome) => outcome.skipped).sort()).toEqual([0, 1])
  })

  it("keeps an agent this install has and names the one it does not", async () => {
    const outcome = await importIssues({
      projectId: "w1",
      issueProjectId: containerId,
      format: "json",
      rows: [
        row({ externalId: "a", title: "A", executor: { kind: "agent", id: "here", label: "Bot" } }),
        row({ externalId: "b", title: "B", executor: { kind: "team", id: "gone", label: "Crew" } }),
      ],
      by: HUMAN,
      executorExists: async ({ id }) => id === "here",
    })
    expect(outcome.unassigned).toEqual([{ title: "B", executor: "Crew" }])
    const [a, b] = await listIssues({ projectId: "w1" })
    expect(a.assignee).toEqual({ kind: "agent", id: "here", label: "Bot" })
    expect(b.assignee).toBeUndefined()
  })

  it("reads the end of a column once per batch and keeps the file's order", async () => {
    await into("w1", containerId, [row({ externalId: "first", title: "first" })])
    const where = jest.spyOn(getDb().issues, "where")
    const names = Array.from({ length: 150 }, (_, i) => `n${i}`)
    await into(
      "w1",
      containerId,
      names.map((name) => row({ externalId: name, title: name }))
    )
    const tails = where.mock.calls.filter(([index]) => String(index) === "[issueProjectId+status]")
    where.mockRestore()
    expect(tails).toHaveLength(2)
    const issues = await listIssues({ projectId: "w1" })
    expect(issues.map((issue) => issue.title)).toEqual(["first", ...names])
    expect(new Set(issues.map((issue) => issue.number)).size).toBe(151)
  })

  it("counts a failing row without abandoning the rest", async () => {
    const outcome = await importIssues({
      projectId: "w1",
      issueProjectId: "no-such-container",
      format: "json",
      rows: [row({ externalId: "a", title: "A" })],
      by: HUMAN,
    })
    expect(outcome).toMatchObject({ created: 0, failed: 1 })
    expect(outcome.errors[0].error).toMatch(/Unknown issue project/)
  })
})
