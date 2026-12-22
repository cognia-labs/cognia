/**
 * @jest-environment jsdom
 */

import type { IssueActor, IssueWakeupEvidence } from "@cognia/plugin-contract/types/issues/index"
import type { ScheduledTask } from "@/types/scheduler"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject, updateIssueProject } from "@/lib/db/issue-projects"
import { createIssue } from "@/lib/db/issues"
import { claimIssueRun } from "@/lib/db/issue-runs"
import { registerIssueRunAdapter, resetIssueRunRegistry } from "@/lib/issues/run/registry"
import type { IssueRunAdapter } from "@/lib/issues/run/types"
import {
  WAKEUP_BARRIER_KEY,
  WAKEUP_HELD_FLAG,
  WAKEUP_RELEASE_FLAG,
  createIssueWakeupFireGate,
  wakeupConditionNow,
} from "./gate"
import { CHILDREN_DONE_KINDS } from "./model"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(resetIssueRunRegistry)

const HUMAN: IssueActor = { kind: "human" }
let containerId: string

beforeEach(async () => {
  containerId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
})

const makeIssue = (over: Partial<Parameters<typeof createIssue>[0]> = {}) =>
  createIssue({
    projectId: "w1",
    issueProjectId: containerId,
    title: "x",
    createdBy: HUMAN,
    status: "todo",
    ...over,
  })

