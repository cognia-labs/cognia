import {
  beginAgentTaskAttempt,
  createAgentTask,
  getAgentTask,
  getAttemptInReview,
  judgeAgentTaskAttempt,
  listAgentTaskAttempts,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { createIssueProject } from "@/lib/db/issue-projects"
import {
  bindIssueRunDispatch,
  claimIssueRun,
  getIssueRun,
  settleIssueRun,
} from "@/lib/db/issue-runs"
import { listIssueEvents } from "@/lib/db/issue-events"
import {
  applyRuntimeIssueStatus,
  createIssue,
  getIssue,
  linkIssueExternal,
  moveIssue,
  recordIssuePullRequestState,
} from "@/lib/db/issues"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { IssueActor, IssueRunKind } from "@cognia/plugin-contract/types/issues/index"
import { syncActorFor } from "@cognia/plugin-contract/types/issues/index"
import {
  acceptedIssueWait,
  adoptTaskVerdict,
  completeAcceptedIssues,
  judgeIssueRunResult,
  judgeTaskResult,
} from "./verdict"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const ADA: IssueActor = { kind: "human", label: "Ada" }
const AGENT: IssueActor = { kind: "agent", id: "assistant" }
const GITHUB = syncActorFor("github")
let clock = 1_000

async function seedIssue(input: { parentId?: string } = {}) {
  const container =
    (await fixtureContainer) ??
    (await (fixtureContainer = createIssueProject({ projectId: "w1", name: "M", key: "MERC" })))
  return createIssue({
    projectId: "w1",
    issueProjectId: container.id,
    title: "x",
    createdBy: ADA,
    status: "todo",
    ...input,
  })
}
let fixtureContainer: ReturnType<typeof createIssueProject> | undefined
beforeEach(() => {
  fixtureContainer = undefined
})

/** One run of `issueId`, from claim to a delivered result, as the bridge does it. */
async function deliverRun(
  issueId: string,
  options: { kind?: IssueRunKind; targetId?: string; parentRunId?: string } = {}
) {
  const kind = options.kind ?? "agent-team"
  const run = await claimIssueRun({
    issueId,
    projectId: "w1",
    adapterId: kind,
    kind,
    by: ADA,
    now: (clock += 10),
    ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
  })
  await bindIssueRunDispatch(
    run.id,
    { targetId: options.targetId ?? "t", status: "running" },
    "todo"
  )
  await applyRuntimeIssueStatus(issueId, "in_progress", AGENT)
  await settleIssueRun(run.id, { status: "succeeded", summary: "Done" }, (clock += 10))
  await applyRuntimeIssueStatus(issueId, "in_review", AGENT)
  return run
}

/** A board task the issue started, with its first result waiting. */
async function deliverTask(issueId: string) {
  const task = await createAgentTask({
    agentId: "a",
    projectId: "w1",
    title: "Task",
    description: "",
  })
  await beginAgentTaskAttempt(task.id, { id: "one", now: (clock += 10) })
  await settleAgentTaskAttempt("one", { status: "completed", result: "Answer", now: clock })
  const run = await deliverRun(issueId, { kind: "agent-task", targetId: task.id })
  return { task, run }
}

const judgedEvents = async (issueId: string) =>
  (await listIssueEvents({ issueId })).filter((event) => event.kind === "result_judged")

describe("one acceptance for the board task and its issue", () => {
  it("given on the board, reaches the issue run and completes the issue", async () => {
    const issue = await seedIssue()
    const { task, run } = await deliverTask(issue.id)
    await expect(
      judgeTaskResult({ taskId: task.id, attemptId: "one", outcome: "accepted", by: ADA })
    ).resolves.toEqual({ ok: true, issue: { id: issue.id, wait: null } })
    expect(await getIssue(issue.id)).toMatchObject({ status: "done" })
    expect((await getIssueRun(run.id))?.verdict).toMatchObject({ outcome: "accepted", by: ADA })
    expect(await getAgentTask(task.id)).toMatchObject({ status: "completed" })
    expect(await judgedEvents(issue.id)).toHaveLength(1)
  })

  it("given on the issue, reaches the attempt", async () => {
    const issue = await seedIssue()
    const { task, run } = await deliverTask(issue.id)
    await judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    expect((await listAgentTaskAttempts(task.id))[0]).toMatchObject({
      status: "completed",
      verdict: { outcome: "accepted", by: ADA },
    })
    expect(await getAttemptInReview(task.id)).toBeUndefined()
  })

  it("given twice from two places, is recorded once", async () => {
    const issue = await seedIssue()
    const { task, run } = await deliverTask(issue.id)
    await judgeTaskResult({ taskId: task.id, attemptId: "one", outcome: "accepted", by: ADA })
    await expect(
      judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    ).resolves.toMatchObject({ ok: true })
    expect(await judgedEvents(issue.id)).toHaveLength(1)
  })

  it("writes nothing on either side when the attempt is not the one waiting", async () => {
    const issue = await seedIssue()
    const { task, run } = await deliverTask(issue.id)
    await expect(
      judgeTaskResult({ taskId: task.id, attemptId: "older", outcome: "accepted", by: ADA })
    ).resolves.toEqual({ ok: false, reason: "not-found" })
    expect((await getIssueRun(run.id))?.verdict).toBeUndefined()
    expect(await getIssue(issue.id)).toMatchObject({ status: "in_review" })
  })

  it("leaves a task nobody started from an issue alone", async () => {
    const task = await createAgentTask({ agentId: "a", title: "Solo", description: "" })
    await beginAgentTaskAttempt(task.id, { id: "solo" })
    await settleAgentTaskAttempt("solo", { status: "completed", result: "Answer" })
    await expect(
      judgeTaskResult({ taskId: task.id, attemptId: "solo", outcome: "accepted", by: ADA })
    ).resolves.toEqual({ ok: true })
  })
})

describe.each(["agent-team", "github-loop"] as const)("a %s run", (kind) => {
  it("ends without acceptance: the issue goes back and the reason stays", async () => {
    const issue = await seedIssue()
    const run = await deliverRun(issue.id, { kind })
    await judgeIssueRunResult({ runId: run.id, outcome: "ended", by: ADA, reason: "Wrong page" })
    expect(await getIssue(issue.id)).toMatchObject({ status: "todo" })
    expect((await getIssueRun(run.id))?.verdict).toMatchObject({
      outcome: "ended",
      reason: "Wrong page",
    })
    expect((await judgedEvents(issue.id))[0].payload).toMatchObject({ reason: "Wrong page" })
  })
})

it("answers a verdict on an older run as expired once a newer one delivered", async () => {
  const issue = await seedIssue()
  const first = await deliverRun(issue.id)
  await moveIssue({ id: issue.id, to: "todo", by: ADA })
  const second = await deliverRun(issue.id)
  await expect(
    judgeIssueRunResult({ runId: first.id, outcome: "accepted", by: ADA })
  ).resolves.toEqual({ ok: false, reason: "expired" })
  expect(await getIssue(issue.id)).toMatchObject({ status: "in_review" })
  expect((await getIssueRun(second.id))?.verdict).toBeUndefined()
})

it("leaves a delivery's run to the delivery", async () => {
  const issue = await seedIssue()
  const run = await deliverRun(issue.id, { parentRunId: "root" })
  await expect(
    judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
  ).resolves.toEqual({ ok: false, reason: "delivery-owned" })
})

describe("a result and the runs that came after it", () => {
  /** A run that ended without handing anything over. */
  async function laterRun(
    issueId: string,
    settle: Parameters<typeof settleIssueRun>[1] | null
  ): Promise<string> {
    const run = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-team",
      kind: "agent-team",
      by: ADA,
      now: (clock += 10),
    })
    await bindIssueRunDispatch(run.id, { targetId: "later", status: "running" }, "in_review")
    if (settle) await settleIssueRun(run.id, settle, (clock += 10))
    return run.id
  }

  it.each([
    ["failed", { status: "failed", error: "No model" }],
    ["was cancelled", { status: "cancelled" }],
    ["only checked in", { status: "succeeded", mode: "checkin", note: "Nothing new" }],
  ] as const)("still asks about it when a later run %s", async (_name, settle) => {
    const issue = await seedIssue()
    const delivered = await deliverRun(issue.id)
    await laterRun(issue.id, settle)
    await expect(moveIssue({ id: issue.id, to: "done", by: AGENT })).resolves.toBe(
      "acceptance-required"
    )
    await expect(
      judgeIssueRunResult({ runId: delivered.id, outcome: "accepted", by: ADA })
    ).resolves.toEqual({ ok: true, issue: { id: issue.id, wait: null } })
    expect((await getIssue(issue.id))?.status).toBe("done")
  })

  it("asks nobody on the issue while another run is at work", async () => {
    const issue = await seedIssue()
    const delivered = await deliverRun(issue.id)
    await laterRun(issue.id, null)
    await expect(
      judgeIssueRunResult({ runId: delivered.id, outcome: "accepted", by: ADA })
    ).resolves.toEqual({ ok: false, reason: "expired" })
  })

  it("keeps the acceptance through a check-in and completes on the merge", async () => {
    const pull = { provider: "github-pr", externalId: "o/r#5" } as const
    const issue = await seedIssue()
    await linkIssueExternal(issue.id, pull, ADA)
    const run = await deliverRun(issue.id)
    await judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })

    const checkIn = await claimIssueRun({
      issueId: issue.id,
      projectId: "w1",
      adapterId: "agent-team",
      kind: "agent-team",
      by: ADA,
      now: (clock += 10),
    })
    await bindIssueRunDispatch(checkIn.id, { targetId: "t", status: "running" }, "in_review")
    await applyRuntimeIssueStatus(issue.id, "in_progress", AGENT)
    await recordIssuePullRequestState(issue.id, pull.externalId, "merged", GITHUB)
    // Not while something works on it.
    await expect(completeAcceptedIssues()).resolves.toEqual([])
    await settleIssueRun(checkIn.id, { status: "succeeded", mode: "checkin" }, (clock += 10))
    await applyRuntimeIssueStatus(issue.id, "in_review", AGENT)
    await expect(completeAcceptedIssues()).resolves.toEqual([issue.id])
  })

  it("drops the acceptance once a later run delivers something else", async () => {
    const pull = { provider: "github-pr", externalId: "o/r#6" } as const
    const issue = await seedIssue()
    await linkIssueExternal(issue.id, pull, ADA)
    const run = await deliverRun(issue.id)
    await judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    await deliverRun(issue.id)
    await recordIssuePullRequestState(issue.id, pull.externalId, "merged", GITHUB)
    await expect(completeAcceptedIssues()).resolves.toEqual([])
    expect((await getIssue(issue.id))?.status).toBe("in_review")
  })

  it("settles the card of an earlier run without touching the issue", async () => {
    const issue = await seedIssue()
    const { task, run } = await deliverTask(issue.id)
    const newer = await deliverRun(issue.id)
    await expect(
      judgeTaskResult({ taskId: task.id, attemptId: "one", outcome: "accepted", by: ADA })
    ).resolves.toEqual({ ok: true })
    expect(await getAgentTask(task.id)).toMatchObject({ status: "completed" })
    expect((await getIssueRun(run.id))?.verdict).toMatchObject({ outcome: "accepted" })
    expect((await getIssueRun(newer.id))?.verdict).toBeUndefined()
    expect(await getIssue(issue.id)).toMatchObject({ status: "in_review" })
    expect((await getIssue(issue.id))?.acceptedResult).toBeUndefined()
  })

  it("remembers a card accepted while another run is at work, without moving the issue", async () => {
    const issue = await seedIssue()
    const { task, run } = await deliverTask(issue.id)
    const active = await laterRun(issue.id, null)
    await judgeTaskResult({ taskId: task.id, attemptId: "one", outcome: "accepted", by: ADA })
    expect(await getIssue(issue.id)).toMatchObject({
      status: "in_review",
      acceptedResult: { runId: run.id },
    })
    await expect(completeAcceptedIssues()).resolves.toEqual([])
    await settleIssueRun(active, { status: "cancelled" }, (clock += 10))
    await expect(completeAcceptedIssues()).resolves.toEqual([issue.id])
  })
})

