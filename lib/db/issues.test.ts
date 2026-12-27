/**
 * @jest-environment jsdom
 */

import type { IssueActor, IssueStatus } from "@cognia/plugin-contract/types/issues/index"

const mockCascadeDeleteIssueWakeups = jest.fn()
jest.mock("@/lib/issues/wakeups/service", () => ({
  cascadeDeleteIssueWakeups: (...args: unknown[]) => mockCascadeDeleteIssueWakeups(...args),
}))
beforeEach(() => mockCascadeDeleteIssueWakeups.mockClear())
const mockRelayChildDepartures = jest.fn()
jest.mock("@/lib/issues/wakeups/bridge", () => ({
  relayChildDepartures: (...args: unknown[]) => mockRelayChildDepartures(...args),
}))
beforeEach(() => mockRelayChildDepartures.mockClear())
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { createIssueProject } from "./issue-projects"
import { listIssueComments, listIssueEvents } from "./issue-events"
import {
  addIssueBlocker,
  addIssueComment,
  addIssueLabel,
  getIssueByExternalKey,
  linkIssueExternal,
  removeIssueBlocker,
  setIssueCycle,
  setIssueDueDate,
  setIssueEstimate,
  setIssueStage,
  setIssueTriage,
  recordIssuePullRequestChecks,
  recordIssuePullRequestState,
  listIssuesByExternalKey,
  setIssueParent,
  touchIssueExternalRef,
  setIssueExternalRefDeparted,
  adoptIssueExternalRefBinding,
  unlinkIssueExternal,
  applyRuntimeIssueStatus,
  handBackRuntimeIssueStatus,
  handBackTarget,
  cascadeIssueWakeups,
  acceptIssueCompletionHold,
  createIssue,
  createIssueWithResult,
  deleteIssue,
  getIssue,
  getIssueByIdentifier,
  holdIssueCompletion,
  linkIssueToGithub,
  listIssues,
  moveIssue,
  moveIssueToProject,
  releaseIssueCompletionHold,
  resetIssueCompletionHoldAcceptance,
  removeIssueLabel,
  reorderIssues,
  setIssueAssignee,
  updateIssue,
} from "./issues"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN: IssueActor = { kind: "human" }
const AGENT: IssueActor = { kind: "agent", id: "a1" }
const TEAM: IssueActor = { kind: "team", id: "t1" }

let projectId: string

beforeEach(async () => {
  projectId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
})

function make(over: Partial<Parameters<typeof createIssue>[0]> = {}) {
  return createIssue({
    projectId: "w1",
    issueProjectId: projectId,
    title: "Some issue",
    createdBy: HUMAN,
    ...over,
  })
}

async function kindsOf(issueId: string) {
  return (await listIssueEvents({ issueId })).map((e) => e.kind)
}

describe("createIssue", () => {
  it("atomically records departure/return once and checks binding ownership", async () => {
    const ref = {
      provider: "fake",
      externalId: "remote",
      label: "Cached label",
      meta: { binding: "own" },
    }
    const issue = await make({ externalRefs: [ref] })
    expect(
      await setIssueExternalRefDeparted(issue.id, { ...ref, binding: "other" }, 100, HUMAN)
    ).toBe(false)
    const input = { ...ref, binding: "own" }
    expect(await setIssueExternalRefDeparted(issue.id, input, 100, HUMAN)).toBe(true)
    expect(await setIssueExternalRefDeparted(issue.id, input, 200, HUMAN)).toBe(false)
    expect((await getIssue(issue.id))?.externalRefs?.[0].departedAt).toBe(100)
    expect(await setIssueExternalRefDeparted(issue.id, input, undefined, HUMAN)).toBe(true)
    expect(await setIssueExternalRefDeparted(issue.id, input, undefined, HUMAN)).toBe(false)
    const events = await listIssueEvents({ issueId: issue.id })
    expect(events.map((event) => event.kind)).toEqual([
      "created",
      "external_departed",
      "external_returned",
    ])
    expect(events[1].payload).toEqual({
      kind: "external_departed",
      provider: "fake",
      label: "Cached label",
      by: HUMAN,
    })
    expect((await getIssue(issue.id))?.externalRefs?.[0].departedAt).toBeUndefined()
  })
  it("atomically deduplicates concurrent imports by every external key", async () => {
    const externalRefs = [{ provider: "fake", externalId: "remote-1" }]
    const [first, second] = await Promise.all([
      make({ title: "First", externalRefs }),
      make({ title: "Second", externalRefs }),
    ])
    expect(second).toEqual(first)
    expect(await getDb().issues.count()).toBe(1)
    expect(await kindsOf(first.id)).toEqual(["created"])
    const again = await make({
      externalRefs: [{ provider: "other", externalId: "new" }, ...externalRefs],
    })
    expect(again).toEqual(first)
  })
  it("reports which concurrent import created the issue without changing a deduped row", async () => {
    const input = {
      projectId: "w1",
      issueProjectId: projectId,
      title: "Import",
      createdBy: HUMAN,
      externalRefs: [{ provider: "github", externalId: "o/r#1" }],
    }
    const results = await Promise.all([
      createIssueWithResult(input),
      createIssueWithResult({ ...input, title: "Duplicate" }),
    ])
    expect(results.filter((result) => result.created)).toHaveLength(1)
    expect(results[0].issue).toEqual(results[1].issue)
    expect(await getDb().issues.count()).toBe(1)
    expect(await kindsOf(results[0].issue.id)).toEqual(["created"])
  })
  it("refuses a container owned by another workspace", async () => {
    // The workspace and the container arrive as two independent inputs, and an
    // agent tool takes the container id from a model. A row that satisfied
    // neither board is the failure this guard exists to prevent.
    const foreign = (await createIssueProject({ projectId: "w2", name: "Other", key: "OTH" })).id

    await expect(make({ issueProjectId: foreign })).rejects.toThrow(
      /belongs to workspace w2, not w1/
    )
    expect(await listIssues({ projectId: "w1" })).toEqual([])
    expect(await listIssues({ projectId: "w2" })).toEqual([])
  })

  it("refuses a parent or blocker that is missing or lives in another workspace", async () => {
    // The same rule a later `setIssueParent` / `addIssueBlocker` enforces.
    const foreignContainer = (
      await createIssueProject({ projectId: "w2", name: "Other", key: "OTH" })
    ).id
    const foreign = await createIssue({
      projectId: "w2",
      issueProjectId: foreignContainer,
      title: "Far",
      createdBy: HUMAN,
    })
    await expect(make({ parentId: "ghost" })).rejects.toThrow(/Unknown issue: ghost/)
    await expect(make({ blockedBy: ["ghost"] })).rejects.toThrow(/Unknown issue: ghost/)
    await expect(make({ parentId: foreign.id })).rejects.toThrow(/Parent must be in the same/)
    await expect(make({ blockedBy: [foreign.id] })).rejects.toThrow(/Blocker must be in the same/)
    expect(await listIssues({ projectId: "w1" })).toEqual([])
    const parent = await make({ title: "Parent" })
    expect((await make({ parentId: parent.id, blockedBy: [parent.id] })).parentId).toBe(parent.id)
  })

  it("records an IM origin when given one", async () => {
    const issue = await make({
      origin: { kind: "im", conversationKey: "lark:oc_1", messageId: "m1" },
    })
    expect((await getIssue(issue.id))!.origin).toEqual({
      kind: "im",
      conversationKey: "lark:oc_1",
      messageId: "m1",
    })
    expect((await make()).origin).toBeUndefined()
  })

  it("allocates a printable identifier from the project key", async () => {
    expect((await make()).identifier).toBe("MERC-1")
    expect((await make()).identifier).toBe("MERC-2")
  })

  it("defaults status, priority, labels and derives the status category", async () => {
    expect(await make()).toMatchObject({
      status: "backlog",
      statusCategory: "unstarted",
      priority: "none",
      labelIds: [],
      order: 0,
    })
  })

  it("appends only a `created` event when unassigned", async () => {
    const issue = await make()
    expect(await kindsOf(issue.id)).toEqual(["created"])
  })

  it("appends an `assigned` event when created with an assignee", async () => {
    const issue = await make({ assignee: AGENT })
    expect(await kindsOf(issue.id)).toEqual(["created", "assigned"])
  })

  it("mirrors the assignee into the indexable flat columns", async () => {
    const issue = await make({ assignee: AGENT })
    expect(issue).toMatchObject({ assigneeKind: "agent", assigneeId: "a1" })
  })

  it("omits assigneeId for the id-less local human", async () => {
    const issue = await make({ assignee: HUMAN })
    expect(issue.assigneeKind).toBe("human")
    expect(issue).not.toHaveProperty("assigneeId")
  })

  it("appends to the end of its own column", async () => {
    await make({ status: "todo" })
    await make({ status: "backlog" })
    const third = await make({ status: "todo" })
    expect(third.order).toBe(1)
  })

  it("trims the title and rejects a blank one", async () => {
    expect((await make({ title: "  padded  " })).title).toBe("padded")
    await expect(make({ title: "   " })).rejects.toThrow(/required/i)
  })

  it("rejects an unknown delivery container without burning a number", async () => {
    await expect(make({ issueProjectId: "nope" })).rejects.toThrow(/Unknown issue project/)
    expect((await make()).identifier).toBe("MERC-1")
  })
})

