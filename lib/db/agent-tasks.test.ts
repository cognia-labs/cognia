import { createExecutionRun, runEventJournal, semanticRunEvent } from "./execution-runs"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  addAgentTaskComment,
  agentTaskAttemptRunId,
  beginAgentTaskAttempt,
  bindAgentTaskSchedule,
  createAgentTask,
  getAgentTask,
  getAttemptInReview,
  judgeAgentTaskAttempt,
  listAgentTaskAttempts,
  listAgentTasks,
  listAgentTasksByProject,
  listAgentTasksStartedFrom,
  moveAgentTask,
  placeAgentTaskAttempt,
  prepareNextAgentTaskAttempt,
  reconcileAgentTaskAttempts,
  removeAgentTaskDependency,
  reorderAgentTasks,
  requestAgentTaskPause,
  settleAgentTaskAttempt,
  UNATTENDED_REWORK_LIMIT,
  unattendedReworks,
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

  it("remembers the conversation that asked for the work, and only then", async () => {
    const form = { agentId: "a", title: "x", description: "" }
    const dispatchedBy = { sessionId: "chat-1", runId: "run-1" }
    const { id } = await createAgentTask({ ...form, dispatchedBy })
    expect(await getAgentTask(id)).toMatchObject({ dispatchedBy })
    expect(await createAgentTask(form)).not.toHaveProperty("dispatchedBy")
  })

  it("lists what one conversation started, first to latest", async () => {
    const from = (sessionId: string, id: string, now: number) =>
      createAgentTask({
        id,
        agentId: "a",
        title: id,
        description: "",
        dispatchedBy: { sessionId },
        now,
      })
    await from("chat-1", "second", 20)
    await from("chat-2", "other", 15)
    await from("chat-1", "first", 10)
    await createAgentTask({ id: "by-hand", agentId: "a", title: "x", description: "" })
    expect((await listAgentTasksStartedFrom("chat-1")).map(({ id }) => id)).toEqual([
      "first",
      "second",
    ])
  })

  it("keeps the conversation that was made for the work, and only then", async () => {
    const form = { agentId: "a", title: "x", description: "" }
    const { id } = await createAgentTask({ ...form, conversationId: "chat-2" })
    expect(await getAgentTask(id)).toMatchObject({ conversationId: "chat-2" })
    expect(await createAgentTask(form)).not.toHaveProperty("conversationId")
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
    await beginAgentTaskAttempt("task", {
      id: "attempt-1",
      schedulerExecutionId: "execution-1",
      now: 10,
    })

    await reconcileAgentTaskAttempts(
      async (executionId) => (executionId === "execution-1" ? null : null),
      20
    )

    expect((await listAgentTaskAttempts("task"))[0]).toEqual(
      expect.objectContaining({ status: "interrupted", errorCode: "execution_missing" })
    )
    expect((await getAgentTask("task"))?.status).toBe("failed")
  })

  it("names an attempt's run with the attempt, before anything runs (ADR-0288 §1)", async () => {
    await createAgentTask({ id: "task", agentId: "agent-a", title: "Task", description: "" })
    const attempt = await beginAgentTaskAttempt("task", {
      id: "attempt-1",
      schedulerExecutionId: "execution-1",
      now: 10,
    })
    const stored = {
      schedulerExecutionId: "execution-1",
      executionRunId: agentTaskAttemptRunId("attempt-1"),
    }
    expect(attempt).toMatchObject(stored)
    expect((await listAgentTaskAttempts("task"))[0]).toMatchObject(stored)
  })

  it("records where an attempt runs as it becomes known", async () => {
    await createAgentTask({ id: "task", agentId: "agent-a", title: "Task", description: "" })
    await beginAgentTaskAttempt("task", { id: "attempt-1", now: 10 })
    await placeAgentTaskAttempt("attempt-1", { sessionId: "s1" }, 11)
    await placeAgentTaskAttempt("attempt-1", { model: "m1", providerId: "p1" }, 12)
    expect((await listAgentTaskAttempts("task"))[0]).toMatchObject({
      sessionId: "s1",
      model: "m1",
      providerId: "p1",
      updatedAt: 12,
    })
    await expect(placeAgentTaskAttempt("missing", { sessionId: "s1" })).rejects.toThrow(/not found/)
  })

  it("keeps a task's parent run and workspace (ADR-0264 §5)", async () => {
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

describe("an attempt the app left open", () => {
  const reconcile = async (
    execution: Awaited<ReturnType<Parameters<typeof reconcileAgentTaskAttempts>[0]>>
  ) => {
    await createAgentTask({ id: "task", agentId: "a", title: "Task", description: "" })
    await beginAgentTaskAttempt("task", { id: "one", schedulerExecutionId: "execution-1", now: 10 })
    const answer = await reconcileAgentTaskAttempts(async () => execution, 20)
    return {
      answer,
      attempt: (await listAgentTaskAttempts("task"))[0]!,
      status: (await getAgentTask("task"))!.status,
    }
  }

  it.each([
    ["delivery-uncertain", "agent_delivery_uncertain"],
    ["interrupted-on-restart", "agent_execution_interrupted"],
  ])("waits for a person when a restart cut it off (%s)", async (terminalReason, errorCode) => {
    const { answer, attempt, status } = await reconcile({
      status: "cancelled",
      terminalReason,
      output: { sessionId: "s1", promptSent: true },
      error: "Interrupted by app restart",
    })
    expect(answer).toEqual({ interrupted: ["one"], settled: [] })
    expect(attempt).toMatchObject({
      status: "interrupted",
      errorCode,
      errorMessage: "Interrupted by app restart",
    })
    // What the marker kept is not a result.
    expect(attempt.result).toBeUndefined()
    // A person can start a failed task again, not a cancelled one.
    expect(status).toBe("failed")
  })

  it("stays cancelled when somebody called it off", async () => {
    const { attempt, status } = await reconcile({
      status: "cancelled",
      terminalReason: "user-cancelled",
    })
    expect(attempt.status).toBe("cancelled")
    expect(status).toBe("cancelled")
  })

  it("takes the finished work it could not save from its execution", async () => {
    const { attempt, status } = await reconcile({
      status: "failed",
      terminalReason: "result-not-saved",
      output: { sessionId: "s1", text: "All done" },
      error: "disk full",
    })
    expect(attempt).toMatchObject({
      status: "failed",
      errorCode: "agent_result_not_saved",
      sessionId: "s1",
    })
    expect(JSON.parse(attempt.result!)).toMatchObject({ text: "All done" })
    expect(status).toBe("failed")
  })
})

it("keeps a result that arrived while recovery was looking for its execution", async () => {
  await createAgentTask({ id: "task", agentId: "a", title: "Task", description: "" })
  await beginAgentTaskAttempt("task", {
    id: "one",
    schedulerExecutionId: "execution-1",
    now: 10,
  })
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

describe("going on from an attempt (ADR-0288 §4, §8)", () => {
  const ada = { kind: "human" as const, label: "Ada" }

  async function deliver(id: string, over: Parameters<typeof settleAgentTaskAttempt>[1]) {
    await beginAgentTaskAttempt("task", { id, now: 10 })
    await settleAgentTaskAttempt(id, over)
  }
  beforeEach(() =>
    createAgentTask({
      id: "task",
      agentId: "agent-a",
      title: "Task",
      description: "",
      approvalPolicy: "manual",
    })
  )

  it("keeps every round of a result sent back twice: answer, reason and decision", async () => {
    await deliver("one", { status: "completed", result: "First", now: 11 })
    const back = await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      kind: "rework",
      by: ada,
      reason: " Add sources ",
      now: 12,
    })
    expect(back).toMatchObject({
      ok: true,
      attempt: { status: "failed", verdict: { outcome: "rework", reason: "Add sources" } },
      task: { status: "pending", nextAttempt: { attemptId: "one", reason: "Add sources" } },
    })
    await deliver("two", { status: "completed", result: "Second", now: 13 })
    await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "two",
      kind: "rework",
      by: ada,
      reason: "Shorter",
      now: 14,
    })
    await deliver("three", { status: "completed", result: "Third", now: 15 })
    await judgeAgentTaskAttempt({
      taskId: "task",
      attemptId: "three",
      outcome: "accepted",
      by: ada,
    })
    expect(
      (await listAgentTaskAttempts("task")).map((row) => [
        row.result,
        row.continues?.attemptId,
        row.continues?.reason,
        row.verdict?.outcome,
        row.verdict?.reason,
      ])
    ).toEqual([
      ["First", undefined, undefined, "rework", "Add sources"],
      ["Second", "one", "Add sources", "rework", "Shorter"],
      ["Third", "two", "Shorter", "accepted", undefined],
    ])
    expect((await getAgentTask("task"))?.nextAttempt).toBeUndefined()
  })

  it("sends back only the latest result, once, by a person and with a reason", async () => {
    await deliver("one", { status: "completed", result: "First", now: 11 })
    const input = { taskId: "task", attemptId: "one", kind: "rework" as const, by: ada }
    await expect(prepareNextAgentTaskAttempt(input)).resolves.toEqual({
      ok: false,
      reason: "reason-required",
    })
    await expect(
      prepareNextAgentTaskAttempt({ ...input, by: { kind: "team" }, reason: "x" })
    ).resolves.toEqual({ ok: false, reason: "person-required" })
    await expect(
      prepareNextAgentTaskAttempt({ ...input, attemptId: "gone", reason: "x" })
    ).resolves.toEqual({ ok: false, reason: "not-found" })
    await prepareNextAgentTaskAttempt({ ...input, reason: "Add sources" })
    // The start that followed was refused and the person presses again.
    await expect(
      prepareNextAgentTaskAttempt({ ...input, reason: "Add sources" })
    ).resolves.toMatchObject({ ok: true, task: { nextAttempt: { reason: "Add sources" } } })
    await deliver("two", { status: "completed", result: "Second", now: 13 })
    await expect(prepareNextAgentTaskAttempt({ ...input, reason: "x" })).resolves.toEqual({
      ok: false,
      reason: "expired",
    })
  })

  describe("sent back by an assistant (ADR-0288 §13)", () => {
    const assistant = { kind: "agent" as const, id: "helper" }
    const sendBack = (attemptId: string, over: { confirmed?: true; by?: typeof ada } = {}) =>
      prepareNextAgentTaskAttempt({
        taskId: "task",
        attemptId,
        kind: "rework",
        by: assistant,
        reason: `Not ${attemptId}`,
        ...over,
      })
    const finish = (id: string, now: number) =>
      deliver(id, { status: "completed", result: id, now })

    it("takes two in a row, and the third only with a person", async () => {
      await finish("one", 11)
      await expect(sendBack("one")).resolves.toMatchObject({
        ok: true,
        attempt: { verdict: { outcome: "rework", by: assistant } },
        task: { nextAttempt: { by: assistant } },
      })
      await finish("two", 13)
      // A failed attempt between them is not a decision.
      await expect(sendBack("two")).resolves.toMatchObject({ ok: true })
      await deliver("broken", { status: "failed", errorCode: "agent_execution_failed", now: 14 })
      await prepareNextAgentTaskAttempt({
        taskId: "task",
        attemptId: "broken",
        kind: "continue",
        by: assistant,
      })
      await finish("three", 15)
      const attempts = await listAgentTaskAttempts("task")
      expect(unattendedReworks(attempts)).toBe(UNATTENDED_REWORK_LIMIT)
      await expect(sendBack("three")).resolves.toEqual({ ok: false, reason: "person-required" })
      expect(await getAgentTask("task")).toMatchObject({ status: "review" })

      await expect(sendBack("three", { confirmed: true })).resolves.toMatchObject({
        ok: true,
        attempt: { verdict: { by: assistant, confirmed: true } },
        task: { nextAttempt: { confirmed: true } },
      })
      // The person looked, so the count starts again.
      await finish("four", 17)
      await expect(sendBack("four")).resolves.toMatchObject({ ok: true })
    })

    it("counts from the last rework a person asked for", async () => {
      await finish("one", 11)
      await sendBack("one")
      await finish("two", 12)
      await sendBack("two", { by: ada })
      await finish("three", 13)
      await sendBack("three")
      expect(unattendedReworks(await listAgentTaskAttempts("task"))).toBe(1)
    })

    it("cannot open accepted work again", async () => {
      await finish("one", 11)
      await judgeAgentTaskAttempt({
        taskId: "task",
        attemptId: "one",
        outcome: "accepted",
        by: ada,
      })
      const again = { taskId: "task", attemptId: "one", by: assistant, reason: "More" }
      await expect(prepareNextAgentTaskAttempt({ ...again, kind: "reopen" })).resolves.toEqual({
        ok: false,
        reason: "person-required",
      })
      await expect(prepareNextAgentTaskAttempt({ ...again, kind: "rework" })).resolves.toEqual({
        ok: false,
        reason: "expired",
      })
    })

    it("repeats a person's decision without taking it over", async () => {
      await finish("one", 11)
      await sendBack("one", { by: ada })
      // The start that followed was refused, and the assistant starts it again.
      await expect(sendBack("one")).resolves.toMatchObject({
        ok: true,
        task: { nextAttempt: { by: ada } },
      })
    })
  })

  it("calls an attempt paused only once it has stopped", async () => {
    await beginAgentTaskAttempt("task", { id: "one", now: 10 })
    await requestAgentTaskPause("task", "one", 11)
    expect(await getAgentTask("task")).toMatchObject({
      status: "in_progress",
      activeAttemptId: "one",
      pauseRequestedAt: 11,
    })
    await expect(requestAgentTaskPause("task", "other", 12)).resolves.toBeUndefined()

    await settleAgentTaskAttempt("one", {
      status: "cancelled",
      errorCode: "agent_execution_failed",
      result: JSON.stringify({ text: "Half of it", sessionId: "s1" }),
      now: 13,
    })
    const paused = (await getAgentTask("task"))!
    expect(paused).toMatchObject({
      status: "paused",
      nextAttempt: { attemptId: "one", kind: "continue" },
      resultPreview: "Half of it",
    })
    expect(paused.pauseRequestedAt).toBeUndefined()
    const [attempt] = await listAgentTaskAttempts("task")
    expect(attempt).toMatchObject({ status: "paused", sessionId: "s1" })
    expect(attempt.errorCode).toBeUndefined()

    await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      kind: "continue",
      by: ada,
      reason: "Skip the tests",
    })
    await expect(beginAgentTaskAttempt("task", { id: "two" })).resolves.toMatchObject({
      continues: { attemptId: "one", kind: "continue", reason: "Skip the tests" },
    })
  })

  it("keeps the outcome of work that finished before the pause reached it", async () => {
    await beginAgentTaskAttempt("task", { id: "one", now: 10 })
    await requestAgentTaskPause("task", "one", 11)
    await settleAgentTaskAttempt("one", { status: "completed", result: "All of it", now: 12 })
    const task = (await getAgentTask("task"))!
    expect(task.status).toBe("review")
    expect(task.pauseRequestedAt).toBeUndefined()
    expect(task.nextAttempt).toBeUndefined()
  })

  it("pauses an attempt the app closed on while its stop was on the way", async () => {
    await beginAgentTaskAttempt("task", { id: "one", schedulerExecutionId: "e1", now: 10 })
    await requestAgentTaskPause("task", "one", 11)
    await reconcileAgentTaskAttempts(async () => null, 12)
    expect(await getAgentTask("task")).toMatchObject({
      status: "paused",
      nextAttempt: { attemptId: "one" },
    })
  })

  it("does not start a paused task without going on from its attempt", async () => {
    await beginAgentTaskAttempt("task", { id: "one", now: 10 })
    await requestAgentTaskPause("task", "one", 11)
    await settleAgentTaskAttempt("one", { status: "cancelled", now: 12 })
    await expect(beginAgentTaskAttempt("task")).rejects.toThrow("cannot start from paused")
  })

  it("opens accepted work again and holds what nobody started yet", async () => {
    await createAgentTask({
      id: "after",
      agentId: "agent-a",
      title: "After",
      description: "",
      dependencies: ["task"],
    })
    await deliver("one", { status: "completed", result: "Done", now: 11 })
    await judgeAgentTaskAttempt({ taskId: "task", attemptId: "one", outcome: "accepted", by: ada })
    expect((await getAgentTask("after"))?.status).toBe("pending")

    await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      kind: "reopen",
      by: ada,
      reason: "Also on mobile",
    })
    expect(await getAgentTask("task")).toMatchObject({
      status: "pending",
      nextAttempt: { kind: "reopen", reason: "Also on mobile" },
    })
    expect((await getAgentTask("after"))?.status).toBe("blocked")
    // The acceptance stays on record.
    expect((await listAgentTaskAttempts("task"))[0].verdict?.outcome).toBe("accepted")
  })

  it("does not take back what already started because of it", async () => {
    await createAgentTask({
      id: "after",
      agentId: "agent-a",
      title: "After",
      description: "",
      dependencies: ["task"],
    })
    await deliver("one", { status: "completed", result: "Done", now: 11 })
    await judgeAgentTaskAttempt({ taskId: "task", attemptId: "one", outcome: "accepted", by: ada })
    await beginAgentTaskAttempt("after", { id: "after-one" })
    await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      kind: "reopen",
      by: ada,
      reason: "Also on mobile",
    })
    expect(await getAgentTask("after")).toMatchObject({
      status: "in_progress",
      activeAttemptId: "after-one",
    })
  })

  it("refuses what the task's column does not allow", async () => {
    const next = (kind: "continue" | "rework" | "reopen") =>
      prepareNextAgentTaskAttempt({ taskId: "task", attemptId: "one", kind, by: ada, reason: "x" })
    await beginAgentTaskAttempt("task", { id: "one", now: 10 })
    for (const kind of ["continue", "rework", "reopen"] as const) {
      await expect(next(kind)).resolves.toEqual({ ok: false, reason: "expired" })
    }
    await settleAgentTaskAttempt("one", { status: "completed", now: 11 })
    await expect(next("continue")).resolves.toEqual({ ok: false, reason: "expired" })
    await expect(next("reopen")).resolves.toEqual({ ok: false, reason: "expired" })
  })

  it("leaves the result of a delivery's work to the delivery, but lets it go on", async () => {
    await createAgentTask({
      id: "delivered",
      agentId: "agent-a",
      title: "Delivered",
      description: "",
      parentRunId: "root",
    })
    const next = (kind: "continue" | "reopen", attemptId: string) =>
      prepareNextAgentTaskAttempt({ taskId: "delivered", attemptId, kind, by: ada, reason: "x" })
    await beginAgentTaskAttempt("delivered", { id: "d1", now: 10 })
    await settleAgentTaskAttempt("d1", { status: "failed", now: 11 })
    await expect(next("continue", "d1")).resolves.toMatchObject({ ok: true })
    await beginAgentTaskAttempt("delivered", { id: "d2", now: 12 })
    await settleAgentTaskAttempt("d2", { status: "completed", now: 13 })
    await expect(next("reopen", "d2")).resolves.toEqual({ ok: false, reason: "delivery-owned" })
  })

  it("hands each waiting instruction to one attempt, and back when that sent nothing", async () => {
    await addAgentTaskComment("task", { id: "n", author: "user", text: "A note" }, 1)
    await addAgentTaskComment(
      "task",
      { id: "i", author: "user", text: "Use the new API", sentTo: "next" },
      2
    )
    const taken = async () =>
      (await getAgentTask("task"))!.comments.map((comment) => comment.attemptId)

    await beginAgentTaskAttempt("task", { id: "one", now: 10 })
    expect(await taken()).toEqual([undefined, "one"])
    await settleAgentTaskAttempt("one", { status: "failed", unsent: true, now: 11 })
    expect(await taken()).toEqual([undefined, undefined])

    await beginAgentTaskAttempt("task", { id: "two", now: 12 })
    await settleAgentTaskAttempt("two", { status: "failed", now: 13 })
    await beginAgentTaskAttempt("task", { id: "three", now: 14 })
    expect(await taken()).toEqual([undefined, "two"])
  })

  it("keeps a rework waiting through an attempt that reached no agent", async () => {
    await deliver("one", { status: "completed", result: "First", now: 11 })
    await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      kind: "rework",
      by: ada,
      reason: "Add sources",
    })
    await deliver("two", { status: "failed", errorCode: "x", unsent: true, now: 13 })
    expect(await getAgentTask("task")).toMatchObject({
      status: "failed",
      lastErrorCode: "x",
      nextAttempt: { attemptId: "one", kind: "rework", reason: "Add sources" },
    })
    // Going on from the attempt that did nothing is still that rework.
    await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "two",
      kind: "continue",
      by: ada,
      reason: "And shorter",
    })
    await expect(beginAgentTaskAttempt("task", { id: "three" })).resolves.toMatchObject({
      continues: { attemptId: "one", kind: "rework", reason: "Add sources\n\nAnd shorter" },
    })
    expect((await getAgentTask("task"))?.lastErrorCode).toBeUndefined()
  })
})