describe("a card judged before the bridge read that its run ended", () => {
  it("gives the settled run the same verdict", async () => {
    const issue = await seedIssue()
    const { task, run } = await deliverTask(issue.id)
    await judgeAgentTaskAttempt({
      taskId: task.id,
      attemptId: "one",
      outcome: "ended",
      reason: "Wrong page",
      by: ADA,
      now: 77,
    })
    await adoptTaskVerdict(run.id)
    expect((await getIssueRun(run.id))?.verdict).toEqual({
      outcome: "ended",
      reason: "Wrong page",
      by: ADA,
      at: 77,
    })
    expect(await getIssue(issue.id)).toMatchObject({ status: "todo" })
    await adoptTaskVerdict(run.id)
    expect(await judgedEvents(issue.id)).toHaveLength(1)
  })

  it("leaves a run whose card nobody judged, or that has no card", async () => {
    const issue = await seedIssue()
    const { run } = await deliverTask(issue.id)
    await adoptTaskVerdict(run.id)
    expect((await getIssueRun(run.id))?.verdict).toBeUndefined()
    const other = await seedIssue()
    const squad = await deliverRun(other.id)
    await adoptTaskVerdict(squad.id)
    await adoptTaskVerdict("missing")
    expect((await getIssueRun(squad.id))?.verdict).toBeUndefined()
  })
})