function rule(issueId: string, payload: Record<string, unknown> = {}): ScheduledTask {
  return {
    id: "wk1",
    name: "w",
    type: "issue-wakeup",
    trigger: { type: "event", eventType: "issue:activity", eventSource: `issue:${issueId}` },
    payload: { issueId, instruction: "x", ...payload },
    config: { timeout: 1, maxRetries: 0, retryDelay: 0, runMissedOnStartup: false },
    notification: { onStart: false, onComplete: false, onError: true },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
}

/** A fire whose input was written to the rule before it was let through. */
const ACCEPTED = { fire: true, payload: { [WAKEUP_HELD_FLAG]: true } }

const event = (data: Record<string, unknown>) => ({ type: "issue:activity", data })
const activity = (issueId: string, over: Record<string, unknown> = {}) => ({
  issueId,
  subjectId: issueId,
  kind: "commented",
  ts: 1,
  actor: HUMAN,
  chain: [],
  summary: "comment",
  ...over,
})

function setup() {
  const held: IssueWakeupEvidence[][] = []
  const gate = createIssueWakeupFireGate({
    hold: async (_taskId, append) => {
      held.push(append([], { issueId: "i", instruction: "x" }))
    },
  })
  return { gate, held }
}

function adapter(sessions: string[] | null): IssueRunAdapter {
  return {
    id: "fake",
    kind: "agent-task",
    canRun: async () => ({ ok: true }),
    start: async () => {
      throw new Error("unused")
    },
    poll: async () => null,
    ...(sessions ? { sessionIds: async () => sessions } : {}),
  }
}

const activeRun = (issueId: string) =>
  claimIssueRun({
    status: "running",
    issueId,
    projectId: "w1",
    adapterId: "fake",
    kind: "agent-task",
    targetId: "t",
    by: HUMAN,
  })

it("fires on a matching event", async () => {
  const issue = await makeIssue()
  const { gate } = setup()
  await expect(
    gate(rule(issue.id, { match: { kinds: ["commented"] } }), event(activity(issue.id)))
  ).resolves.toEqual(ACCEPTED)
})

it("never fires on its own run's echo", async () => {
  const issue = await makeIssue()
  const { gate } = setup()
  await expect(
    gate(rule(issue.id), event(activity(issue.id, { originTaskId: "wk1" })))
  ).resolves.toEqual({ fire: false, reason: "own-run" })
})

it("does not fire when the match fails or the data is not issue activity", async () => {
  const issue = await makeIssue()
  const { gate } = setup()
  await expect(
    gate(rule(issue.id, { match: { kinds: ["status_changed"] } }), event(activity(issue.id)))
  ).resolves.toMatchObject({ fire: false, reason: "no-match" })
  await expect(gate(rule(issue.id), { type: "issue:activity" })).resolves.toMatchObject({
    fire: false,
    reason: "not-issue-activity",
  })
})

describe("children-done", () => {
  const children = (parentId: string, payload: Record<string, unknown> = {}) =>
    rule(parentId, {
      match: { kinds: ["child_status_changed", "child_stage_changed"] },
      condition: { kind: "children-done" },
      ...payload,
    })
  /** The platform rule as it is compiled now, listening for a child leaving too. */
  const rule_ = (parentId: string) =>
    rule(parentId, {
      match: { kinds: [...CHILDREN_DONE_KINDS] },
      condition: { kind: "children-done" },
    })
  const childMoved = (parentId: string, subjectId: string, from: string, to: string) =>
    event(activity(parentId, { kind: "child_status_changed", subjectId, from, to }))

  it("fires when the last child moves into a finished state, carrying the barrier", async () => {
    const parent = await makeIssue()
    await makeIssue({ parentId: parent.id, status: "done" })
    const b = await makeIssue({ parentId: parent.id, status: "canceled" })
    const { gate } = setup()
    await expect(
      gate(children(parent.id), childMoved(parent.id, b.id, "in_review", "canceled"))
    ).resolves.toEqual({
      fire: true,
      payload: { [WAKEUP_HELD_FLAG]: true, [WAKEUP_BARRIER_KEY]: { kind: "all" } },
    })
  })

  it("fires when the last unfinished child leaves and the rest are done (audit A12)", async () => {
    const parent = await makeIssue()
    await makeIssue({ parentId: parent.id, status: "done" })
    const { gate } = setup()
    const platform = rule_(parent.id)
    const left = (from: string, over: Record<string, unknown> = {}) =>
      event(activity(parent.id, { kind: "child_removed", subjectId: "gone", from, ...over }))
    await expect(gate(platform, left("todo"))).resolves.toEqual({
      fire: true,
      payload: { [WAKEUP_HELD_FLAG]: true, [WAKEUP_BARRIER_KEY]: { kind: "all" } },
    })
    // A finished child leaving changes nothing the parent waits on.
    await expect(gate(platform, left("done"))).resolves.toMatchObject({
      fire: false,
      reason: "condition-unmet",
    })
  })

  it("does not fire when the child that left was the last one", async () => {
    const parent = await makeIssue()
    const { gate } = setup()
    await expect(
      gate(
        rule_(parent.id),
        event(activity(parent.id, { kind: "child_removed", subjectId: "gone", from: "todo" }))
      )
    ).resolves.toMatchObject({ fire: false, reason: "condition-unmet" })
  })

  it("waits while a child is still open, and ignores changes among finished children", async () => {
    const parent = await makeIssue()
    const done = await makeIssue({ parentId: parent.id, status: "done" })
    const open = await makeIssue({ parentId: parent.id, status: "todo" })
    const { gate } = setup()
    await expect(
      gate(children(parent.id), childMoved(parent.id, open.id, "backlog", "todo"))
    ).resolves.toMatchObject({ fire: false, reason: "condition-unmet" })
    const { getDb } = await import("@/lib/db/schema")
    await getDb().issues.update(open.id, { status: "canceled", statusCategory: "canceled" })
    // Every child is finished, but this change was done → canceled: no advance.
    await expect(
      gate(children(parent.id), childMoved(parent.id, done.id, "canceled", "done"))
    ).resolves.toMatchObject({ fire: false, reason: "condition-unmet" })
  })

  it("hands off stage by stage on the platform rule", async () => {
    const parent = await makeIssue()
    const first = await makeIssue({ parentId: parent.id, status: "done", stage: 1 })
    await makeIssue({ parentId: parent.id, status: "todo", stage: 2 })
    const { gate } = setup()
    const platform = children(parent.id, { system: "children-done" })
    await expect(
      gate(platform, childMoved(parent.id, first.id, "in_review", "done"))
    ).resolves.toEqual({
      fire: true,
      payload: { [WAKEUP_HELD_FLAG]: true, [WAKEUP_BARRIER_KEY]: { kind: "stage", stage: 1 } },
    })
    // An author's rule without a stage waits for everything.
    await expect(
      gate(children(parent.id), childMoved(parent.id, first.id, "in_review", "done"))
    ).resolves.toMatchObject({ fire: false })
  })

  it("fires an author's stage rule, and when a stage change completes a stage", async () => {
    const parent = await makeIssue()
    await makeIssue({ parentId: parent.id, status: "done", stage: 1 })
    const moved = await makeIssue({ parentId: parent.id, status: "todo", stage: 2 })
    const { gate } = setup()
    const stageOne = children(parent.id, { condition: { kind: "children-done", stage: 1 } })
    // The open child left stage 1 for stage 2: stage 1 is finished now.
    const stageMove = event(
      activity(parent.id, {
        kind: "child_stage_changed",
        subjectId: moved.id,
        fromStage: 1,
        toStage: 2,
      })
    )
    await expect(gate(stageOne, stageMove)).resolves.toEqual({
      fire: true,
      payload: { [WAKEUP_HELD_FLAG]: true, [WAKEUP_BARRIER_KEY]: { kind: "stage", stage: 1 } },
    })
    // The same move reported from an unstaged start does not change stage 1.
    const fromUnstaged = event(
      activity(parent.id, {
        kind: "child_stage_changed",
        subjectId: moved.id,
        fromStage: null,
        toStage: 2,
      })
    )
    await expect(gate(stageOne, fromUnstaged)).resolves.toMatchObject({ fire: false })
  })

  it("holds the platform hand-off while the parent sits in backlog", async () => {
    const parent = await makeIssue({ status: "backlog" })
    const first = await makeIssue({ parentId: parent.id, status: "done", stage: 1 })
    await makeIssue({ parentId: parent.id, status: "todo", stage: 2 })
    const { gate, held } = setup()
    const platform = children(parent.id, { system: "children-done" })
    await expect(
      gate(platform, childMoved(parent.id, first.id, "in_review", "done"))
    ).resolves.toEqual({ fire: false, reason: "held-parent-in-backlog" })
    expect(held).toHaveLength(1)
    expect(held[0][0]).toMatchObject({ kind: "child_status_changed", subjectId: first.id })
    expect(held[0][0].summary).toMatch(/stage 1/)
    // An author's rule on the same parent is not held.
    const authored = children(parent.id, { condition: { kind: "children-done", stage: 1 } })
    await expect(
      gate(authored, childMoved(parent.id, first.id, "in_review", "done"))
    ).resolves.toMatchObject({ fire: true })
  })
})

describe("sub-issues that finish or leave together", () => {
  /** A gate over a rule row that keeps what is written to it. */
  function stored(task: ScheduledTask) {
    const row = { payload: { ...task.payload } as Record<string, unknown> }
    const gate = createIssueWakeupFireGate({
      hold: async (_taskId, change, notes = () => ({})) => {
        const deferred = change(
          (row.payload.deferred as IssueWakeupEvidence[]) ?? [],
          row.payload as Parameters<typeof change>[1]
        )
        row.payload = { ...row.payload, ...notes(), deferred }
      },
    })
    return {
      send: (data: ReturnType<typeof activity>) =>
        gate({ ...task, payload: { ...row.payload } }, event(data)),
      held: () => row.payload.deferred as IssueWakeupEvidence[],
    }
  }
  const platformRule = (parentId: string) =>
    rule(parentId, {
      system: "children-done",
      match: { kinds: [...CHILDREN_DONE_KINDS] },
      condition: { kind: "children-done" },
    })
  const finished = (parentId: string, child: { id: string }, ts: number) =>
    activity(parentId, {
      kind: "child_status_changed",
      subjectId: child.id,
      eventId: `e-${child.id}-${ts}`,
      from: "in_progress",
      to: "done",
      ts,
    })

  it("fires once for the batch, and again once one is reopened and finished", async () => {
    const parent = await makeIssue()
    const a = await makeIssue({ parentId: parent.id, status: "done" })
    const b = await makeIssue({ parentId: parent.id, status: "done" })
    const { send, held } = stored(platformRule(parent.id))
    const now = Date.now()
    await expect(send(finished(parent.id, a, now))).resolves.toMatchObject({ fire: true })
    await expect(send(finished(parent.id, b, now))).resolves.toEqual({
      fire: false,
      reason: "already-signalled",
    })
    expect(held()).toHaveLength(1)
    await expect(send(finished(parent.id, b, now + 60_000))).resolves.toMatchObject({ fire: true })
  })

  it("holds one hand-off, not two, for a parent in backlog", async () => {
    const parent = await makeIssue({ status: "backlog" })
    const a = await makeIssue({ parentId: parent.id, status: "done" })
    const b = await makeIssue({ parentId: parent.id, status: "done" })
    const { send, held } = stored(platformRule(parent.id))
    const now = Date.now()
    await send(finished(parent.id, a, now))
    await send(finished(parent.id, b, now))
    expect(held()).toHaveLength(1)
  })

  it("counts every sub-issue one departure names", async () => {
    const parent = await makeIssue()
    await makeIssue({ parentId: parent.id, status: "done" })
    const { send } = stored(platformRule(parent.id))
    const left = (departed: unknown[]) =>
      activity(parent.id, { kind: "child_removed", subjectId: "x", from: "done", departed })
    await expect(send(left([{ id: "x", status: "done" }]))).resolves.toMatchObject({ fire: false })
    await expect(
      send(
        left([
          { id: "x", status: "done" },
          { id: "y", status: "todo" },
        ])
      )
    ).resolves.toMatchObject({ fire: true })
  })
})

it("releases held inputs when the issue moves to an open project, not to a paused one", async () => {
  const paused = await createIssueProject({ projectId: "w1", name: "Paused", key: "PAU" })
  await updateIssueProject(paused.id, { status: "paused" })
  const deferred = (subjectId: string): IssueWakeupEvidence[] => [
    { kind: "commented", subjectId, ts: 0, summary: "held", chain: [] },
  ]
  const { gate } = setup()
  const agent: IssueActor = { kind: "agent", id: "char-1" }
  const open = await makeIssue({ assignee: agent })
  const stuck = await makeIssue({ assignee: agent, issueProjectId: paused.id })
  const moved = (issueId: string) =>
    gate(
      rule(issueId, { deferred: deferred(issueId), match: { kinds: ["commented"] } }),
      event(activity(issueId, { kind: "project_changed" }))
    )
  await expect(moved(open.id)).resolves.toEqual({
    fire: true,
    payload: { [WAKEUP_RELEASE_FLAG]: true },
  })
  await expect(moved(stuck.id)).resolves.toEqual({ fire: false, reason: "no-match" })
})

it("releases a held hand-off once when the parent leaves backlog, not on other moves", async () => {
  const parent = await makeIssue({ status: "todo" })
  const deferred: IssueWakeupEvidence[] = [
    { kind: "child_status_changed", subjectId: "c1", ts: 0, summary: "stage 1", chain: [] },
  ]
  const { gate } = setup()
  const task = rule(parent.id, {
    deferred,
    system: "children-done",
    match: { kinds: ["child_status_changed", "child_stage_changed"] },
    condition: { kind: "children-done" },
  })
  const moved = (from: string, to: string) =>
    event(activity(parent.id, { kind: "status_changed", from, to }))
  await expect(gate(task, moved("backlog", "todo"))).resolves.toEqual({
    fire: true,
    payload: { [WAKEUP_RELEASE_FLAG]: true },
  })
  await expect(gate(task, moved("todo", "in_review"))).resolves.toMatchObject({ fire: false })
})

it("fires an issue-finished rule only when the watched issue finished", async () => {
  const own = await makeIssue()
  const watched = await makeIssue({ status: "done" })
  const task = rule(own.id, {
    match: { kinds: ["status_changed"] },
    condition: { kind: "issue-finished", issueId: watched.id },
  })
  const { gate } = setup()
  const data = activity(watched.id, { kind: "status_changed", to: "done" })
  await expect(gate(task, event(data))).resolves.toEqual(ACCEPTED)
  await expect(gate(task, event({ ...data, to: "in_review" }))).resolves.toMatchObject({
    fire: false,
  })
})

it("fires a pr-merged rule only on a merge the issue's refs confirm", async () => {
  const { linkIssueExternal, recordIssuePullRequestState } = await import("@/lib/db/issues")
  const issue = await makeIssue()
  await linkIssueExternal(issue.id, { provider: "github-pr", externalId: "a/b#1" }, HUMAN)
  const task = rule(issue.id, {
    match: { kinds: ["pr_state_changed"] },
    condition: { kind: "pr-merged" },
  })
  const { gate } = setup()
  const merged = event(activity(issue.id, { kind: "pr_state_changed", prTo: "merged" }))
  // The event says merged but the ref does not (yet): no fire.
  await expect(gate(task, merged)).resolves.toMatchObject({ fire: false })
  await recordIssuePullRequestState(issue.id, "a/b#1", "merged", HUMAN)
  await expect(gate(task, merged)).resolves.toEqual(ACCEPTED)
  await expect(
    gate(task, event(activity(issue.id, { kind: "pr_state_changed", prTo: "closed" })))
  ).resolves.toMatchObject({ fire: false })
})

it("fires a pr-checks rule only on the outcome it waits for, on a PR still open", async () => {
  const { linkIssueExternal, recordIssuePullRequestChecks, recordIssuePullRequestState } =
    await import("@/lib/db/issues")
  const issue = await makeIssue()
  await linkIssueExternal(issue.id, { provider: "github-pr", externalId: "a/b#1" }, HUMAN)
  const anyResult = rule(issue.id, {
    match: { kinds: ["pr_checks_changed"] },
    condition: { kind: "pr-checks" },
  })
  const failingOnly = rule(issue.id, {
    match: { kinds: ["pr_checks_changed"] },
    condition: { kind: "pr-checks", result: "failing" },
  })
  const { gate } = setup()
  const passed = event(activity(issue.id, { kind: "pr_checks_changed", ciTo: "passing" }))
  // The event says passing but the ref does not (yet): no fire.
  await expect(gate(anyResult, passed)).resolves.toMatchObject({ fire: false })
  await recordIssuePullRequestChecks(issue.id, "a/b#1", "passing", HUMAN)
  await expect(gate(anyResult, passed)).resolves.toEqual(ACCEPTED)
  await expect(gate(failingOnly, passed)).resolves.toMatchObject({ fire: false })
  // Checks that only started are not an answer.
  await expect(
    gate(anyResult, event(activity(issue.id, { kind: "pr_checks_changed", ciTo: "pending" })))
  ).resolves.toMatchObject({ fire: false })
  await recordIssuePullRequestChecks(issue.id, "a/b#1", "failing", HUMAN)
  const failed = event(activity(issue.id, { kind: "pr_checks_changed", ciTo: "failing" }))
  await expect(gate(failingOnly, failed)).resolves.toEqual(ACCEPTED)
  // A PR merged meanwhile: its last CI is history.
  await recordIssuePullRequestState(issue.id, "a/b#1", "merged", HUMAN)
  await expect(gate(failingOnly, failed)).resolves.toMatchObject({ fire: false })
})

describe("an active run on the issue", () => {
  it("lets the fire through when the run has a session to steer", async () => {
    registerIssueRunAdapter(adapter(["s1"]))
    const issue = await makeIssue()
    await activeRun(issue.id)
    const { gate, held } = setup()
    await expect(gate(rule(issue.id), event(activity(issue.id)))).resolves.toEqual(ACCEPTED)
    // Written to the rule first: it survives until it is delivered.
    expect(held).toEqual([[expect.objectContaining({ kind: "commented" })]])
  })

  it("holds the input instead of firing when the run cannot take it", async () => {
    registerIssueRunAdapter(adapter(null))
    const issue = await makeIssue()
    await activeRun(issue.id)
    const { gate, held } = setup()
    await expect(gate(rule(issue.id), event(activity(issue.id)))).resolves.toMatchObject({
      fire: false,
      reason: "held-for-active-run",
    })
    expect(held[0]).toHaveLength(1)
    expect(held[0]![0]).toMatchObject({ kind: "commented", subjectId: issue.id })
  })

  it("says in the held input which sub-issue hand-off it was", async () => {
    registerIssueRunAdapter(adapter(null))
    const parent = await makeIssue()
    const child = await makeIssue({ parentId: parent.id, status: "done" })
    await activeRun(parent.id)
    const { gate, held } = setup()
    const task = rule(parent.id, {
      match: { kinds: ["child_status_changed"] },
      condition: { kind: "children-done" },
    })
    const data = activity(parent.id, {
      kind: "child_status_changed",
      subjectId: child.id,
      from: "todo",
      to: "done",
      summary: "status todo → done",
    })
    await expect(gate(task, event(data))).resolves.toMatchObject({ reason: "held-for-active-run" })
    expect(held[0]![0]!.summary).toBe("status todo → done — All sub-issues are finished.")
  })
})

it("releases held inputs when the issue is accepted out of triage, not when it enters", async () => {
  const issue = await makeIssue()
  const deferred: IssueWakeupEvidence[] = [
    { kind: "commented", subjectId: issue.id, ts: 0, summary: "held", chain: [] },
  ]
  const { gate } = setup()
  const task = rule(issue.id, { deferred, match: { kinds: ["commented"] } })
  await expect(
    gate(task, event(activity(issue.id, { kind: "triage_changed", triageTo: null })))
  ).resolves.toEqual({ fire: true, payload: { [WAKEUP_RELEASE_FLAG]: true } })
  await expect(
    gate(task, event(activity(issue.id, { kind: "triage_changed", triageTo: "pending" })))
  ).resolves.toMatchObject({ fire: false })
})

it("releases held inputs when the blocking run is cancelled", async () => {
  const issue = await makeIssue()
  const deferred: IssueWakeupEvidence[] = [
    { kind: "commented", subjectId: issue.id, ts: 0, summary: "held", chain: [] },
  ]
  const { gate } = setup()
  const settle = activity(issue.id, {
    kind: "run_cancelled",
    originTaskId: "wk1",
    actor: undefined,
  })
  await expect(gate(rule(issue.id, { deferred }), event(settle))).resolves.toEqual({
    fire: true,
    payload: { [WAKEUP_RELEASE_FLAG]: true },
  })
})

it("releases held inputs when the blocking run settles, even its own", async () => {
  const issue = await makeIssue()
  const deferred: IssueWakeupEvidence[] = [
    { kind: "commented", subjectId: issue.id, ts: 0, summary: "held", chain: [] },
  ]
  const { gate } = setup()
  const settle = activity(issue.id, {
    kind: "run_succeeded",
    originTaskId: "wk1",
    actor: undefined,
  })
  await expect(gate(rule(issue.id, { deferred }), event(settle))).resolves.toEqual({
    fire: true,
    payload: { [WAKEUP_RELEASE_FLAG]: true },
  })
})

it("does not fire again for an input the rule already holds (D12)", async () => {
  const issue = await makeIssue()
  const deferred: IssueWakeupEvidence[] = [
    { kind: "commented", subjectId: issue.id, eventId: "e1", ts: 1, summary: "x", chain: [] },
  ]
  let held: IssueWakeupEvidence[] = deferred
  const gate = createIssueWakeupFireGate({
    hold: async (_taskId, change) => {
      held = change(held, { issueId: issue.id, instruction: "x" })
    },
  })
  await expect(
    gate(rule(issue.id, { deferred }), event(activity(issue.id, { eventId: "e1" })))
  ).resolves.toEqual({ fire: false, reason: "already-held" })
  expect(held).toEqual(deferred)
})

it("sends a matching settle event out with what it releases", async () => {
  const issue = await makeIssue()
  const deferred: IssueWakeupEvidence[] = [
    { kind: "commented", subjectId: issue.id, ts: 0, summary: "held", chain: [] },
  ]
  const { gate, held } = setup()
  const task = rule(issue.id, { deferred, match: { kinds: ["commented", "run_failed"] } })
  await expect(
    gate(task, event(activity(issue.id, { kind: "run_failed", eventId: "e2" })))
  ).resolves.toEqual({ fire: true, payload: { [WAKEUP_RELEASE_FLAG]: true } })
  expect(held).toEqual([[expect.objectContaining({ kind: "run_failed", eventId: "e2" })]])
})

it("answers a condition from the state now, without an event (R01)", async () => {
  const { getDb } = await import("@/lib/db/schema")
  const parent = await makeIssue()
  const child = await makeIssue({ parentId: parent.id, status: "done" })
  const payload = (condition: Record<string, unknown>) =>
    rule(parent.id, { condition }).payload as Parameters<typeof wakeupConditionNow>[0]
  await expect(wakeupConditionNow(payload({ kind: "children-done" }))).resolves.toEqual({
    holds: true,
    barrier: { kind: "all" },
  })
  const finished = payload({ kind: "issue-finished", issueId: child.id })
  await expect(wakeupConditionNow(finished)).resolves.toEqual({ holds: true })
  await getDb().issues.update(child.id, { status: "todo", statusCategory: "unstarted" })
  await expect(wakeupConditionNow(payload({ kind: "children-done" }))).resolves.toEqual({
    holds: false,
  })
  await expect(wakeupConditionNow(finished)).resolves.toEqual({ holds: false })
})
