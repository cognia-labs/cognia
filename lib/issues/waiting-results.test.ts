/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import type { AgentTask } from "@/types/agent/agent-task"
import type { Issue, IssueRun } from "@cognia/plugin-contract/types/issues/index"
import { listWaitingResults } from "./waiting-results"

const issue = (id: string, over: Partial<Issue> = {}) =>
  ({
    id,
    identifier: id.toUpperCase(),
    title: `Issue ${id}`,
    status: "in_review",
    statusCategory: "started",
    labelIds: [],
    blockedBy: [],
    ...over,
  }) as unknown as Issue
const issueRun = (id: string, issueId: string, targetId: string, over: Partial<IssueRun> = {}) =>
  ({
    id,
    issueId,
    targetId,
    kind: "agent-task",
    status: "succeeded",
    startedAt: 1,
    updatedAt: 5,
    artifacts: [],
    ...over,
  }) as unknown as IssueRun
const boardTask = (id: string, over: Partial<AgentTask> = {}) =>
  ({
    id,
    agentId: "a",
    title: `Task ${id}`,
    status: "review",
    dependencies: [],
    updatedAt: 7,
    ...over,
  }) as unknown as AgentTask

beforeEach(async () => {
  const db = getDb()
  await Promise.all([db.issues, db.issueRuns, db.agentTasks].map((table) => table.clear()))
}, 30_000)

describe("results nobody judged", () => {
  const listed = async () =>
    (await listWaitingResults())
      .map((result) => (result.kind === "issue" ? result.issueId : result.taskId))
      .sort()

  it("lists an issue and the board task behind it once, as the issue", async () => {
    await getDb().issues.bulkPut([issue("i-task"), issue("i-squad")])
    await getDb().issueRuns.bulkPut([
      issueRun("r1", "i-task", "t-issue", { summary: "Fixed the login", endedAt: 6 }),
      issueRun("r2", "i-squad", "squad", { kind: "agent-team" }),
    ])
    await getDb().agentTasks.bulkPut([
      boardTask("t-issue"),
      boardTask("t-own", { resultPreview: "Wrote the notes" }),
      boardTask("t-busy", { status: "in_progress" }),
    ])
    expect(await listed()).toEqual(["i-squad", "i-task", "t-own"])
    expect(await listWaitingResults()).toEqual(
      expect.arrayContaining([
        {
          kind: "issue",
          issueId: "i-task",
          runId: "r1",
          title: "I-TASK: Issue i-task",
          preview: "Fixed the login",
          since: 6,
        },
        {
          kind: "agent_task",
          taskId: "t-own",
          agentId: "a",
          title: "Task t-own",
          preview: "Wrote the notes",
          since: 7,
        },
      ])
    )
  })

  it("asks only about the newest run, and not again once it is judged", async () => {
    await getDb().issues.bulkPut([issue("i-again"), issue("i-judged"), issue("i-none")])
    await getDb().issueRuns.bulkPut([
      issueRun("old", "i-again", "t"),
      issueRun("new", "i-again", "t", { startedAt: 2, status: "running" }),
      issueRun("done", "i-judged", "t2", {
        verdict: { outcome: "accepted", by: { kind: "human" }, at: 1 },
      }),
    ])
    expect(await listed()).toEqual([])
  })

  it("keeps asking when a later run failed, was cancelled or only checked in", async () => {
    const later: Partial<IssueRun>[] = [
      { status: "failed" },
      { status: "cancelled" },
      { checkedIn: true },
    ]
    await getDb().issues.bulkPut(later.map((_run, index) => issue(`i-${index}`)))
    await getDb().issueRuns.bulkPut(
      later.flatMap((over, index) => [
        issueRun(`first-${index}`, `i-${index}`, `t-${index}`),
        issueRun(`later-${index}`, `i-${index}`, "x", { startedAt: 2, ...over }),
      ])
    )
    expect(await listed()).toEqual(["i-0", "i-1", "i-2"])
  })

  it("lists the card of an earlier run beside the issue's newer result", async () => {
    await getDb().issues.put(issue("i-again"))
    await getDb().issueRuns.bulkPut([
      issueRun("old", "i-again", "t-old"),
      issueRun("new", "i-again", "t-new", { startedAt: 2 }),
    ])
    await getDb().agentTasks.bulkPut([boardTask("t-old"), boardTask("t-new")])
    expect(await listed()).toEqual(["i-again", "t-old"])
  })

  it("leaves a delivery's work to the delivery, and a finished issue alone", async () => {
    await getDb().issues.bulkPut([
      issue("i-delivery"),
      issue("i-done", { status: "done", statusCategory: "completed" }),
    ])
    await getDb().issueRuns.bulkPut([
      issueRun("r1", "i-delivery", "t-delivery", { parentRunId: "root" }),
      issueRun("r2", "i-done", "t-done"),
    ])
    await getDb().agentTasks.bulkPut([
      boardTask("t-delivery"),
      boardTask("t-child", { parentRunId: "root" }),
      boardTask("t-done"),
    ])
    expect(await listed()).toEqual([])
  })

  it("keeps a result whose issue somebody moved out of review", async () => {
    await getDb().issues.put(issue("i-moved", { status: "in_progress" }))
    await getDb().issueRuns.put(issueRun("r", "i-moved", "t"))
    await getDb().agentTasks.put(boardTask("t"))
    expect(await listed()).toEqual(["i-moved"])
  })
})