describe("reads", () => {
  it("gets by id and by printed identifier", async () => {
    const issue = await make()
    expect(await getIssue(issue.id)).toMatchObject({ id: issue.id })
    expect(await getIssueByIdentifier("MERC-1")).toMatchObject({ id: issue.id })
    expect(await getIssueByIdentifier("MERC-99")).toBeUndefined()
  })

  it("scopes to a workspace and to a delivery container", async () => {
    const other = (await createIssueProject({ projectId: "w2", name: "Other" })).id
    await make()
    await createIssue({
      projectId: "w2",
      issueProjectId: other,
      title: "elsewhere",
      createdBy: HUMAN,
    })

    expect(await listIssues({ projectId: "w1" })).toHaveLength(1)
    expect(await listIssues({ issueProjectId: other })).toHaveLength(1)
    expect(await listIssues()).toHaveLength(2)
  })

  it("reads only the issues a status or an assignee names (P11)", async () => {
    const make = (title: string, extra: object = {}) =>
      createIssue({ projectId: "w1", issueProjectId: projectId, title, createdBy: HUMAN, ...extra })
    for (let index = 0; index < 20; index++) await make(`noise ${index}`)
    const running = await make("running", { status: "in_progress" })
    const mine = await make("mine", { assignee: AGENT })
    let read = 0
    const count = (row: unknown) => {
      read += 1
      return row
    }
    getDb().issues.hook("reading", count as never)
    const byStatus = await listIssues({ statuses: ["in_progress", "in_review"] })
    const byAssignee = await listIssues({ assigneeKind: "agent", assigneeId: "a1" })
    const both = await listIssues({
      ...{ assigneeKind: "agent", assigneeId: "a1", statuses: ["in_progress"] },
    } as never)
    getDb()
      .issues.hook("reading")
      .unsubscribe(count as never)
    expect(byStatus.map((row) => row.id)).toEqual([running.id])
    expect(byAssignee.map((row) => row.id)).toEqual([mine.id])
    expect(both).toEqual([])
    expect(read).toBeLessThan(5)
  })

  it("does not return another workspace's issues when both filters are given", async () => {
    await make()
    expect(await listIssues({ projectId: "w2", issueProjectId: projectId })).toEqual([])
  })

  it("filters by status and by the mirrored assignee columns", async () => {
    await make({ status: "done" })
    await make({ assignee: AGENT })
    expect(await listIssues({ projectId: "w1", statuses: ["done"] })).toHaveLength(1)
    expect(await listIssues({ projectId: "w1", assigneeKind: "agent" })).toHaveLength(1)
    expect(await listIssues({ projectId: "w1", assigneeId: "a1" })).toHaveLength(1)
    expect(await listIssues({ projectId: "w1", assigneeId: "nobody" })).toEqual([])
  })
})

describe("moveIssue", () => {
  it("moves, re-derives the category, and appends the event", async () => {
    const issue = await make({ status: "todo" })
    expect(await moveIssue({ id: issue.id, to: "done", by: HUMAN })).toBeNull()

    const moved = await getIssue(issue.id)
    expect(moved).toMatchObject({ status: "done", statusCategory: "completed" })
    expect(moved!.completedAt).toBeGreaterThan(0)
    expect(await kindsOf(issue.id)).toEqual(["created", "status_changed"])
  })

  it("clears lifecycle stamps when an issue is re-opened", async () => {
    const issue = await make({ status: "todo" })
    await moveIssue({ id: issue.id, to: "done", by: HUMAN })
    await moveIssue({ id: issue.id, to: "todo", by: HUMAN })

    const reopened = await getIssue(issue.id)
    expect(reopened).not.toHaveProperty("completedAt")
    expect(reopened).not.toHaveProperty("startedAt")
  })

  it("reads an active run itself and refuses the runtime's column with a structured reason", async () => {
    const { claimIssueRun, settleIssueRun } = await import("./issue-runs")
    const issue = await make({ status: "todo" })
    const claim = await claimIssueRun({
      issueId: issue.id,
      projectId: issue.projectId,
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
    })
    // Even a claim whose engine has not accepted yet holds the column.
    expect(await moveIssue({ id: issue.id, to: "in_progress", by: HUMAN })).toBe("runtime-owned")
    expect((await getIssue(issue.id))!.status).toBe("todo")
    // Every other column stays the person's.
    expect(await moveIssue({ id: issue.id, to: "backlog", by: HUMAN })).toBeNull()

    const running = await make({ status: "in_progress" })
    await claimIssueRun({
      issueId: running.id,
      projectId: running.projectId,
      adapterId: "agent-task",
      kind: "agent-task",
      targetId: "t",
      status: "running",
      by: HUMAN,
    })
    expect(await moveIssue({ id: running.id, to: "done", by: HUMAN })).toBe("runtime-owned")

    await settleIssueRun(claim.id, { status: "cancelled" })
    expect(await moveIssue({ id: issue.id, to: "in_progress", by: HUMAN })).toBeNull()
  })

  it("reports a missing issue rather than throwing", async () => {
    expect(await moveIssue({ id: "nope", to: "done", by: HUMAN })).toBe("issue-not-found")
  })

  it("is a silent no-op when the status is unchanged", async () => {
    const issue = await make({ status: "todo" })
    expect(await moveIssue({ id: issue.id, to: "todo", by: HUMAN })).toBeNull()
    expect(await kindsOf(issue.id)).toEqual(["created"])
  })
})