describe("an accepted issue with something left to do", () => {
  const PULL = {
    provider: "github-pr",
    externalId: "o/r#1",
    url: "https://github.com/o/r/pull/1",
  }

  it("waits for the pull request and completes on the merge, once", async () => {
    const issue = await seedIssue()
    await linkIssueExternal(issue.id, PULL, ADA)
    await recordIssuePullRequestState(issue.id, PULL.externalId, "open", GITHUB)
    const run = await deliverRun(issue.id, { kind: "github-loop" })
    await expect(
      judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    ).resolves.toEqual({ ok: true, issue: { id: issue.id, wait: "merge" } })
    expect(await getIssue(issue.id)).toMatchObject({
      status: "in_review",
      acceptedResult: { runId: run.id, by: ADA },
    })
    await expect(completeAcceptedIssues()).resolves.toEqual([])

    await recordIssuePullRequestState(issue.id, PULL.externalId, "merged", GITHUB)
    await expect(completeAcceptedIssues()).resolves.toEqual([issue.id])
    await expect(completeAcceptedIssues()).resolves.toEqual([])
    const done = await getIssue(issue.id)
    expect(done?.status).toBe("done")
    expect(done?.acceptedResult).toBeUndefined()
  })

  it("stays with the person when the pull request is closed without merging", async () => {
    const issue = await seedIssue()
    await linkIssueExternal(issue.id, PULL, ADA)
    const run = await deliverRun(issue.id)
    await recordIssuePullRequestState(issue.id, PULL.externalId, "closed", GITHUB)
    await expect(
      judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    ).resolves.toMatchObject({ issue: { wait: "pull-request-closed" } })
    await expect(completeAcceptedIssues()).resolves.toEqual([])
    await expect(moveIssue({ id: issue.id, to: "done", by: ADA })).resolves.toBeNull()
  })

  it("waits for its last sub-issue", async () => {
    const issue = await seedIssue()
    const child = await seedIssue({ parentId: issue.id })
    const run = await deliverRun(issue.id)
    await expect(
      judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    ).resolves.toMatchObject({ issue: { wait: "sub-issues" } })
    await expect(acceptedIssueWait(issue.id)).resolves.toBe("sub-issues")
    await moveIssue({ id: child.id, to: "done", by: ADA })
    await expect(completeAcceptedIssues()).resolves.toEqual([issue.id])
    // Nothing is waited for once it is done, nor on an issue nobody accepted.
    await expect(acceptedIssueWait(issue.id)).resolves.toBeNull()
    await expect(acceptedIssueWait(child.id)).resolves.toBeNull()
  })

  it("does not complete behind the back of a person who took it out of review", async () => {
    const issue = await seedIssue()
    await linkIssueExternal(issue.id, PULL, ADA)
    const run = await deliverRun(issue.id)
    await judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    await moveIssue({ id: issue.id, to: "todo", by: ADA })
    await moveIssue({ id: issue.id, to: "in_review", by: ADA })
    await recordIssuePullRequestState(issue.id, PULL.externalId, "merged", GITHUB)
    await expect(completeAcceptedIssues()).resolves.toEqual([])
  })
})

