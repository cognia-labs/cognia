/**
 * @jest-environment jsdom
 */

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject } from "@/lib/db/issue-projects"
import { createIssueCycle } from "@/lib/db/issue-cycles"
import { createIssue, getIssue, holdIssueCompletion } from "@/lib/db/issues"
import { claimIssueRun } from "@/lib/db/issue-runs"
import { listIssueEvents } from "@/lib/db/issue-events"
import { createLabel, listLabels } from "@/lib/db/labels"
import type { Issue, IssueActor } from "@cognia/plugin-contract/types/issues/index"
import { syncActorFor } from "@cognia/plugin-contract/types/issues/index"
import {
  applyRemoteField,
  ensureIssueLabels,
  fieldValuesDiffer,
  localFieldValue,
  remoteAssigneeActor,
  remoteAssigneeOf,
  remoteFieldValue,
} from "./apply"
import type { RemoteIssue } from "./types"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN: IssueActor = { kind: "human" }
const SYNC = syncActorFor("fake")

let containerId: string
beforeEach(async () => {
  containerId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
})

function make(over: Partial<Parameters<typeof createIssue>[0]> = {}) {
  return createIssue({
    projectId: "w1",
    issueProjectId: containerId,
    title: "t",
    createdBy: HUMAN,
    ...over,
  })
}

const noContext = {
  providerId: "github",
  labelsById: new Map(),
  cycleExternalIdOf: () => undefined,
}

it("does not create labels or mutate an issue for an aborted provider lifetime", async () => {
  const signal = AbortSignal.abort()
  const issue = await make()
  await expect(ensureIssueLabels(["aborted-label"], signal)).rejects.toThrow()
  await expect(applyRemoteField(issue, "title", "Late title", SYNC, { signal })).rejects.toThrow()
  expect(await listLabels("issue")).toEqual([])
  expect((await getIssue(issue.id))!.title).toBe("t")
})

describe("remoteFieldValue / localFieldValue / fieldValuesDiffer", () => {
  it("normalises both sides into one comparable shape", async () => {
    const remote: RemoteIssue = {
      externalId: "x",
      title: "T",
      description: "",
      status: "todo",
      labels: ["b", "a", " a "],
      assigneeLabel: null,
      dueDate: null,
      remoteUpdatedAt: 1,
    }
    expect(remoteFieldValue(remote, "description")).toBeNull()
    expect(remoteFieldValue(remote, "labels")).toEqual(["a", "b"])
    expect(remoteFieldValue(remote, "priority")).toBeUndefined()
    expect(remoteFieldValue(remote, "estimate")).toBeUndefined()
    expect(remoteFieldValue(remote, "cycle")).toBeUndefined()

    const bug = await createLabel({ scope: "issue", name: "b" })
    const issue = await make({ labelIds: [bug.id], cycleId: undefined })
    const context = {
      providerId: "github",
      labelsById: new Map([[bug.id, bug]]),
      cycleExternalIdOf: () => "m/1",
    }
    expect(localFieldValue(issue, "labels", context)).toEqual(["b"])
    expect(localFieldValue(issue, "description", context)).toBeNull()
    expect(localFieldValue(issue, "assignee", context)).toBeNull()
    expect(localFieldValue(issue, "cycle", context)).toBeNull()

    expect(fieldValuesDiffer(["a", "b"], ["a", "b"])).toBe(false)
    expect(fieldValuesDiffer(["a"], ["a", "b"])).toBe(true)
    expect(fieldValuesDiffer(null, "x")).toBe(true)
    expect(fieldValuesDiffer(3, 3)).toBe(false)
    expect(fieldValuesDiffer(["Bug", "ui"], ["UI", "bug"])).toBe(false)
  })

  it("names an assignee only by the identity its provider gave it", () => {
    expect(remoteAssigneeOf(remoteAssigneeActor("github", "octocat"), "github")).toBe("octocat")
    expect(remoteAssigneeOf(undefined, "github")).toBeNull()
    for (const actor of [
      { kind: "human" },
      { kind: "human", label: "octocat" },
      { kind: "human", id: "octocat", label: "octocat" },
      { kind: "human", id: "github:" },
      { kind: "agent", id: "github:octocat", label: "octocat" },
      { kind: "team", id: "t1", label: "octocat" },
      remoteAssigneeActor("lark-task", "octocat"),
    ] satisfies IssueActor[]) {
      expect(remoteAssigneeOf(actor, "github")).toBeUndefined()
    }
  })

  it("tells a value only this board has from an explicit nothing", async () => {
    const cycle = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "Local" })
    const issue = await make({ assignee: { kind: "agent", id: "c1" }, cycleId: cycle.id })
    expect(localFieldValue(issue, "assignee", noContext)).toBeUndefined()
    expect(localFieldValue(issue, "cycle", noContext)).toBeUndefined()
    const cleared = await make()
    expect(localFieldValue(cleared, "assignee", noContext)).toBeNull()
    expect(localFieldValue(cleared, "cycle", noContext)).toBeNull()
  })
})