describe("completion hold (ADR-0264 §2)", () => {
  const ROOT = "execution:delegation:d1"

  async function held(status: IssueStatus = "in_review") {
    const issue = await make({ status })
    expect(
      await holdIssueCompletion(issue.id, { rootRunId: ROOT, profile: "merged" }, 1_000)
    ).toBeNull()
    return issue
  }

  it("places a hold once per root and refuses a second root", async () => {
    const issue = await held()
    expect((await getIssue(issue.id))!.completionHold).toEqual({
      rootRunId: ROOT,
      profile: "merged",
      since: 1_000,
    })
    expect(
      await holdIssueCompletion(issue.id, { rootRunId: ROOT, profile: "merged" }, 2_000)
    ).toBeNull()
    expect((await getIssue(issue.id))!.completionHold?.since).toBe(1_000)
    expect(
      await holdIssueCompletion(issue.id, {
        rootRunId: "execution:delegation:d2",
        profile: "merged",
      })
    ).toBe("hold-exists")
    expect(await holdIssueCompletion("nope", { rootRunId: ROOT, profile: "merged" })).toBe(
      "issue-not-found"
    )
  })

  it("refuses an agent, a team and sync completing a held issue, and writes nothing", async () => {
    const issue = await held()
    for (const by of [AGENT, TEAM, { kind: "agent", id: "sync:github" } as IssueActor]) {
      expect(await moveIssue({ id: issue.id, to: "done", by })).toBe("acceptance-required")
    }
    expect((await getIssue(issue.id))!.status).toBe("in_review")
    expect(await kindsOf(issue.id)).toEqual(["created"])
    // Any other column is still the automation's to use.
    expect(await moveIssue({ id: issue.id, to: "todo", by: AGENT })).toBeNull()
  })

  it("lets a person complete a held issue, records the override with its reason and ends the hold", async () => {
    const issue = await held()
    expect(
      await moveIssue({
        id: issue.id,
        to: "done",
        by: HUMAN,
        overrideReason: "  shipped by hand  ",
      })
    ).toBeNull()

    const done = await getIssue(issue.id)
    expect(done).toMatchObject({ status: "done" })
    expect(done).not.toHaveProperty("completionHold")
    const events = await listIssueEvents({ issueId: issue.id })
    expect(events.map((event) => event.kind)).toEqual([
      "created",
      "status_changed",
      "completion_overridden",
    ])
    expect(events[2]!.payload).toEqual({
      kind: "completion_overridden",
      rootRunId: ROOT,
      reason: "shipped by hand",
      by: HUMAN,
    })
  })

  it("records an override without a reason from a door that cannot ask for one", async () => {
    const issue = await held()
    expect(
      await moveIssue({ id: issue.id, to: "done", by: HUMAN, overrideReason: "   " })
    ).toBeNull()
    const override = (await listIssueEvents({ issueId: issue.id })).find(
      (event) => event.kind === "completion_overridden"
    )
    expect(override?.payload).toEqual({ kind: "completion_overridden", rootRunId: ROOT, by: HUMAN })
  })

  it("lets automation complete an accepted hold, with no override, and ends the hold", async () => {
    const issue = await held()
    await getDb().issues.update(issue.id, {
      completionHold: {
        rootRunId: ROOT,
        profile: "merged",
        since: 1_000,
        accepted: { at: 2_000, by: HUMAN, runId: "r1", deliveryId: "delivery:x", digest: "x" },
      },
    })
    expect(
      await moveIssue({ id: issue.id, to: "done", by: AGENT, overrideReason: "ignored" })
    ).toBeNull()
    expect((await getIssue(issue.id))!).not.toHaveProperty("completionHold")
    expect(await kindsOf(issue.id)).toEqual(["created", "status_changed"])
  })

  it("accepts a hold from a recorded decision once, so automation completes the issue", async () => {
    const issue = await held()
    const PERSON: IssueActor = { kind: "human", id: "p-1", label: "Ada" }
    const input = {
      rootRunId: ROOT,
      decisionId: "dd-1",
      digest: "abc123",
      label: "Accept MERC-1",
      by: PERSON,
    }
    expect(
      await acceptIssueCompletionHold(issue.id, { ...input, rootRunId: "execution:other" }, 1_500)
    ).toBe("no-hold")
    expect(await acceptIssueCompletionHold("nope", input, 1_500)).toBe("no-hold")
    expect(await acceptIssueCompletionHold(issue.id, input, 2_000)).toEqual({ at: 2_000 })
    // A repeat answers the first acceptance and writes nothing more.
    expect(
      await acceptIssueCompletionHold(issue.id, { ...input, decisionId: "dd-2" }, 3_000)
    ).toEqual({ at: 2_000 })
    expect((await getIssue(issue.id))!.completionHold?.accepted).toEqual({
      at: 2_000,
      by: PERSON,
      runId: ROOT,
      deliveryId: "dd-1",
      digest: "abc123",
    })
    const events = await listIssueEvents({ issueId: issue.id })
    expect(events.map((event) => event.kind)).toEqual(["created", "deliverable_accepted"])
    expect(events[1]!.payload).toEqual({
      kind: "deliverable_accepted",
      label: "Accept MERC-1",
      runId: ROOT,
      deliveryId: "dd-1",
      digest: "abc123",
      by: PERSON,
    })
    expect(await moveIssue({ id: issue.id, to: "done", by: AGENT })).toBeNull()
    expect(await kindsOf(issue.id)).toEqual(["created", "deliverable_accepted", "status_changed"])
  })

  it("releases only the hold of the root that asks", async () => {
    const issue = await held()
    expect(await releaseIssueCompletionHold(issue.id, "execution:delegation:other")).toBe(false)
    expect((await getIssue(issue.id))!.completionHold?.rootRunId).toBe(ROOT)
    expect(await releaseIssueCompletionHold(issue.id, ROOT)).toBe(true)
    expect((await getIssue(issue.id))!).not.toHaveProperty("completionHold")
    expect(await moveIssue({ id: issue.id, to: "done", by: AGENT })).toBeNull()
  })
})

describe("a move with a place", () => {
  it("writes the status and every order of the new column together", async () => {
    const [moved, first, second] = [
      await make(),
      await make({ status: "done" }),
      await make({ status: "done" }),
    ]
    const placement = [
      { sourceId: first.id, order: 0 },
      { sourceId: moved.id, order: 1 },
      { sourceId: second.id, order: 2 },
    ]
    expect(await moveIssue({ id: moved.id, to: "done", by: HUMAN, placement })).toBeNull()
    expect(await getIssue(moved.id)).toMatchObject({ status: "done", order: 1 })
    expect((await getIssue(second.id))!.order).toBe(2)
  })

  it("leaves the column alone when the move is refused", async () => {
    const moved = await make({ status: "todo" })
    const other = await make({ status: "in_progress" })
    const { claimIssueRun } = await import("./issue-runs")
    await claimIssueRun({
      issueId: moved.id,
      projectId: moved.projectId,
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
    })
    const placement = [
      { sourceId: moved.id, order: 0 },
      { sourceId: other.id, order: 9 },
    ]
    expect(await moveIssue({ id: moved.id, to: "in_progress", by: HUMAN, placement })).toBe(
      "runtime-owned"
    )
    expect((await getIssue(other.id))!.order).toBe(other.order)
  })
})

