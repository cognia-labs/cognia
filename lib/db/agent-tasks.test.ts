import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  addAgentTaskComment,
  beginAgentTaskAttempt,
  bindAgentTaskSchedule,
  createAgentTask,
  getAgentTask,
  getAttemptInReview,
  judgeAgentTaskAttempt,
  linkAgentTaskAttemptExecution,
  linkAgentTaskAttemptExecutionRun,
  listAgentTaskAttempts,
  listAgentTasks,
  listAgentTasksByProject,
  moveAgentTask,
  reconcileAgentTaskAttempts,
  removeAgentTaskDependency,
  reorderAgentTasks,
  settleAgentTaskAttempt,
} from "./agent-tasks"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("single-Agent task persistence", () => {
  it("creates and lists durable board cards per Agent", async () => {
    await createAgentTask({
      id: "task-1",
      agentId: "agent-a",
      title: "Research",
      description: "Find primary sources",
      priority: "high",
      approvalPolicy: "manual",
      now: 10,
    })
    await createAgentTask({
      id: "task-2",
      agentId: "agent-b",
      title: "Other",
      description: "Other",
      now: 11,
    })

    expect((await listAgentTasks("agent-a")).map((task) => task.id)).toEqual(["task-1"])
  })

  it("lists tasks by workspace, skipping rows that never carried a projectId", async () => {
    await createAgentTask({
      id: "w1-a",
      agentId: "a",
      projectId: "w1",
      title: "x",
      description: "",
    })
    await createAgentTask({
      id: "w1-b",
      agentId: "b",
      projectId: "w1",
      title: "y",
      description: "",
    })
    await createAgentTask({ id: "w2", agentId: "a", projectId: "w2", title: "z", description: "" })
    await createAgentTask({ id: "none", agentId: "a", title: "n", description: "" })
    expect((await listAgentTasksByProject("w1")).map((task) => task.id).sort()).toEqual([
      "w1-a",
      "w1-b",
    ])
    expect(await listAgentTasksByProject("w3")).toEqual([])
  })

  it("derives dependency blocking and refuses duplicate concurrent attempts", async () => {
    await createAgentTask({
      id: "dep",
      agentId: "agent-a",
      title: "Dependency",
      description: "",
      approvalPolicy: "auto",
    })
    await createAgentTask({
      id: "task",
      agentId: "agent-a",
      title: "Task",
      description: "",
      dependencies: ["dep"],
    })

    await expect(beginAgentTaskAttempt("task", { id: "attempt-1", now: 20 })).rejects.toThrow(
      /dependencies/
    )
    expect((await getAgentTask("task"))?.status).toBe("blocked")

    const depAttempt = await beginAgentTaskAttempt("dep", { id: "dep-attempt", now: 24 })
    await settleAgentTaskAttempt(depAttempt.id, { status: "completed", result: "done", now: 25 })

    const first = await beginAgentTaskAttempt("task", { id: "attempt-1", now: 26 })
    expect(first.attemptNo).toBe(1)
    await expect(beginAgentTaskAttempt("task", { id: "attempt-2", now: 27 })).rejects.toThrow(
      /already running/
    )
  })

  it("appends retry attempts and routes successful manual work through review", async () => {
    await createAgentTask({
      id: "task",
      agentId: "agent-a",
      title: "Task",
      description: "",
      approvalPolicy: "manual",
    })
    const first = await beginAgentTaskAttempt("task", { id: "attempt-1", now: 10 })
    await settleAgentTaskAttempt(first.id, {
      status: "failed",
      errorCode: "provider_error",
      errorMessage: "offline",
      now: 11,
    })
    await moveAgentTask("task", "pending", 12)
    const second = await beginAgentTaskAttempt("task", { id: "attempt-2", now: 13 })
    await settleAgentTaskAttempt(second.id, { status: "completed", result: "ok", now: 14 })

    expect((await listAgentTaskAttempts("task")).map((attempt) => attempt.status)).toEqual([
      "failed",
      "review",
    ])
    expect((await getAgentTask("task"))?.status).toBe("review")
  })

  it("keeps how the attempt's turn ended (ADR-0264 §5)", async () => {
    await createAgentTask({ id: "task", agentId: "agent-a", title: "Task", description: "" })
    const attempt = await beginAgentTaskAttempt("task", { id: "attempt-1", now: 10 })
    await settleAgentTaskAttempt(attempt.id, {
      status: "failed",
      errorCode: "agent_turn_incomplete",
      finishReason: "error_max_turns",
      now: 11,
    })
    expect((await listAgentTaskAttempts("task"))[0]).toMatchObject({
      status: "failed",
      finishReason: "error_max_turns",
    })
  })

  it("links Scheduler execution ids and reconciles orphaned running attempts", async () => {
    await createAgentTask({ id: "task", agentId: "agent-a", title: "Task", description: "" })
    const attempt = await beginAgentTaskAttempt("task", { id: "attempt-1", now: 10 })
    await linkAgentTaskAttemptExecution(attempt.id, "execution-1", 11)

    await reconcileAgentTaskAttempts(
      async (executionId) => (executionId === "execution-1" ? null : null),
      20
    )

    expect((await listAgentTaskAttempts("task"))[0]).toEqual(
      expect.objectContaining({ status: "interrupted", errorCode: "execution_missing" })
    )
    expect((await getAgentTask("task"))?.status).toBe("failed")
  })

  it("keeps a task's parent run and workspace, and links an attempt's child run (ADR-0264 §5)", async () => {
    const executionContext = {
      location: "managedWorktree" as const,
      projectId: "p1",
      projectRoot: "/worktree",
      taskWorkspace: { taskId: "task-workspace:bundle:b1", workspaceKey: "bundle:b1" },
    }
    const created = await createAgentTask({
      id: "task",
      agentId: "agent-a",
      title: "Task",
      description: "",
      parentRunId: " execution:delegation:d1 ",
      executionContext,
    })
    expect(created).toMatchObject({ parentRunId: "execution:delegation:d1", executionContext })
    const attempt = await beginAgentTaskAttempt("task", { id: "attempt-1", now: 10 })
    await linkAgentTaskAttemptExecutionRun(attempt.id, "execution:job:agent-task:e1", 11)
    expect((await listAgentTaskAttempts("task"))[0]).toMatchObject({
      executionRunId: "execution:job:agent-task:e1",
      updatedAt: 11,
    })
    await expect(linkAgentTaskAttemptExecutionRun("missing", "x")).rejects.toThrow(/not found/)
  })

  it("persists bounded comments on the card", async () => {
    await createAgentTask({ id: "task", agentId: "agent-a", title: "Task", description: "" })
    await addAgentTaskComment("task", { id: "comment-1", author: "user", text: "Review this" }, 10)
    expect((await getAgentTask("task"))?.comments).toEqual([
      { id: "comment-1", author: "user", text: "Review this", createdAt: 10 },
    ])
  })

  it("writes a same-column reorder in one go and bumps each moved card's revision", async () => {
    for (const id of ["a", "b", "c"]) {
      await createAgentTask({ id, agentId: "agent-a", title: id, description: "", now: 1 })
    }
    await reorderAgentTasks(
      [
        { id: "c", order: 0 },
        { id: "a", order: 1 },
        { id: "b", order: 2 },
      ],
      50
    )
    const rows = await listAgentTasks("agent-a")
    expect(rows.map((row) => [row.id, row.order, row.revision, row.updatedAt])).toEqual(
      expect.arrayContaining([
        ["a", 1, 2, 50],
        ["b", 2, 2, 50],
        ["c", 0, 2, 50],
      ])
    )
  })

  it("refuses a reorder naming a missing task or spanning two Agents, writing nothing", async () => {
    await createAgentTask({ id: "a", agentId: "agent-a", title: "a", description: "", now: 1 })
    await createAgentTask({ id: "x", agentId: "agent-b", title: "x", description: "", now: 1 })
    await expect(
      reorderAgentTasks([
        { id: "a", order: 3 },
        { id: "missing", order: 4 },
      ])
    ).rejects.toThrow("Agent task not found")
    await expect(
      reorderAgentTasks([
        { id: "a", order: 3 },
        { id: "x", order: 4 },
      ])
    ).rejects.toThrow("within one Agent")
    expect((await getAgentTask("a"))?.order).toBe(0)
    expect((await getAgentTask("x"))?.order).toBe(0)
  })

  it("treats an empty reorder as a no-op", async () => {
    await expect(reorderAgentTasks([])).resolves.toBeUndefined()
  })
})

