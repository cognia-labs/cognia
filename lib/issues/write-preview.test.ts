/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { createIssueCycle } from "@/lib/db/issue-cycles"
import { createIssueProject } from "@/lib/db/issue-projects"
import { createIssue } from "@/lib/db/issues"
import { createLabel } from "@/lib/db/labels"
import { getDb } from "@/lib/db/schema"
import { describeIssueWrite } from "./write-preview"

let container: { id: string }
let epic: { id: string }

beforeEach(async () => {
  await Promise.all(getDb().tables.map((table) => table.clear()))
  container = await createIssueProject({ projectId: "w1", name: "Apollo", key: "APL" })
  epic = await createIssue({
    projectId: "w1",
    issueProjectId: container.id,
    title: "Epic",
    createdBy: { kind: "human" },
  })
})

const values = ({ fields }: Awaited<ReturnType<typeof describeIssueWrite>>) =>
  fields.map(({ field, value }) => [field, value])

describe("describeIssueWrite", () => {
  it("names what a new issue refers to and settles where it goes", async () => {
    const label = await createLabel({ scope: "issue", name: "bug" })
    const cycle = await createIssueCycle({ projectId: "w1", name: "Sprint 4" } as never)
    const input = {
      projectId: "w1",
      title: "Crash",
      labels: ["ui", "new"],
      labelIds: [label.id, "gone"],
      parentId: epic.id,
      blockedBy: [epic.id, "gone"],
      cycleId: cycle.id,
      assignee: { kind: "human" as const },
    }
    const write = await describeIssueWrite("create", [input])
    expect(write.target).toBe("Apollo (APL)")
    expect(values(write)).toEqual([
      ["title", "Crash"],
      ["cycle", "Sprint 4"],
      ["assignee", "human"],
      ["labels", "ui, new"],
      ["labels", "bug, gone"],
      ["parent", "APL-1 Epic"],
      ["blockedBy", "APL-1 Epic, gone"],
    ])
    expect(write.args).toEqual([{ ...input, issueProjectId: container.id }])
  })

  it("leaves out of the write whatever it does not show", async () => {
    const write = await describeIssueWrite("create", [
      { issueProjectId: container.id, title: "Crash", origin: { kind: "im" }, by: "somebody" },
    ])
    expect(write.args).toEqual([{ title: "Crash", projectId: "w1", issueProjectId: container.id }])
    expect(
      (await describeIssueWrite("update", [epic.id, { status: "done", completion: "forced" }])).args
    ).toEqual([epic.id, { status: "done" }])
  })

  it("describes each change and pins it to the issue it named", async () => {
    expect(
      await describeIssueWrite("update", ["apl-1", { title: "Epic 2", dueDate: null }])
    ).toEqual({
      target: "APL-1 Epic",
      fields: [
        { field: "title", value: "Epic 2" },
        { field: "dueDate", value: null },
      ],
      args: [epic.id, { title: "Epic 2", dueDate: null }],
    })
    // The label is the caller's text; the id shows who it really is.
    const actor = { kind: "agent", id: "a1", label: "Me" }
    expect(await describeIssueWrite("assign", [epic.id, actor])).toMatchObject({
      fields: [{ field: "assignee", value: "Me (agent:a1)" }],
      args: [epic.id, actor],
    })
    expect(values(await describeIssueWrite("assign", [epic.id, null]))).toEqual([
      ["assignee", null],
    ])
    expect(values(await describeIssueWrite("comment", [epic.id, "Looks right"]))).toEqual([
      ["comment", "Looks right"],
    ])
    expect(values(await describeIssueWrite("label", [epic.id, { remove: ["bug"] }]))).toEqual([
      ["removeLabels", "bug"],
    ])
    expect(values(await describeIssueWrite("label", [epic.id, {}]))).toEqual([])
  })

  it("rejects what the write itself would reject", async () => {
    await expect(describeIssueWrite("create", [{ title: "" }])).rejects.toThrow(/title is required/)
    await expect(
      describeIssueWrite("create", [{ title: "x", issueProjectId: "gone" }])
    ).rejects.toThrow(/No project with id gone/)
    await expect(describeIssueWrite("comment", ["NOPE-1", "x"])).rejects.toThrow(
      /No issue matches 'NOPE-1'/
    )
  })
})