describe("a setter whose issue is gone", () => {
  it("answers that nothing was written, and a repeat of the same value answers that it holds", async () => {
    expect(await updateIssue("gone", { title: "New" }, HUMAN)).toBe(false)
    expect(await setIssueAssignee("gone", AGENT, HUMAN)).toBe(false)
    expect(await addIssueLabel("gone", "l1", HUMAN)).toBe(false)
    expect(await deleteIssue("gone")).toBe(false)
    const issue = await make()
    expect(await addIssueLabel(issue.id, "l1", HUMAN)).toBe(true)
    expect(await addIssueLabel(issue.id, "l1", HUMAN)).toBe(true)
    expect(await deleteIssue(issue.id)).toBe(true)
  })
})

describe("reorderIssues", () => {
  it("applies only the rows whose order actually changed", async () => {
    const a = await make({ status: "todo" })
    const b = await make({ status: "todo" })
    await reorderIssues([
      { sourceId: b.id, order: 0 },
      { sourceId: a.id, order: 1 },
    ])
    expect((await getIssue(a.id))!.order).toBe(1)
    expect((await getIssue(b.id))!.order).toBe(0)
  })

  it("moves updatedAt for a reordered row and leaves an unchanged one alone", async () => {
    const a = await make({ status: "todo" })
    const b = await make({ status: "todo" })
    const before = (await getIssue(b.id))!
    await reorderIssues(
      [
        { sourceId: a.id, order: before.order + 5 },
        { sourceId: b.id, order: before.order },
      ],
      9_999_999_999_999
    )
    expect((await getIssue(a.id))!.updatedAt).toBe(9_999_999_999_999)
    expect((await getIssue(b.id))!.updatedAt).toBe(before.updatedAt)
  })

  it("ignores unknown ids and an empty change set", async () => {
    await expect(reorderIssues([])).resolves.toBeUndefined()
    await expect(reorderIssues([{ sourceId: "nope", order: 3 }])).resolves.toBeUndefined()
  })
})

describe("updateIssue", () => {
  it("emits one event per changed field and none for unchanged ones", async () => {
    const issue = await make({ title: "old", priority: "none" })
    await updateIssue(issue.id, { title: "new", priority: "high", description: "d" }, HUMAN)
    expect(await kindsOf(issue.id)).toEqual([
      "created",
      "title_changed",
      "description_changed",
      "priority_changed",
    ])

    await updateIssue(issue.id, { title: "new", priority: "high" }, HUMAN)
    expect(await kindsOf(issue.id)).toHaveLength(4)
  })

  it("ignores a blank title rather than wiping it", async () => {
    const issue = await make({ title: "keep" })
    await updateIssue(issue.id, { title: "   " }, HUMAN)
    expect((await getIssue(issue.id))!.title).toBe("keep")
  })

  it("is a no-op for an unknown id", async () => {
    await expect(updateIssue("nope", { title: "x" }, HUMAN)).resolves.toBe(false)
  })
})

describe("setIssueAssignee", () => {
  it("emits `assigned`, then `reassigned`, then `unassigned`", async () => {
    const issue = await make()
    await setIssueAssignee(issue.id, AGENT, HUMAN)
    await setIssueAssignee(issue.id, TEAM, HUMAN)
    await setIssueAssignee(issue.id, null, HUMAN)
    expect(await kindsOf(issue.id)).toEqual(["created", "assigned", "reassigned", "unassigned"])
  })

  it("keeps the blob and its two mirrors in step, and clears all three", async () => {
    const issue = await make()
    await setIssueAssignee(issue.id, AGENT, HUMAN)
    expect(await getIssue(issue.id)).toMatchObject({
      assignee: AGENT,
      assigneeKind: "agent",
      assigneeId: "a1",
    })

    await setIssueAssignee(issue.id, null, HUMAN)
    const cleared = await getIssue(issue.id)
    expect(cleared).not.toHaveProperty("assignee")
    expect(cleared).not.toHaveProperty("assigneeKind")
    expect(cleared).not.toHaveProperty("assigneeId")
  })

  it("drops a stale assigneeId when reassigning to the id-less human", async () => {
    const issue = await make({ assignee: AGENT })
    await setIssueAssignee(issue.id, HUMAN, HUMAN)
    const reassigned = await getIssue(issue.id)
    expect(reassigned!.assigneeKind).toBe("human")
    expect(reassigned).not.toHaveProperty("assigneeId")
  })

  it("emits nothing when clearing an already-unassigned issue", async () => {
    const issue = await make()
    await setIssueAssignee(issue.id, null, HUMAN)
    expect(await kindsOf(issue.id)).toEqual(["created"])
  })
})

describe("labels", () => {
  it("adds and removes, emitting an event each time", async () => {
    const issue = await make()
    await addIssueLabel(issue.id, "bug", HUMAN)
    expect((await getIssue(issue.id))!.labelIds).toEqual(["bug"])
    await removeIssueLabel(issue.id, "bug", HUMAN)
    expect((await getIssue(issue.id))!.labelIds).toEqual([])
    expect(await kindsOf(issue.id)).toEqual(["created", "label_added", "label_removed"])
  })

  it("ignores a duplicate add and an absent remove", async () => {
    const issue = await make()
    await addIssueLabel(issue.id, "bug", HUMAN)
    await addIssueLabel(issue.id, "bug", HUMAN)
    await removeIssueLabel(issue.id, "missing", HUMAN)
    expect((await getIssue(issue.id))!.labelIds).toEqual(["bug"])
    expect(await kindsOf(issue.id)).toEqual(["created", "label_added"])
  })
})

describe("addIssueComment", () => {
  it("stores comments as activity entries", async () => {
    const issue = await make()
    await addIssueComment(issue.id, "  hello  ", HUMAN)
    const comments = await listIssueComments(issue.id)
    expect(comments).toHaveLength(1)
    expect((comments[0].payload as { body: string }).body).toBe("hello")
  })

  it("ignores an empty body", async () => {
    const issue = await make()
    await addIssueComment(issue.id, "   ", HUMAN)
    expect(await listIssueComments(issue.id)).toEqual([])
  })
})

