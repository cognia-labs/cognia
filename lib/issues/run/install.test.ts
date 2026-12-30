/**
 * @jest-environment jsdom
 */

let mockHostCopy = false
jest.mock("@/lib/execution/dispatch-transport", () => ({
  ...jest.requireActual("@/lib/execution/dispatch-transport"),
  isHostCopy: () => mockHostCopy,
}))

import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  beginAgentTaskAttempt,
  createAgentTask,
  judgeAgentTaskAttempt,
  linkAgentTaskAttemptExecutionRun,
  settleAgentTaskAttempt,
} from "@/lib/db/agent-tasks"
import { createAgentTeamRun } from "@/lib/db/agent-team-runtime"
import { getDb } from "@/lib/db/schema"
import { createIssueProject } from "@/lib/db/issue-projects"
import { createIssue, getIssue, moveIssue } from "@/lib/db/issues"
import { claimIssueRun, getIssueRun, listIssueRuns } from "@/lib/db/issue-runs"
import {
  ISSUE_RUN_RECONCILE_INTERVAL_MS,
  __resetIssueRunBridgeForTesting,
  engineChangeSignature,
  installIssueRunBridge,
} from "./install"
import { judgeIssueRunResult } from "@/lib/issues/verdict"
import {
  IssueRunRegistry,
  cancelIssueRun,
  resetIssueRunRegistry,
  settleIssueRunAndIssue,
} from "./registry"
import { AGENT_TASK_RUN_ADAPTER_ID } from "./agent-task-adapter"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(() => {
  mockHostCopy = false
  __resetIssueRunBridgeForTesting()
  resetIssueRunRegistry()
})

const HUMAN = { kind: "human" } as const

let containerId: string | undefined
beforeEach(() => {
  containerId = undefined
})

async function seedIssue() {
  containerId ??= (await createIssueProject({ projectId: "w1", name: "M", key: "MERC" })).id
  return createIssue({
    projectId: "w1",
    issueProjectId: containerId,
    title: "x",
    createdBy: HUMAN,
    status: "in_progress",
  })
}

const flush = (ms = 350) => new Promise((resolve) => setTimeout(resolve, ms))

describe("engineChangeSignature", () => {
  it("encodes active runs plus the engine rows they point at", async () => {
    expect(await engineChangeSignature()).toBe("runs:0:0")
    const issue = await seedIssue()
    const second = await seedIssue()
    const third = await seedIssue()
    const fourth = await seedIssue()
    const task = await createAgentTask({
      id: "agent-task:1",
      agentId: "c",
      title: "t",
      description: "",
    })
    await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: task.id,
      by: HUMAN,
    })
    await claimIssueRun({
      status: "running",
      issueId: second.id,
      projectId: "w1",
      adapterId: "github-loop",
      kind: "github-loop",
      targetId: "job-missing",
      by: HUMAN,
    })
    // A claim still waiting for its engine points at nothing.
    await claimIssueRun({
      issueId: third.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      by: HUMAN,
    })
    await createAgentTeamRun({
      id: "run_team_1",
      teamId: "team-1",
      objective: "o",
      status: "needs_input",
      priority: 0,
      decisionVersion: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    await claimIssueRun({
      status: "running",
      issueId: fourth.id,
      projectId: "w1",
      adapterId: "agent-team",
      kind: "agent-team",
      targetId: "team-1",
      targetRef: { taskId: "tt-1", squadRunId: "run_team_1" },
      by: HUMAN,
    })
    expect(await engineChangeSignature()).toBe(
      "runs:4:3|task:agent-task:1:pending:1|squad:run_team_1:needs_input"
    )
  })

  it("changes when an attempt of a task in a run tree links its child run", async () => {
    const issue = await seedIssue()
    const task = await createAgentTask({
      id: "agent-task:tree",
      agentId: "c",
      title: "t",
      description: "",
      parentRunId: "execution:delegation:d1",
    })
    await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: task.id,
      by: HUMAN,
    })
    const attempt = await beginAgentTaskAttempt(task.id, { now: 5 })
    const before = await engineChangeSignature()
    expect(before).toContain(`attempt:${attempt.id}:`)
    await linkAgentTaskAttemptExecutionRun(attempt.id, "execution:job:agent-task:x", 6)
    const after = await engineChangeSignature()
    expect(after).not.toBe(before)
    expect(after).toContain(`attempt:${attempt.id}:execution:job:agent-task:x`)
  })
})