describe("cross-column Agent task placement", () => {
  it("writes the preview's insertion position in the status transaction", async () => {
    for (const [index, id] of ["first", "second", "target", "moving"].entries()) {
      await createAgentTask({
        id,
        agentId: "agent-a",
        title: id,
        description: "",
        order: index === 3 ? 0 : index,
        now: index + 1,
      })
    }
    await createAgentTask({
      id: "other-agent",
      agentId: "agent-b",
      title: "Other",
      description: "",
      order: 7,
      now: 5,
    })
    const other = await getAgentTask("other-agent")
    await beginAgentTaskAttempt("moving", { now: 10 })
    await moveAgentTask("moving", "paused", 11)
    await moveAgentTask("moving", "pending", 12, { targetIndex: 2 })
    const rows = await listAgentTasks("agent-a")
    expect(rows.sort((a, b) => a.order - b.order).map((row) => row.id)).toEqual([
      "first",
      "second",
      "moving",
      "target",
    ])
    expect(rows.map((row) => row.order)).toEqual([0, 1, 2, 3])
    expect(await getAgentTask("other-agent")).toEqual(other)
  })
})

it("does not rewind an attempt that starts during Scheduler resume", async () => {
  await createAgentTask({ id: "race", agentId: "a", title: "race", description: "" })
  await beginAgentTaskAttempt("race", { id: "new-attempt" })
  const before = await getAgentTask("race")
  await expect(
    moveAgentTask("race", "pending", 100, { expectedStatus: "paused", targetIndex: 0 })
  ).resolves.toEqual(before)
  expect(await getAgentTask("race")).toEqual(before)
})