describe("moveIssueToProject", () => {
  it("keeps the printed identifier stable across a transfer", async () => {
    const issue = await make()
    const target = (await createIssueProject({ projectId: "w1", name: "Cognia" })).id
    await moveIssueToProject(issue.id, target, HUMAN)

    const moved = await getIssue(issue.id)
    expect(moved).toMatchObject({ issueProjectId: target, identifier: "MERC-1" })
    expect(await kindsOf(issue.id)).toEqual(["created", "project_changed"])
  })

  it("rejects an unknown target", async () => {
    const issue = await make()
    await expect(moveIssueToProject(issue.id, "nope", HUMAN)).rejects.toThrow(
      /Unknown issue project/
    )
  })

  it("is a no-op when the issue is already there", async () => {
    const issue = await make()
    await moveIssueToProject(issue.id, projectId, HUMAN)
    expect(await kindsOf(issue.id)).toEqual(["created"])
  })

  it("refuses a container owned by another workspace", async () => {
    const issue = await make()
    const foreign = (await createIssueProject({ projectId: "w2", name: "Other", key: "OTH" })).id

    await expect(moveIssueToProject(issue.id, foreign, HUMAN)).rejects.toThrow(
      /belongs to workspace w2, not w1/
    )

    // Refused, not half-applied: the row and its trail are untouched.
    expect(await getIssue(issue.id)).toMatchObject({ issueProjectId: projectId, projectId: "w1" })
    expect(await kindsOf(issue.id)).toEqual(["created"])
  })

  it("leaves the old project's milestone on the trail, and keeps a workspace cycle", async () => {
    const { createIssueCycle } = await import("./issue-cycles")
    const milestone = await createIssueCycle({
      projectId: "w1",
      issueProjectId: projectId,
      kind: "milestone",
      name: "M1",
    })
    const sprint = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "S1" })
    const target = (await createIssueProject({ projectId: "w1", name: "Venus", key: "VEN" })).id
    const planned = await make({ cycleId: milestone.id })
    const sprinted = await make({ cycleId: sprint.id })
    await moveIssueToProject(planned.id, target, HUMAN)
    await moveIssueToProject(sprinted.id, target, HUMAN)
    expect(await getIssue(planned.id)).not.toHaveProperty("cycleId")
    expect(await kindsOf(planned.id)).toEqual(["created", "project_changed", "cycle_changed"])
    const trail = await listIssueEvents({ issueId: planned.id })
    expect(trail.at(-1)?.payload).toMatchObject({ kind: "cycle_changed", from: milestone.id })
    expect((await getIssue(sprinted.id))?.cycleId).toBe(sprint.id)
    expect(await kindsOf(sprinted.id)).toEqual(["created", "project_changed"])
  })
})