describe("installIssueRunBridge", () => {
  it("registers the three adapters, is idempotent, and disposes cleanly", () => {
    const registry = new IssueRunRegistry()
    const dispose = installIssueRunBridge({ registry, subscribeTeamStore: false })
    expect(
      registry
        .list()
        .map((a) => a.id)
        .sort()
    ).toEqual(["agent-task", "agent-team", "github-loop"])
    expect(installIssueRunBridge({ registry, subscribeTeamStore: false })).toBe(dispose)
    dispose()
    dispose()
    // After dispose a fresh install is a new bridge.
    const again = installIssueRunBridge({ registry, subscribeTeamStore: false })
    expect(again).not.toBe(dispose)
    again()
    expect(ISSUE_RUN_RECONCILE_INTERVAL_MS).toBe(60_000)
  })

  it("settles a run at boot (reload recovery) and when the engine row changes", async () => {
    const registry = new IssueRunRegistry()
    const issue = await seedIssue()
    const task = await createAgentTask({
      id: "agent-task:boot",
      agentId: "c",
      title: "t",
      description: "",
      approvalPolicy: "auto",
    })
    // The task already finished while the app was away (written the way the
    // scheduler executor settles it — a direct row update, not a human move).
    await getDb().agentTasks.update(task.id, { status: "completed", revision: 2 })
    const finished = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: task.id,
      by: HUMAN,
    })

    const errors: unknown[] = []
    const dispose = installIssueRunBridge({
      registry,
      subscribeTeamStore: false,
      onError: (e) => errors.push(e),
    })
    await flush()
    expect((await getIssueRun(finished.id))!.status).toBe("succeeded")
    expect((await getIssue(issue.id))!.status).toBe("in_review")

    // A second issue whose task finishes later: the liveQuery watcher fires.
    const issue2 = await createIssue({
      projectId: "w1",
      issueProjectId: issue.issueProjectId,
      title: "y",
      createdBy: HUMAN,
      status: "in_progress",
    })
    const task2 = await createAgentTask({
      id: "agent-task:live",
      agentId: "c",
      title: "t2",
      description: "",
      approvalPolicy: "auto",
    })
    const live = await claimIssueRun({
      status: "running",
      issueId: issue2.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: task2.id,
      by: HUMAN,
    })
    await flush()
    expect((await getIssueRun(live.id))!.status).toBe("running")
    await getDb().agentTasks.update(task2.id, { status: "failed", revision: 2 })
    await flush(600)
    expect((await getIssueRun(live.id))!.status).toBe("failed")
    expect((await getIssue(issue2.id))!.status).toBe("in_review")
    expect(errors).toEqual([])
    dispose()
  })

  it("completes an accepted issue when its last sub-issue finishes", async () => {
    const issue = await seedIssue()
    const child = await createIssue({
      projectId: "w1",
      issueProjectId: issue.issueProjectId,
      parentId: issue.id,
      title: "part",
      createdBy: HUMAN,
      status: "todo",
    })
    const run = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "agent-team",
      kind: "agent-team",
      targetId: "team",
      by: HUMAN,
    })
    await settleIssueRunAndIssue(run.id, { status: "succeeded" })
    await expect(
      judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: HUMAN })
    ).resolves.toMatchObject({ issue: { wait: "sub-issues" } })
    expect(await engineChangeSignature()).toContain(`child:${child.id}:unstarted`)

    const errors: unknown[] = []
    const dispose = installIssueRunBridge({
      registry: new IssueRunRegistry(),
      subscribeTeamStore: false,
      onError: (error) => errors.push(error),
    })
    await flush()
    expect((await getIssue(issue.id))!.status).toBe("in_review")
    await moveIssue({ id: child.id, to: "done", by: HUMAN })
    await flush(600)
    expect((await getIssue(issue.id))!.status).toBe("done")
    expect(errors).toEqual([])
    dispose()
  })

  it("completes nothing on a device that holds a copy of the tracker", async () => {
    mockHostCopy = true
    const issue = await seedIssue()
    const run = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "agent-team",
      kind: "agent-team",
      targetId: "team",
      by: HUMAN,
    })
    await settleIssueRunAndIssue(run.id, { status: "succeeded" })
    // Accepted on the Host, whose open sub-issue has not arrived here.
    await getDb().issues.update(issue.id, {
      status: "in_review",
      acceptedResult: { runId: run.id, by: HUMAN, at: 1 },
    })
    const dispose = installIssueRunBridge({
      registry: new IssueRunRegistry(),
      subscribeTeamStore: false,
    })
    await flush()
    expect((await getIssue(issue.id))!.status).toBe("in_review")
    dispose()
  })

  it("carries a verdict given on the card to the run it settles later", async () => {
    const issue = await seedIssue()
    const task = await createAgentTask({
      id: "agent-task:early",
      agentId: "c",
      projectId: "w1",
      title: "t",
      description: "",
    })
    await beginAgentTaskAttempt(task.id, { id: "early" })
    const run = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: task.id,
      by: HUMAN,
    })
    await settleAgentTaskAttempt("early", { status: "completed", result: "Answer" })
    await judgeAgentTaskAttempt({
      taskId: task.id,
      attemptId: "early",
      outcome: "accepted",
      by: HUMAN,
    })

    const dispose = installIssueRunBridge({
      registry: new IssueRunRegistry(),
      subscribeTeamStore: false,
    })
    await flush()
    expect((await getIssueRun(run.id))?.verdict).toMatchObject({ outcome: "accepted" })
    expect((await getIssue(issue.id))!.status).toBe("done")
    dispose()
  })

  it("does not turn an unconfirmed stop into a retry loop through its own writes", async () => {
    const registry = new IssueRunRegistry()
    const issue = await seedIssue()
    const dispose = installIssueRunBridge({ registry, subscribeTeamStore: false })
    const cancel = jest.fn(async () => {
      throw new Error("not confirmed")
    })
    registry.register({
      ...registry.get(AGENT_TASK_RUN_ADAPTER_ID)!,
      cancel,
      poll: async () => null,
    })
    const run = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: "agent-task:stuck",
      by: HUMAN,
    })
    await flush()
    await expect(cancelIssueRun(run.id, registry)).rejects.toThrow("not confirmed")
    await flush(1_500)
    // The request itself, plus at most the pass the claim scheduled. Each
    // failed retry rewrites the run row, which re-emits the live query.
    expect(cancel.mock.calls.length).toBeLessThanOrEqual(2)
    expect((await getIssueRun(run.id))!.stopUnconfirmed).toBeDefined()
    dispose()
  })

  it("repairs an issue an interrupted settle stranded in in_progress, at boot", async () => {
    const registry = new IssueRunRegistry()
    const issue = await seedIssue()
    const stranded = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: "agent-task:gone",
      by: HUMAN,
      now: Date.now() - 1_000,
    })
    const { applyRuntimeIssueStatus } = await import("@/lib/db/issues")
    const { settleIssueRun } = await import("@/lib/db/issue-runs")
    // The seed starts the issue in in_progress; move it the way a run would.
    await getDb().issues.update(issue.id, { status: "todo", statusCategory: "unstarted" })
    await applyRuntimeIssueStatus(issue.id, "in_progress", HUMAN)
    await settleIssueRun(stranded.id, { status: "succeeded" })

    const dispose = installIssueRunBridge({ registry, subscribeTeamStore: false })
    await flush()
    expect((await getIssue(issue.id))!.status).toBe("in_review")
    dispose()
  })

  it("routes reconcile failures to onError instead of throwing", async () => {
    const registry = new IssueRunRegistry()
    const errors: unknown[] = []
    const dispose = installIssueRunBridge({
      registry,
      subscribeTeamStore: false,
      onError: (e) => errors.push(e),
      intervalMs: 50,
    })
    // Sabotage the registry after install so the interval-driven reconcile trips.
    const brokenAdapter = registry.get("agent-task")!
    registry.register({
      ...brokenAdapter,
      poll: async () => {
        throw new Error("poll boom")
      },
    })
    const issue = await seedIssue()
    await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: AGENT_TASK_RUN_ADAPTER_ID,
      kind: "agent-task",
      targetId: "agent-task:none",
      by: HUMAN,
    })
    await flush(400)
    // A poll error does not throw out of reconcile: the run stays active for
    // the next pass, and the failure reaches onError instead of being dropped.
    expect(errors.length).toBeGreaterThan(0)
    expect(errors.every((e) => e instanceof Error && e.message === "poll boom")).toBe(true)
    const runs = await listIssueRuns({ issueId: issue.id, activeOnly: true })
    expect(runs).toHaveLength(1)
    dispose()
  })
})