it("rejects a stale reorder spanning two status columns without partial writes", async () => {
  await createAgentTask({
    id: "pending",
    agentId: "a",
    title: "Pending",
    description: "",
    order: 3,
  })
  await createAgentTask({
    id: "running",
    agentId: "a",
    title: "Running",
    description: "",
    order: 4,
  })
  await beginAgentTaskAttempt("running")
  const before = await listAgentTasks("a")
  await expect(
    reorderAgentTasks([
      { id: "pending", order: 0 },
      { id: "running", order: 1 },
    ])
  ).rejects.toThrow("one column")
  expect(await listAgentTasks("a")).toEqual(before)
})

it("binds a schedule atomically, preserves the first winner, and refuses cancelled tasks (P2-01, R1-H2)", async () => {
  await createAgentTask({ id: "cas-task", agentId: "a", title: "CAS", description: "" })
  const [first, second] = await Promise.all([
    bindAgentTaskSchedule("cas-task", "sched-1", 100),
    bindAgentTaskSchedule("cas-task", "sched-2", 101),
  ])
  expect(first).toBe(second)
  const stored = await getAgentTask("cas-task")
  expect(stored?.scheduledTaskId).toBe(first)

  await createAgentTask({ id: "cancelled-task", agentId: "a", title: "Cancel", description: "" })
  await moveAgentTask("cancelled-task", "cancelled", 102)
  expect(await bindAgentTaskSchedule("cancelled-task", "sched-orphan", 103)).toBeNull()
  expect((await getAgentTask("cancelled-task"))?.scheduledTaskId).toBeUndefined()
})

const PERSON = { kind: "human", label: "Ada" } as const

/** Run one attempt of `taskId` to a result that waits for a person. */
async function deliver(taskId: string, attemptId: string, text: string, now: number) {
  await beginAgentTaskAttempt(taskId, { id: attemptId, now })
  return settleAgentTaskAttempt(attemptId, {
    status: "completed",
    result: JSON.stringify({ sessionId: `session-${attemptId}`, text }),
    now: now + 1,
  })
}