describe("linkIssueToGithub", () => {
  it("atomically adopts an unowned ref once without changing its other metadata", async () => {
    const ref = {
      provider: "github",
      externalId: "o/r#7",
      syncedAt: 1000,
      remoteUpdatedAt: 900,
      meta: { etag: "cached" },
    }
    const issue = await make({ externalRefs: [ref] })
    const scope = { projectId: "w1", issueProjectId: projectId }
    const results = await Promise.all([
      adoptIssueExternalRefBinding(issue.id, ref, { ...scope, binding: "first" }),
      adoptIssueExternalRefBinding(issue.id, ref, { ...scope, binding: "second" }),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    const winner = results[0] ? "first" : "second"
    expect((await getIssue(issue.id))?.externalRefs).toEqual([
      { ...ref, meta: { ...ref.meta, binding: winner } },
    ])
    expect(await adoptIssueExternalRefBinding(issue.id, ref, { ...scope, binding: winner })).toBe(
      true
    )
    expect(
      await adoptIssueExternalRefBinding(issue.id, ref, {
        ...scope,
        projectId: "other",
        binding: winner,
      })
    ).toBe(false)
    expect(
      await adoptIssueExternalRefBinding(issue.id, ref, {
        ...scope,
        issueProjectId: "other",
        binding: winner,
      })
    ).toBe(false)
    expect(await kindsOf(issue.id)).toEqual(["created"])
  })
  it.each([false, true])(
    "preserves sync metadata when re-linking the same external key (githubRef=%s)",
    async (hasGithubRef) => {
      const ref = { repoFullName: "o/r", number: 7, htmlUrl: "https://example.test/7" }
      const syncRef = {
        provider: "github",
        externalId: "o/r#7",
        syncedAt: 1000,
        remoteUpdatedAt: 900,
        departedAt: 800,
        meta: { binding: "o/r", etag: "cached" },
      }
      const issue = await make({
        externalRefs: [syncRef],
        ...(hasGithubRef ? { githubRef: ref } : {}),
      })
      await linkIssueToGithub(
        issue.id,
        { ...ref, htmlUrl: "https://example.test/refreshed" },
        HUMAN
      )
      await linkIssueToGithub(issue.id, ref, HUMAN)
      expect((await getIssue(issue.id))?.externalRefs).toEqual([
        { ...syncRef, url: ref.htmlUrl, label: "o/r#7" },
      ])
    }
  )
  it("records the ref and the event", async () => {
    const issue = await make()
    const ref = { repoFullName: "o/r", number: 7, htmlUrl: "https://example.test/7" }
    await linkIssueToGithub(issue.id, ref, HUMAN)
    expect((await getIssue(issue.id))!.githubRef).toEqual(ref)
    expect(await kindsOf(issue.id)).toEqual(["created", "github_linked"])
  })
})

describe("deleteIssue", () => {
  it("removes the row and its whole trail", async () => {
    const issue = await make()
    await addIssueComment(issue.id, "note", HUMAN)
    await deleteIssue(issue.id)
    expect(await getIssue(issue.id)).toBeUndefined()
    expect(await listIssueEvents({ issueId: issue.id })).toEqual([])
  })

  it("does not release the identifier back to the pool", async () => {
    const issue = await make()
    await deleteIssue(issue.id)
    expect((await make()).identifier).toBe("MERC-2")
  })

  it("leaves other issues alone", async () => {
    const keep = await make()
    const drop = await make()
    await deleteIssue(drop.id)
    expect(await getIssue(keep.id)).toBeDefined()
    expect(await listIssueEvents({ issueId: keep.id })).toHaveLength(1)
  })

  it.each(["queued", "running"] as const)(
    "refuses while a %s run holds the issue, then deletes once it settled",
    async (status) => {
      const { claimIssueRun, settleIssueRun, IssueRunActiveError } = await import("./issue-runs")
      const issue = await make()
      const run = await claimIssueRun({
        issueId: issue.id,
        projectId: "w1",
        adapterId: "agent-task",
        kind: "agent-task",
        by: HUMAN,
        status,
        ...(status === "running" ? { targetId: "engine-1" } : {}),
      })
      await expect(deleteIssue(issue.id)).rejects.toBeInstanceOf(IssueRunActiveError)
      // Nothing went: the engine still has a row to be stopped through.
      expect(await getIssue(issue.id)).toBeDefined()
      expect(await getDb().issueRuns.get(run.id)).toBeDefined()

      await settleIssueRun(run.id, { status: "cancelled" })
      await deleteIssue(issue.id)
      expect(await getIssue(issue.id)).toBeUndefined()
      expect(await getDb().issueRuns.get(run.id)).toBeUndefined()
    }
  )
})

describe("applyRuntimeIssueStatus", () => {
  it("lets the runtime enter in_progress and leave to in_review, with events", async () => {
    const issue = await make({ status: "todo" })
    await applyRuntimeIssueStatus(issue.id, "in_progress", AGENT)
    let row = (await getIssue(issue.id))!
    expect(row.status).toBe("in_progress")
    expect(row.statusCategory).toBe("started")
    expect(row.startedAt).toBeDefined()
    await applyRuntimeIssueStatus(issue.id, "in_review", AGENT)
    row = (await getIssue(issue.id))!
    expect(row.status).toBe("in_review")
    expect(await kindsOf(issue.id)).toEqual(["created", "status_changed", "status_changed"])
  })

  it("is a no-op for the same status, a missing row, or a finished issue", async () => {
    const issue = await make({ status: "in_progress" })
    await applyRuntimeIssueStatus(issue.id, "in_progress", AGENT)
    expect(await kindsOf(issue.id)).toEqual(["created"])
    await applyRuntimeIssueStatus("missing", "in_review", AGENT)

    const done = await make({ status: "done" })
    await applyRuntimeIssueStatus(done.id, "in_review", AGENT)
    expect((await getIssue(done.id))!.status).toBe("done")
    const canceled = await make({ status: "canceled" })
    await applyRuntimeIssueStatus(canceled.id, "in_progress", AGENT)
    expect((await getIssue(canceled.id))!.status).toBe("canceled")
  })

  it("hands a cancelled run's issue back to todo only from in_progress", async () => {
    const running = await make({ status: "in_progress" })
    await applyRuntimeIssueStatus(running.id, "todo", AGENT)
    let row = (await getIssue(running.id))!
    expect(row.status).toBe("todo")
    expect(row.startedAt).toBeUndefined()

    const reviewing = await make({ status: "in_review" })
    await applyRuntimeIssueStatus(reviewing.id, "todo", AGENT)
    row = (await getIssue(reviewing.id))!
    expect(row.status).toBe("in_review")
  })

  it("hands a checked-in wakeup run's issue back to backlog, under the same guard", async () => {
    const running = await make({ status: "in_progress" })
    await applyRuntimeIssueStatus(running.id, "backlog", AGENT)
    expect((await getIssue(running.id))!.status).toBe("backlog")

    const reviewing = await make({ status: "in_review" })
    await applyRuntimeIssueStatus(reviewing.id, "backlog", AGENT)
    expect((await getIssue(reviewing.id))!.status).toBe("in_review")
  })
})

describe("handBackRuntimeIssueStatus", () => {
  it("returns the issue to the column the run took it from, only from in_progress", async () => {
    for (const before of ["backlog", "todo", "in_review"] as const) {
      const running = await make({ status: "in_progress" })
      await handBackRuntimeIssueStatus(running.id, before, AGENT)
      expect((await getIssue(running.id))!.status).toBe(before)
    }
    const moved = await make({ status: "done" })
    await handBackRuntimeIssueStatus(moved.id, "todo", AGENT)
    expect((await getIssue(moved.id))!.status).toBe("done")
    const elsewhere = await make({ status: "todo" })
    await handBackRuntimeIssueStatus(elsewhere.id, "backlog", AGENT)
    expect((await getIssue(elsewhere.id))!.status).toBe("todo")
  })

  it("stays put for a run started from in_progress and falls back to todo otherwise", async () => {
    expect(handBackTarget("in_progress")).toBeNull()
    expect(handBackTarget(undefined)).toBe("todo")
    expect(handBackTarget("done")).toBe("todo")
    expect(handBackTarget("canceled")).toBe("todo")
    const stays = await make({ status: "in_progress" })
    await handBackRuntimeIssueStatus(stays.id, "in_progress", AGENT)
    expect((await getIssue(stays.id))!.status).toBe("in_progress")
    expect(await kindsOf(stays.id)).toEqual(["created"])
    const legacy = await make({ status: "in_progress" })
    await handBackRuntimeIssueStatus(legacy.id, undefined, AGENT)
    expect((await getIssue(legacy.id))!.status).toBe("todo")
  })
})

describe("wakeup cascade", () => {
  it("removes a deleted issue's wakeups after the commit", async () => {
    const issue = await make()
    await deleteIssue(issue.id)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockCascadeDeleteIssueWakeups).toHaveBeenCalledWith([issue.id])
  })

  it("does nothing for an empty set", () => {
    cascadeIssueWakeups([])
    expect(mockCascadeDeleteIssueWakeups).not.toHaveBeenCalled()
  })
})

describe("relations (v223)", () => {
  it("creates with the three relation arrays present and empty", async () => {
    const issue = await make()
    expect(issue.blockedBy).toEqual([])
    expect(issue.externalRefs).toEqual([])
    expect(issue.externalKeys).toEqual([])
  })

  it("sets, moves and clears the parent with one event each", async () => {
    const parent = await make({ title: "parent" })
    const other = await make({ title: "other" })
    const child = await make({ title: "child" })
    await setIssueParent(child.id, parent.id, HUMAN)
    await setIssueParent(child.id, parent.id, HUMAN) // no-op
    await setIssueParent(child.id, other.id, HUMAN)
    await setIssueParent(child.id, null, HUMAN)
    expect((await getIssue(child.id))!.parentId).toBeUndefined()
    const events = await listIssueEvents({ issueId: child.id })
    const parents = events.filter((e) => e.kind === "parent_changed").map((e) => e.payload)
    expect(parents).toEqual([
      { kind: "parent_changed", to: parent.id, by: HUMAN },
      { kind: "parent_changed", from: parent.id, to: other.id, by: HUMAN },
      { kind: "parent_changed", from: other.id, by: HUMAN },
    ])
  })

  it("refuses a parent loop, itself, an unknown issue and another workspace", async () => {
    const a = await make()
    const b = await make()
    await setIssueParent(b.id, a.id, HUMAN)
    await expect(setIssueParent(a.id, b.id, HUMAN)).rejects.toThrow(/ancestor/)
    await expect(setIssueParent(a.id, a.id, HUMAN)).rejects.toThrow(/own parent/)
    await expect(setIssueParent(a.id, "ghost", HUMAN)).rejects.toThrow(/Unknown issue/)
    const otherProject = await createIssueProject({ projectId: "w2", name: "Venus", key: "VEN" })
    const elsewhere = await createIssue({
      projectId: "w2",
      issueProjectId: otherProject.id,
      title: "far",
      createdBy: HUMAN,
    })
    await expect(setIssueParent(a.id, elsewhere.id, HUMAN)).rejects.toThrow(/same workspace/)
  })

  it("adds and removes blockers idempotently, and lists them by index", async () => {
    const blocker = await make()
    const target = await make()
    await addIssueBlocker(target.id, blocker.id, HUMAN)
    await addIssueBlocker(target.id, blocker.id, HUMAN)
    expect((await getIssue(target.id))!.blockedBy).toEqual([blocker.id])
    expect(
      (await getDb().issues.where("blockedBy").equals(blocker.id).primaryKeys()).map(String)
    ).toEqual([target.id])
    await expect(addIssueBlocker(target.id, target.id, HUMAN)).rejects.toThrow(/itself/)
    await removeIssueBlocker(target.id, blocker.id, HUMAN)
    await removeIssueBlocker(target.id, blocker.id, HUMAN)
    expect((await getIssue(target.id))!.blockedBy).toEqual([])
    expect((await kindsOf(target.id)).slice(1)).toEqual(["blocker_added", "blocker_removed"])
  })

  it("refuses a blocker that would close a loop, directly or through others (audit A10)", async () => {
    const a = await make()
    const b = await make()
    const c = await make()
    await addIssueBlocker(a.id, b.id, HUMAN)
    await expect(addIssueBlocker(b.id, a.id, HUMAN)).rejects.toThrow(
      /blocked by an issue it blocks/
    )
    await addIssueBlocker(b.id, c.id, HUMAN)
    await expect(addIssueBlocker(c.id, a.id, HUMAN)).rejects.toThrow(
      /blocked by an issue it blocks/
    )
    expect((await getIssue(b.id))!.blockedBy).toEqual([c.id])
    expect((await getIssue(c.id))!.blockedBy).toEqual([])
    // A diamond is not a loop.
    const d = await make()
    await addIssueBlocker(d.id, b.id, HUMAN)
    await addIssueBlocker(d.id, c.id, HUMAN)
    expect((await getIssue(d.id))!.blockedBy).toEqual([b.id, c.id])
  })

  it("tells the parent a deleted child left it (audit A12)", async () => {
    const parent = await make()
    const child = await make({ parentId: parent.id, status: "todo", stage: 2 })
    const loose = await make()
    await deleteIssue(child.id)
    await deleteIssue(loose.id)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockRelayChildDepartures).toHaveBeenCalledTimes(1)
    expect(mockRelayChildDepartures).toHaveBeenCalledWith([
      { parentId: parent.id, childId: child.id, status: "todo", stage: 2 },
    ])
  })

  it("deleting an issue detaches its children and drops it from every blockedBy", async () => {
    const parent = await make()
    const child = await make()
    const blocked = await make()
    await setIssueParent(child.id, parent.id, HUMAN)
    await addIssueBlocker(blocked.id, parent.id, HUMAN)
    await deleteIssue(parent.id)
    expect((await getIssue(child.id))!.parentId).toBeUndefined()
    expect((await getIssue(blocked.id))!.blockedBy).toEqual([])
  })

  it("sets and clears due date and estimate with from/to on the trail", async () => {
    const issue = await make()
    await setIssueDueDate(issue.id, 1000, HUMAN)
    await setIssueDueDate(issue.id, 1000, HUMAN)
    await setIssueDueDate(issue.id, null, HUMAN)
    await setIssueEstimate(issue.id, 3, HUMAN)
    await setIssueEstimate(issue.id, 0, HUMAN)
    await setIssueEstimate(issue.id, null, HUMAN)
    await expect(setIssueEstimate(issue.id, -1, HUMAN)).rejects.toThrow(/non-negative/)
    const row = (await getIssue(issue.id))!
    expect(row.dueDate).toBeUndefined()
    expect(row.estimate).toBeUndefined()
    expect((await kindsOf(issue.id)).slice(1)).toEqual([
      "due_date_changed",
      "due_date_changed",
      "estimate_changed",
      "estimate_changed",
      "estimate_changed",
    ])
  })

  it("stages a sub-issue with from/to on the trail, and refuses a stage that is not one", async () => {
    const issue = await make()
    await setIssueStage(issue.id, 2, HUMAN)
    await setIssueStage(issue.id, 2, HUMAN)
    await setIssueStage(issue.id, 3, HUMAN)
    await setIssueStage(issue.id, null, HUMAN)
    await expect(setIssueStage(issue.id, 0, HUMAN)).rejects.toThrow(/integer from 1/)
    await expect(setIssueStage(issue.id, 1.5, HUMAN)).rejects.toThrow(/integer from 1/)
    expect((await getIssue(issue.id))!.stage).toBeUndefined()
    const trail = (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "stage_changed"
    )
    expect(trail.map((event) => event.payload)).toEqual([
      { kind: "stage_changed", to: 2, by: HUMAN },
      { kind: "stage_changed", from: 2, to: 3, by: HUMAN },
      { kind: "stage_changed", from: 3, by: HUMAN },
    ])
    await expect(
      createIssue({
        projectId: "w1",
        issueProjectId: (await getIssue(issue.id))!.issueProjectId,
        title: "x",
        createdBy: HUMAN,
        stage: 1001,
      })
    ).rejects.toThrow(/integer from 1/)
  })

  it("files into triage and accepts out of it, on the trail both ways", async () => {
    const issue = await make()
    await setIssueTriage(issue.id, "pending", HUMAN)
    await setIssueTriage(issue.id, "pending", HUMAN)
    expect((await getIssue(issue.id))!.triage).toBe("pending")
    await setIssueTriage(issue.id, null, HUMAN)
    expect((await getIssue(issue.id))!.triage).toBeUndefined()
    const trail = (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "triage_changed"
    )
    expect(trail.map((event) => event.payload)).toEqual([
      { kind: "triage_changed", to: "pending", by: HUMAN },
      { kind: "triage_changed", from: "pending", by: HUMAN },
    ])
  })

  it("plans into a cycle of the same workspace only", async () => {
    const { createIssueCycle } = await import("./issue-cycles")
    const cycle = await createIssueCycle({ projectId: "w1", kind: "cycle", name: "S1" })
    const foreign = await createIssueCycle({ projectId: "w2", kind: "cycle", name: "S2" })
    const issue = await make()
    await setIssueCycle(issue.id, cycle.id, HUMAN)
    expect((await getIssue(issue.id))!.cycleId).toBe(cycle.id)
    await expect(setIssueCycle(issue.id, foreign.id, HUMAN)).rejects.toThrow(/same workspace/)
    await expect(setIssueCycle(issue.id, "ghost", HUMAN)).rejects.toThrow(/Unknown cycle/)
    await setIssueCycle(issue.id, null, HUMAN)
    expect((await getIssue(issue.id))!.cycleId).toBeUndefined()
  })

  it("plans into a milestone of its own project only, on create and on edit", async () => {
    const { createIssueCycle } = await import("./issue-cycles")
    const venus = await createIssueProject({ projectId: "w1", name: "Venus", key: "VEN" })
    const own = await createIssueCycle({
      projectId: "w1",
      issueProjectId: projectId,
      kind: "milestone",
      name: "M-own",
    })
    const theirs = await createIssueCycle({
      projectId: "w1",
      issueProjectId: venus.id,
      kind: "milestone",
      name: "M-theirs",
    })
    await expect(make({ cycleId: theirs.id })).rejects.toThrow(/another project/)
    await expect(make({ cycleId: "ghost" })).rejects.toThrow(/Unknown cycle/)
    const issue = await make({ cycleId: own.id })
    expect(issue.cycleId).toBe(own.id)
    await expect(setIssueCycle(issue.id, theirs.id, HUMAN)).rejects.toThrow(/another project/)
    expect((await getIssue(issue.id))!.cycleId).toBe(own.id)
  })
})