describe("completing an issue whose result waits for a person", () => {
  it("is refused to an agent, and open to a person and to the synced tracker", async () => {
    const issue = await seedIssue()
    await deliverRun(issue.id)
    await expect(moveIssue({ id: issue.id, to: "done", by: AGENT })).resolves.toBe(
      "acceptance-required"
    )
    await expect(
      moveIssue({ id: issue.id, to: "done", by: { kind: "team", id: "t" } })
    ).resolves.toBe("acceptance-required")
    await expect(moveIssue({ id: issue.id, to: "done", by: GITHUB })).resolves.toBeNull()
    await moveIssue({ id: issue.id, to: "in_review", by: ADA })
    await expect(moveIssue({ id: issue.id, to: "done", by: ADA })).resolves.toBeNull()
  })

  it("is open to an agent after the person's verdict and after a check-in", async () => {
    const judged = await seedIssue()
    const run = await deliverRun(judged.id)
    await linkIssueExternal(judged.id, { provider: "github-pr", externalId: "o/r#9" }, ADA)
    await judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: ADA })
    await expect(moveIssue({ id: judged.id, to: "done", by: AGENT })).resolves.toBeNull()

    const looked = await seedIssue()
    const checkIn = await claimIssueRun({
      issueId: looked.id,
      projectId: "w1",
      adapterId: "agent-team",
      kind: "agent-team",
      by: ADA,
    })
    await settleIssueRun(checkIn.id, { status: "succeeded", mode: "checkin", note: "Nothing new" })
    await expect(moveIssue({ id: looked.id, to: "done", by: AGENT })).resolves.toBeNull()
  })
})