describe("ensureIssueLabels", () => {
  it("reuses rows by name, case-insensitively, and creates the rest once", async () => {
    await createLabel({ scope: "issue", name: "Bug" })
    const rows = await ensureIssueLabels(["bug", "Feature", "feature"])
    expect(rows.map((row) => row.name)).toEqual(["Bug", "Feature"])
    expect((await listLabels("issue")).filter((row) => row.name === "Feature")).toHaveLength(1)
  })
})

describe("applyRemoteField", () => {
  it("writes every field through the board's writers and records synced_in", async () => {
    const cycle = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "S1" })
    const issue = await make()
    const reload = async () => (await getIssue(issue.id)) as Issue
    const opts = { provider: "fake", cycleIdOf: () => cycle.id }
    expect(await applyRemoteField(issue, "title", "New", SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "description", "Body", SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "status", "in_review", SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "priority", "high", SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "assignee", "octocat", SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "labels", ["x", "y"], SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "labels", ["y"], SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "dueDate", 123, SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "estimate", 5, SYNC, opts)).toBeNull()
    expect(await applyRemoteField(await reload(), "cycle", "m/1", SYNC, opts)).toBeNull()
    const after = await reload()
    expect(after).toMatchObject({
      title: "New",
      description: "Body",
      status: "in_review",
      priority: "high",
      assignee: { kind: "human", label: "octocat" },
      dueDate: 123,
      estimate: 5,
      cycleId: cycle.id,
    })
    const names = (await listLabels("issue"))
      .filter((row) => after.labelIds.includes(row.id))
      .map((r) => r.name)
    expect(names).toEqual(["y"])
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)
    expect(kinds.filter((k) => k === "synced_in")).toHaveLength(10)
    expect(await applyRemoteField(await reload(), "assignee", null, SYNC, opts)).toBeNull()
    expect((await reload()).assignee).toBeUndefined()
  })

  it("names why it refused a status write while a run owns the issue, and an empty title", async () => {
    const issue = await make({ status: "in_progress" })
    await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "a",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
    })
    // No caller-supplied flag: the write itself sees the run.
    expect(await applyRemoteField(issue, "status", "done", SYNC)).toBe("runtime-owned")
    expect((await getIssue(issue.id))!.status).toBe("in_progress")
    expect(await applyRemoteField(issue, "title", "  ", SYNC)).toBe("invalid-value")
  })

  it("does not complete an issue held for acceptance (ADR-0264 §2)", async () => {
    const issue = await make({ status: "in_review" })
    await holdIssueCompletion(issue.id, { rootRunId: "root-1", profile: "code" })
    expect(
      await applyRemoteField((await getIssue(issue.id)) as Issue, "status", "done", SYNC)
    ).toBe("acceptance-required")
    expect((await getIssue(issue.id))!.status).toBe("in_review")
    // Other moves still sync.
    expect(
      await applyRemoteField((await getIssue(issue.id)) as Issue, "status", "todo", SYNC)
    ).toBeNull()
  })

  it("refuses a cycle this board has no row for instead of clearing the one it has", async () => {
    const cycle = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "Kept" })
    const issue = await make({ cycleId: cycle.id })
    expect(
      await applyRemoteField(issue, "cycle", "o/r/milestone/9", SYNC, {
        cycleIdOf: () => undefined,
      })
    ).toBe("cycle-not-found")
    expect((await getIssue(issue.id))!.cycleId).toBe(cycle.id)
    expect(await applyRemoteField(issue, "cycle", null, SYNC)).toBeNull()
    expect((await getIssue(issue.id))!.cycleId).toBeUndefined()
  })

  it("can write without recording, for a person's conflict resolution", async () => {
    const issue = await make()
    await applyRemoteField(issue, "title", "Kept", HUMAN, { record: false })
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)
    expect(kinds).toEqual(["created", "title_changed"])
  })
})