describe("external refs (v223)", () => {
  it("records a linked pull request's state once per change, on the ref and the trail", async () => {
    const issue = await make()
    const ref = { provider: "github-pr", externalId: "a/b#1", url: "https://github.com/a/b/pull/1" }
    expect(await recordIssuePullRequestState(issue.id, "a/b#1", "open", HUMAN)).toBe(false)
    await linkIssueExternal(issue.id, { ...ref, meta: { binding: "a/b" } }, HUMAN)
    expect(await recordIssuePullRequestState(issue.id, "a/b#1", "open", HUMAN)).toBe(true)
    expect(await recordIssuePullRequestState(issue.id, "a/b#1", "open", HUMAN)).toBe(false)
    expect(await recordIssuePullRequestState(issue.id, "a/b#1", "merged", HUMAN)).toBe(true)
    const row = (await getIssue(issue.id))!
    expect(row.externalRefs).toEqual([{ ...ref, meta: { binding: "a/b", prState: "merged" } }])
    const trail = (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "pr_state_changed"
    )
    expect(trail.map((event) => event.payload)).toEqual([
      { kind: "pr_state_changed", ref, to: "open", by: HUMAN },
      { kind: "pr_state_changed", ref, from: "open", to: "merged", by: HUMAN },
    ])
    expect((await listIssuesByExternalKey("github-pr:a/b#1")).map((row) => row.id)).toEqual([
      issue.id,
    ])
  })

  it("records a linked pull request's CI beside its state, each on its own trail kind", async () => {
    const issue = await make()
    const ref = { provider: "github-pr", externalId: "a/b#2" }
    await linkIssueExternal(issue.id, ref, HUMAN)
    await recordIssuePullRequestState(issue.id, "a/b#2", "open", HUMAN)
    expect(await recordIssuePullRequestChecks(issue.id, "a/b#2", "pending", HUMAN)).toBe(true)
    expect(await recordIssuePullRequestChecks(issue.id, "a/b#2", "pending", HUMAN)).toBe(false)
    expect(await recordIssuePullRequestChecks(issue.id, "a/b#2", "failing", HUMAN)).toBe(true)
    expect((await getIssue(issue.id))!.externalRefs?.[0]?.meta).toEqual({
      prState: "open",
      ciState: "failing",
    })
    const checks = (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "pr_checks_changed"
    )
    expect(checks.map((event) => event.payload)).toEqual([
      { kind: "pr_checks_changed", ref, to: "pending", by: HUMAN },
      { kind: "pr_checks_changed", ref, from: "pending", to: "failing", by: HUMAN },
    ])
    expect(await recordIssuePullRequestChecks(issue.id, "a/b#9", "passing", HUMAN)).toBe(false)
  })

  it("binds checks to the head they ran on: a new head without any is unknown", async () => {
    const issue = await make()
    const ref = { provider: "github-pr", externalId: "a/b#2" }
    await linkIssueExternal(issue.id, ref, HUMAN)
    const observe = (state: "passing" | "failing" | undefined, head: string) =>
      recordIssuePullRequestChecks(issue.id, ref.externalId, state, HUMAN, head)
    const meta = async () => (await getIssue(issue.id))!.externalRefs?.[0]?.meta
    await observe("passing", "h1")
    // The same head read without its checks says nothing new.
    await observe(undefined, "h1")
    expect(await meta()).toEqual({ headSha: "h1", ciState: "passing" })
    await observe(undefined, "h2")
    expect(await meta()).toEqual({ headSha: "h2" })
    await observe("passing", "h2")
    expect(await meta()).toEqual({ headSha: "h2", ciState: "passing" })
    const checks = (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "pr_checks_changed"
    )
    // The second pass is news again, not "passing, still".
    expect(checks.map((event) => event.payload)).toEqual([
      { kind: "pr_checks_changed", ref, to: "passing", by: HUMAN },
      { kind: "pr_checks_changed", ref, to: "passing", by: HUMAN },
    ])
  })

  it("links, dedupes on provider:externalId, and finds by key", async () => {
    const issue = await make()
    await linkIssueExternal(issue.id, { provider: "lark-task", externalId: "g1", url: "u" }, HUMAN)
    await linkIssueExternal(
      issue.id,
      { provider: "lark-task", externalId: "g1", syncedAt: 5 },
      HUMAN
    )
    const row = (await getIssue(issue.id))!
    expect(row.externalRefs).toEqual([{ provider: "lark-task", externalId: "g1", syncedAt: 5 }])
    expect(row.externalKeys).toEqual(["lark-task:g1"])
    expect((await getIssueByExternalKey("lark-task", "g1"))!.id).toBe(issue.id)
    expect((await kindsOf(issue.id)).filter((k) => k === "external_linked")).toHaveLength(1)
  })

  it("keeps githubRef as the denormalised github entry, both ways", async () => {
    const issue = await make({ githubRef: { repoFullName: "o/r", number: 7, htmlUrl: "h" } })
    expect(issue.externalKeys).toEqual(["github:o/r#7"])
    await linkIssueToGithub(issue.id, { repoFullName: "o/r", number: 8, htmlUrl: "h8" }, HUMAN)
    let row = (await getIssue(issue.id))!
    expect(row.externalKeys).toEqual(["github:o/r#8"])
    expect(row.githubRef?.number).toBe(8)
    await unlinkIssueExternal(issue.id, { provider: "github", externalId: "o/r#8" }, HUMAN)
    row = (await getIssue(issue.id))!
    expect(row.githubRef).toBeUndefined()
    expect(row.externalRefs).toEqual([])
    expect((await kindsOf(issue.id)).at(-1)).toBe("external_unlinked")
  })

  it("touches sync bookkeeping without an event or an updatedAt bump", async () => {
    const issue = await make()
    await linkIssueExternal(issue.id, { provider: "github", externalId: "o/r#1" }, HUMAN)
    const before = (await getIssue(issue.id))!
    await touchIssueExternalRef(
      issue.id,
      { provider: "github", externalId: "o/r#1" },
      {
        syncedAt: 99,
        remoteUpdatedAt: 98,
        meta: { etag: "abc" },
      }
    )
    const after = (await getIssue(issue.id))!
    expect(after.updatedAt).toBe(before.updatedAt)
    expect(after.externalRefs?.[0]).toMatchObject({
      syncedAt: 99,
      remoteUpdatedAt: 98,
      meta: { etag: "abc" },
    })
    expect((await kindsOf(issue.id)).filter((k) => k === "external_linked")).toHaveLength(1)
  })

  it("lists by parent and by cycle through their indexes", async () => {
    const parent = await make()
    const child = await make()
    await setIssueParent(child.id, parent.id, HUMAN)
    expect((await listIssues({ parentId: parent.id })).map((row) => row.id)).toEqual([child.id])
    expect(await listIssues({ cycleId: "none" })).toEqual([])
  })
})