describe("a person's verdict on one attempt (ADR-0288 §3)", () => {
  beforeEach(async () => {
    await createAgentTask({ id: "task", agentId: "a", title: "Task", description: "", now: 1 })
    await deliver("task", "one", "First answer", 10)
  })

  it("records who accepted which attempt, on the attempt and the task together", async () => {
    const judged = await judgeAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      outcome: "accepted",
      by: PERSON,
      now: 20,
    })
    expect(judged).toMatchObject({ ok: true, task: { status: "completed", updatedAt: 20 } })
    expect((await listAgentTaskAttempts("task"))[0]).toMatchObject({
      status: "completed",
      verdict: { outcome: "accepted", by: PERSON, at: 20 },
      updatedAt: 20,
    })
  })

  it("answers a late approval of the first result as expired once the second is waiting", async () => {
    await judgeAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      outcome: "ended",
      by: PERSON,
      reason: "Wrong file",
      now: 20,
    })
    await moveAgentTask("task", "pending", 21)
    await deliver("task", "two", "Second answer", 30)
    const before = [await getAgentTask("task"), await listAgentTaskAttempts("task")]

    await expect(
      judgeAgentTaskAttempt({
        taskId: "task",
        attemptId: "one",
        outcome: "accepted",
        by: PERSON,
        now: 40,
      })
    ).resolves.toEqual({ ok: false, reason: "expired" })
    expect([await getAgentTask("task"), await listAgentTaskAttempts("task")]).toEqual(before)
    expect((await getAttemptInReview("task"))?.id).toBe("two")
  })

  it("keeps one verdict when the same answer arrives twice", async () => {
    const accept = { taskId: "task", attemptId: "one", outcome: "accepted", by: PERSON } as const
    await judgeAgentTaskAttempt({ ...accept, now: 20 })
    const before = await getAgentTask("task")
    await expect(judgeAgentTaskAttempt({ ...accept, now: 25 })).resolves.toMatchObject({
      ok: true,
      attempt: { verdict: { at: 20 } },
    })
    expect(await getAgentTask("task")).toEqual(before)
  })

  it("lets exactly one of two opposing answers through", async () => {
    const base = { taskId: "task", attemptId: "one", by: PERSON }
    const results = await Promise.all([
      judgeAgentTaskAttempt({ ...base, outcome: "accepted" }),
      judgeAgentTaskAttempt({ ...base, outcome: "ended", reason: "No" }),
    ])
    expect(results.map((result) => result.ok)).toEqual([true, false])
    expect(results[1]).toEqual({ ok: false, reason: "expired" })
    expect((await getAgentTask("task"))?.status).toBe("completed")
  })

  it("refuses an ending without a reason, an answer from an agent and a foreign attempt", async () => {
    const base = { taskId: "task", attemptId: "one", outcome: "ended", by: PERSON } as const
    await expect(judgeAgentTaskAttempt({ ...base, reason: "  " })).resolves.toEqual({
      ok: false,
      reason: "reason-required",
    })
    await expect(
      judgeAgentTaskAttempt({ ...base, outcome: "accepted", by: { kind: "agent", id: "a" } })
    ).resolves.toEqual({ ok: false, reason: "person-required" })
    await createAgentTask({ id: "other", agentId: "a", title: "Other", description: "" })
    await expect(
      judgeAgentTaskAttempt({ ...base, taskId: "other", reason: "No" })
    ).resolves.toEqual({ ok: false, reason: "not-found" })
    expect((await getAgentTask("task"))?.status).toBe("review")
  })

  it("cannot be bypassed by moving the card", async () => {
    await expect(moveAgentTask("task", "completed")).rejects.toThrow("verdict-required")
    expect((await getAgentTask("task"))?.status).toBe("review")
  })

  it("keeps the conversation and a preview of the answer", async () => {
    expect(await getAgentTask("task")).toMatchObject({ resultPreview: "First answer" })
    expect((await getAttemptInReview("task"))?.sessionId).toBe("session-one")
  })
})