describe("asking a person only when there is a risk (ADR-0288 §5)", () => {
  type Reported = Parameters<typeof runEventJournal.append>[1][]

  /** Run one attempt that reported `events`, and settle it as its executor would. */
  async function settle(
    events: Reported | null,
    task: Partial<Parameters<typeof createAgentTask>[0]> = {}
  ) {
    await createAgentTask({ id: "task", agentId: "a", title: "Task", description: "", ...task })
    const attempt = await beginAgentTaskAttempt("task", { id: "one", now: 10 })
    if (events) {
      const id = attempt.executionRunId!
      await createExecutionRun({
        id,
        kind: "job",
        sourceId: "execution",
        title: "Task",
        status: "running",
        currentRevision: 0,
        startedAt: 10,
        updatedAt: 10,
      })
      await runEventJournal.append(id, semanticRunEvent("run.started", {}))
      for (const event of events) await runEventJournal.append(id, event)
      await runEventJournal.append(id, semanticRunEvent("run.completed", {}))
    }
    const settled = await settleAgentTaskAttempt("one", {
      status: "completed",
      finishReason: "completed",
      result: "Done",
      now: 20,
    })
    return { attempt: settled, task: (await getAgentTask("task"))! }
  }

  it("completes read-only work, says why nobody was asked, and lets what waited for it go", async () => {
    await createAgentTask({ id: "task", agentId: "a", title: "Task", description: "" })
    await createAgentTask({
      id: "next",
      agentId: "a",
      title: "Next",
      description: "",
      dependencies: ["task"],
    })
    const { attempt, task } = await settle([
      semanticRunEvent("tool.completed", { toolCallId: "1", toolName: "Read", category: "read" }),
    ])
    expect(attempt).toMatchObject({
      status: "completed",
      review: { asked: false, reasons: ["no-risk"] },
    })
    expect(attempt).not.toHaveProperty("verdict")
    expect(task).toMatchObject({
      status: "completed",
      review: { asked: false, reasons: ["no-risk"] },
    })
    expect((await getAgentTask("next"))?.status).toBe("pending")
  })

  it.each<[string, Reported]>([
    [
      "files-changed",
      [
        semanticRunEvent(
          "resource.changed",
          { path: "a.ts", kind: "modified", captureClass: "source", origin: "agent" },
          { visibility: "private" }
        ),
      ],
    ],
    ["sent-outside", [semanticRunEvent("tool.completed", { toolCallId: "1", sentOutside: true })]],
    [
      "check-failed",
      [
        semanticRunEvent("tool.failed", {
          toolCallId: "1",
          check: { id: "1", result: "failed" },
        }),
      ],
    ],
  ])("asks when the run reported %s", async (risk, events) => {
    const { attempt, task } = await settle(events)
    expect(attempt).toMatchObject({ status: "review", review: { asked: true, reasons: [risk] } })
    expect(task).toMatchObject({ status: "review", review: { asked: true, reasons: [risk] } })
  })

  it("asks about finished work whose run did not end normally", async () => {
    await createAgentTask({ id: "task", agentId: "a", title: "Task", description: "" })
    const { executionRunId } = await beginAgentTaskAttempt("task", {
      id: "one",
      schedulerExecutionId: "execution",
      now: 10,
    })
    await createExecutionRun({
      id: executionRunId!,
      kind: "job",
      sourceId: "execution",
      title: "Task",
      status: "cancelled",
      currentRevision: 0,
      startedAt: 10,
      updatedAt: 10,
    })
    await reconcileAgentTaskAttempts(async () => ({
      status: "completed",
      output: { text: "Done" },
    }))
    expect((await getAgentTask("task"))?.review).toEqual({ asked: true, reasons: ["unfinished"] })
  })

  it("asks when there is no run to read", async () => {
    const { task } = await settle(null)
    expect(task).toMatchObject({
      status: "review",
      review: { asked: true, reasons: ["no-record"] },
    })
  })

  it("asks about the result of an issue even when it only read", async () => {
    await getDb().issueRuns.put({
      id: "run",
      issueId: "issue",
      projectId: "p",
      kind: "agent-task",
      targetId: "task",
      status: "running",
      startedAt: 1,
    } as Parameters<ReturnType<typeof getDb>["issueRuns"]["put"]>[0])
    const { task } = await settle([])
    expect(task).toMatchObject({ status: "review", review: { asked: true, reasons: ["issue"] } })
  })

  it.each([
    ["auto", "completed", { asked: false, reasons: ["never"] }],
    ["manual", "review", { asked: true, reasons: ["always"] }],
  ] as const)("keeps to what a task is set to: %s", async (approvalPolicy, status, review) => {
    const { task } = await settle(
      [semanticRunEvent("tool.completed", { toolCallId: "1", sentOutside: true })],
      { approvalPolicy }
    )
    expect(task).toMatchObject({ status, review })
  })

  it("forgets the reason of an earlier result when a later attempt hands none over", async () => {
    await settle(null)
    await prepareNextAgentTaskAttempt({
      taskId: "task",
      attemptId: "one",
      kind: "rework",
      reason: "Shorter",
      by: { kind: "human" },
    })
    await beginAgentTaskAttempt("task", { id: "two", now: 30 })
    await settleAgentTaskAttempt("two", { status: "failed", errorCode: "x", now: 40 })
    expect((await getAgentTask("task"))?.review).toBeUndefined()
    expect((await listAgentTaskAttempts("task"))[0]?.review?.reasons).toEqual(["no-record"])
  })
})