describe("schema-level guarantees", () => {
  it("resets only a stale acceptance while keeping the owning root's hold intact (P1-01)", async () => {
    const issue = await make()
    await holdIssueCompletion(issue.id, { rootRunId: "root-1", profile: "pr-reviewed" }, 10)
    await acceptIssueCompletionHold(
      issue.id,
      {
        rootRunId: "root-1",
        decisionId: "dd-1",
        digest: "head-1",
        label: "Accept",
        by: HUMAN,
      },
      20
    )
    expect(await resetIssueCompletionHoldAcceptance(issue.id, "other-root", 30)).toBe(false)
    expect((await getIssue(issue.id))?.completionHold?.accepted?.digest).toBe("head-1")

    expect(await resetIssueCompletionHoldAcceptance(issue.id, "root-1", 31)).toBe(true)
    const after = (await getIssue(issue.id))!
    expect(after.completionHold).toMatchObject({ rootRunId: "root-1", profile: "pr-reviewed" })
    expect(after.completionHold?.accepted).toBeUndefined()
    // Automation is blocked again once acceptance is cleared.
    expect(
      await moveIssue({ id: issue.id, to: "done", by: { kind: "agent", id: "plugin:delivery" } })
    ).toBe("acceptance-required")
  })

  it("refuses a duplicate printed identifier at the index level", async () => {
    const issue = await make()
    await expect(
      getDb().issues.add({ ...issue, id: "clone", identifier: issue.identifier })
    ).rejects.toThrow()
  })
})