it("leaves the acceptance of a delivery's attempt to the delivery", async () => {
  await createAgentTask({
    id: "task",
    agentId: "a",
    title: "Task",
    description: "",
    approvalPolicy: "manual",
    parentRunId: "execution:delegation:d1",
  })
  await deliver("task", "one", "Answer", 10)
  expect((await getAgentTask("task"))?.status).toBe("completed")
  expect(await getAttemptInReview("task")).toBeUndefined()
})

describe("tasks that wait for others", () => {
  beforeEach(async () => {
    for (const id of ["dep-1", "dep-2"]) {
      await createAgentTask({ id, agentId: "a", title: id, description: "" })
    }
    await createAgentTask({
      id: "next",
      agentId: "a",
      title: "Next",
      description: "",
      dependencies: ["dep-1", "dep-2"],
    })
  })

  const accept = async (taskId: string, now: number) => {
    await deliver(taskId, `${taskId}-attempt`, "ok", now)
    return judgeAgentTaskAttempt({
      taskId,
      attemptId: `${taskId}-attempt`,
      outcome: "accepted",
      by: PERSON,
      now: now + 2,
    })
  }

  it("unblock when the last dependency is accepted, and wait for a person to start them", async () => {
    await accept("dep-1", 10)
    expect((await getAgentTask("next"))?.status).toBe("blocked")
    await accept("dep-2", 20)
    expect(await getAgentTask("next")).toMatchObject({ status: "pending", latestAttemptNo: 0 })
  })

  it("can drop a cancelled dependency or be cancelled themselves", async () => {
    await moveAgentTask("dep-1", "cancelled")
    await accept("dep-2", 10)
    expect((await getAgentTask("next"))?.status).toBe("blocked")
    await expect(removeAgentTaskDependency("next", "dep-1", 30)).resolves.toMatchObject({
      status: "pending",
      dependencies: ["dep-2"],
      updatedAt: 30,
    })
    await createAgentTask({
      id: "stuck",
      agentId: "a",
      title: "Stuck",
      description: "",
      dependencies: ["next"],
    })
    await expect(moveAgentTask("stuck", "cancelled")).resolves.toMatchObject({
      status: "cancelled",
    })
  })

  it("cannot be created waiting for a cancelled task", async () => {
    await moveAgentTask("dep-1", "cancelled")
    await expect(
      createAgentTask({
        agentId: "a",
        title: "Never",
        description: "",
        dependencies: ["dep-1"],
      })
    ).rejects.toThrow("must not be cancelled")
  })

  it("are released at recovery when they were stored before anything told them", async () => {
    await accept("dep-1", 10)
    await accept("dep-2", 20)
    await getDb().agentTasks.update("next", { status: "blocked" })
    await reconcileAgentTaskAttempts(async () => null, 50)
    expect((await getAgentTask("next"))?.status).toBe("pending")
  })
})

it("keeps a result that arrived while recovery was looking for its execution", async () => {
  await createAgentTask({ id: "task", agentId: "a", title: "Task", description: "" })
  await beginAgentTaskAttempt("task", { id: "one", now: 10 })
  await linkAgentTaskAttemptExecution("one", "execution-1", 11)
  const reconciled = await reconcileAgentTaskAttempts(async () => {
    await settleAgentTaskAttempt("one", { status: "completed", result: "Done", now: 15 })
    return null
  }, 20)
  expect(reconciled).toEqual({ interrupted: [], settled: [] })
  expect((await listAgentTaskAttempts("task"))[0]).toMatchObject({
    status: "review",
    result: "Done",
  })
  expect((await getAgentTask("task"))?.status).toBe("review")
})

it("makes one card of a form submitted twice", async () => {
  const form = { id: "form", agentId: "a", title: "Once", description: "" }
  const [first, second] = await Promise.all([createAgentTask(form), createAgentTask(form)])
  expect(second).toEqual(first)
  expect(await listAgentTasks("a")).toHaveLength(1)
  await expect(createAgentTask({ ...form, agentId: "b" })).rejects.toThrow("already taken")
})
