import type { AgentTask } from "@/types/agent/agent-task"
import type { TaskExecution } from "@/types/scheduler"
import { makeExecutionConfig, makeScheduledTask } from "@/lib/storybook/fixtures/scheduler"
import { bindAgentTaskSchedule, createAgentTask, getAgentTask } from "@/lib/db/agent-tasks"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import {
  acceptedStart,
  agentTaskScheduleId,
  AgentTaskIssueOwnedError,
  AgentTaskMoveDeniedError,
  AgentTaskRunChangedError,
  applyAgentTaskMove,
  cancelAgentTask,
  ensureAgentTaskSchedule,
  judgeAgentTaskResult,
  pauseAgentTask,
  resumeAgentTask,
  reconcileAgentTaskRuntime,
  reviewAgentTaskRun,
  runAgentTaskNow,
  startAgentTaskNow,
  type AgentTaskRuntimeDeps,
} from "./runtime"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1",
    agentId: "agent-1",
    title: "Research",
    description: "Find primary sources",
    status: "pending",
    priority: "high",
    dependencies: [],
    tags: [],
    order: 0,
    approvalPolicy: "manual",
    latestAttemptNo: 0,
    comments: [],
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    ...overrides,
  }
}

function fixture(row = task()) {
  const createTask = jest.fn<
    ReturnType<AgentTaskRuntimeDeps["createTask"]>,
    Parameters<AgentTaskRuntimeDeps["createTask"]>
  >(async () => ({ id: "scheduled-1" }))
  const runTaskNowMock = jest.fn(async () => ({ id: "execution-1", status: "completed" }))
  const startTaskNowMock = jest.fn(async () => ({
    executionId: "execution-1",
    status: "running" as const,
  }))
  const deleteTask = jest.fn(async () => true)
  const pauseTask = jest.fn(async () => true)
  const pauseTaskIfIdle = jest.fn(async () => true)
  const resumeTask = jest.fn(async () => true)
  const bindSchedule = jest.fn<
    ReturnType<AgentTaskRuntimeDeps["bindSchedule"]>,
    Parameters<AgentTaskRuntimeDeps["bindSchedule"]>
  >(async () => undefined)
  const moveTask = jest.fn<
    ReturnType<AgentTaskRuntimeDeps["moveTask"]>,
    Parameters<AgentTaskRuntimeDeps["moveTask"]>
  >(async () => row)
  const getExecution = jest.fn<
    ReturnType<AgentTaskRuntimeDeps["getExecution"]>,
    Parameters<AgentTaskRuntimeDeps["getExecution"]>
  >(async () => null)
  const reconcile = jest.fn<
    ReturnType<AgentTaskRuntimeDeps["reconcile"]>,
    Parameters<AgentTaskRuntimeDeps["reconcile"]>
  >(async () => ({ interrupted: [], settled: [] }))
  const deps: AgentTaskRuntimeDeps = {
    now: () => 100,
    getTask: async () => row,
    bindSchedule,
    moveTask,
    createTask,
    runTaskNow: runTaskNowMock,
    startTaskNow: startTaskNowMock,
    pauseTask,
    pauseTaskIfIdle,
    resumeTask,
    deleteTask,
    getExecution,
    reconcile,
  }
  return {
    deps,
    createTask,
    runTaskNowMock,
    startTaskNowMock,
    deleteTask,
    pauseTask,
    pauseTaskIfIdle,
    resumeTask,
    bindSchedule,
    moveTask,
    reconcile,
    getExecution,
  }
}

describe("T130 manual runs from the Agent task board", () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  async function boundTask(scheduledFor: number | null = 1) {
    const row = await createAgentTask({
      agentId: "agent-1",
      title: "Morning report",
      description: "",
      scheduledFor: scheduledFor ?? undefined,
    })
    const scheduleId = agentTaskScheduleId(row.id)
    await bindAgentTaskSchedule(row.id, scheduleId)
    const bound = (await getAgentTask(row.id))!
    const schedule = makeScheduledTask({
      id: scheduleId,
      name: row.title,
      type: "agent",
      trigger: { type: "once", runAt: new Date(1) },
      payload: { agentTaskId: row.id, characterId: row.agentId },
      config: makeExecutionConfig({ maxRuns: 1 }),
      runCount: 1,
      successCount: 0,
      failureCount: 1,
      createdAt: new Date(10),
      updatedAt: new Date(20),
      definitionRevision: "reviewed",
    })
    const read = jest.spyOn(schedulerDb, "getTask").mockResolvedValue(schedule)
    return { bound, schedule, read }
  }

  it("pins the reviewed definition and retains the settled execution result", async () => {
    const { bound, schedule } = await boundTask()
    const fx = fixture(bound)
    const review = await reviewAgentTaskRun(bound)
    expect(review.exception).toEqual({ limit: true, once: true })
    await expect(runAgentTaskNow(review, fx.deps)).resolves.toEqual({
      id: "execution-1",
      status: "completed",
    })
    expect(fx.runTaskNowMock).toHaveBeenCalledWith(schedule.id, {
      expectedCreatedAt: schedule.createdAt.toISOString(),
      expectedUpdatedAt: schedule.updatedAt.toISOString(),
      expectedDefinitionRevision: "reviewed",
      expectedNextRunAt: schedule.nextRunAt?.toISOString() ?? null,
      expectedManualException: review.exception,
    })
    expect(fx.createTask).not.toHaveBeenCalled()
  })

  it("keeps the internal placeholder of an unscheduled Agent task free of prompts", async () => {
    const { bound, schedule } = await boundTask(null)
    schedule.config.maxRuns = undefined
    schedule.trigger.runAt = new Date(Date.now() + 10 * 365 * 86_400_000)
    schedule.status = "expired"
    const review = await reviewAgentTaskRun(bound)
    expect(review.exception).toBeUndefined()
    const fx = fixture(bound)
    await expect(runAgentTaskNow(review, fx.deps)).resolves.toMatchObject({
      status: "completed",
    })
    expect(fx.runTaskNowMock).toHaveBeenCalledWith(
      schedule.id,
      expect.objectContaining({
        expectedManualException: { limit: false, once: false },
      })
    )
  })

  it("reviews an explicit limit added later to a previously unscheduled Agent task", async () => {
    const { bound } = await boundTask(null)
    const review = await reviewAgentTaskRun(bound)
    expect(review.exception).toMatchObject({ limit: true, once: true })
  })

  it("reviews an elapsed one-shot even if it began as an internal placeholder", async () => {
    const { bound, schedule } = await boundTask(null)
    schedule.config.maxRuns = undefined
    const review = await reviewAgentTaskRun(bound)
    expect(review.exception).toMatchObject({ limit: false, once: true })
  })

  it("sends a task whose issue run ended back to its issue", async () => {
    const { getDb } = await import("@/lib/db/schema")
    const { bound } = await boundTask()
    await getDb().agentTasks.update(bound.id, { status: "failed" })
    const failed = (await getAgentTask(bound.id))!
    const issueRun = (status: string) =>
      getDb().issueRuns.put({
        id: "issue-run",
        issueId: "iss-1",
        kind: "agent-task",
        targetId: bound.id,
        status,
        startedAt: 1,
        updatedAt: 1,
      } as never)
    await issueRun("running")
    await expect(reviewAgentTaskRun(failed)).resolves.toMatchObject({ task: { id: bound.id } })
    await issueRun("failed")
    await expect(reviewAgentTaskRun(failed)).rejects.toThrow(AgentTaskIssueOwnedError)
    await getDb().issueRuns.delete("issue-run")
    await expect(reviewAgentTaskRun(failed)).resolves.toMatchObject({ task: { id: bound.id } })
  })

  it("checks the account again when the Agent task read settles", async () => {
    const { bound } = await boundTask()
    const review = await reviewAgentTaskRun(bound)
    const fx = fixture(bound)
    fx.deps.getTask = async () => {
      jest.spyOn(review.scope, "isActive").mockReturnValue(false)
      return bound
    }
    await expect(runAgentTaskNow(review, fx.deps)).rejects.toBeInstanceOf(AgentTaskRunChangedError)
    expect(fx.runTaskNowMock).not.toHaveBeenCalled()
  })

  it.each(["missing", "task", "agent"])(
    "rejects a %s schedule mismatch before review",
    async (change) => {
      const { bound, schedule, read } = await boundTask()
      if (change === "missing") read.mockResolvedValue(null)
      else
        schedule.payload = {
          agentTaskId: change === "task" ? "another" : bound.id,
          characterId: change === "agent" ? "another" : bound.agentId,
        }
      await expect(reviewAgentTaskRun(bound)).rejects.toBeInstanceOf(AgentTaskRunChangedError)
    }
  )

  it.each(["account", "revision", "binding", "deadline", "deleted"])(
    "requires another review when the %s changes before confirmation",
    async (change) => {
      const { bound, schedule } = await boundTask()
      const fx = fixture(bound)
      schedule.endAt = new Date(Date.now() + 60_000)
      const review = await reviewAgentTaskRun(bound)
      if (change === "account") {
        jest.spyOn(review.scope, "isActive").mockReturnValue(false)
        jest.spyOn(fx.deps, "getTask")
      }
      if (change === "revision")
        fx.deps.getTask = async () => ({ ...bound, revision: bound.revision + 1 })
      if (change === "binding")
        fx.deps.getTask = async () => ({ ...bound, scheduledTaskId: "other" })
      if (change === "deadline") fx.deps.now = () => schedule.endAt!.getTime()
      if (change === "deleted") fx.deps.getTask = async () => undefined
      await expect(runAgentTaskNow(review, fx.deps)).rejects.toBeInstanceOf(
        AgentTaskRunChangedError
      )
      if (change === "account") expect(fx.deps.getTask).not.toHaveBeenCalled()
      expect(fx.runTaskNowMock).not.toHaveBeenCalled()
      expect(fx.createTask).not.toHaveBeenCalled()
    }
  )

  it("requires another review when the scheduler declines the original version", async () => {
    const { bound } = await boundTask()
    const review = await reviewAgentTaskRun(bound)
    const start = jest.spyOn(getTaskScheduler(), "runTaskNow").mockResolvedValueOnce(null)
    await expect(runAgentTaskNow(review)).rejects.toBeInstanceOf(AgentTaskRunChangedError)
    expect(start).toHaveBeenCalledWith(
      bound.scheduledTaskId,
      expect.objectContaining({
        expectedDefinitionRevision: "reviewed",
      })
    )
  })
})

describe("single-Agent task Scheduler runtime", () => {
  it("creates one Scheduler definition with Agent ownership and overlap protection", async () => {
    const fx = fixture(task({ scheduledFor: 1_000 }))
    const id = await ensureAgentTaskSchedule("task-1", fx.deps)

    expect(id).toBe("scheduled-1")
    expect(fx.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "agent",
        trigger: { type: "once", runAt: new Date(1_000) },
        payload: expect.objectContaining({
          agentTaskId: "task-1",
          characterId: "agent-1",
          prompt: "Find primary sources",
        }),
        // A failed attempt settles the Issue run, so the Scheduler may not start
        // another one behind it.
        config: expect.objectContaining({
          overlapPolicy: "skip",
          allowConcurrent: false,
          maxRetries: 0,
        }),
      })
    )
    expect(fx.bindSchedule).toHaveBeenCalledWith("task-1", "scheduled-1", 100)
  })

  it("hands a task's parent run and workspace to every attempt (ADR-0264 §5)", async () => {
    const executionContext = {
      location: "managedWorktree" as const,
      projectId: "p1",
      projectRoot: "/worktree",
      taskWorkspace: { taskId: "task-workspace:bundle:b1", workspaceKey: "bundle:b1" },
    }
    const fx = fixture(task({ parentRunId: "execution:delegation:d1", executionContext }))
    await ensureAgentTaskSchedule("task-1", fx.deps)
    expect(fx.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          parentRunId: "execution:delegation:d1",
          executionContext,
        }),
      })
    )
  })

  it("leaves a task without a parent out of any run tree", async () => {
    const fx = fixture()
    await ensureAgentTaskSchedule("task-1", fx.deps)
    expect(fx.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.not.objectContaining({ parentRunId: expect.anything() }),
      })
    )
    expect(fx.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.not.objectContaining({ executionContext: expect.anything() }),
      })
    )
  })

  it("runs now through the same Scheduler executor used by background fires", async () => {
    const fx = fixture()
    await runAgentTaskNow("task-1", fx.deps)
    expect(fx.runTaskNowMock).toHaveBeenCalledWith("scheduled-1")
  })

  it("cancels the Scheduler owner before moving the card", async () => {
    const fx = fixture(task({ scheduledTaskId: "scheduled-existing", status: "in_progress" }))
    await cancelAgentTask("task-1", fx.deps)
    expect(fx.deleteTask).toHaveBeenCalledWith("scheduled-existing")
    expect(fx.moveTask).toHaveBeenCalledWith("task-1", "cancelled", 100)
  })

  it("reconciles persisted attempts against Scheduler execution history", async () => {
    const fx = fixture()
    await reconcileAgentTaskRuntime(fx.deps)
    expect(fx.reconcile).toHaveBeenCalledWith(expect.any(Function), 100)
  })

  it("normalizes skipped Scheduler executions to cancelled attempts", async () => {
    const fx = fixture()
    fx.getExecution.mockResolvedValue({
      id: "execution-1",
      taskId: "scheduled-1",
      taskName: "Research",
      taskType: "agent",
      status: "skipped",
      output: { reason: "overlap" },
      error: undefined,
      retryAttempt: 0,
      startedAt: new Date(0),
      logs: [],
    })

    await reconcileAgentTaskRuntime(fx.deps)
    const resolveExecution = fx.reconcile.mock.calls[0][0]

    await expect(resolveExecution("execution-1")).resolves.toEqual({
      status: "cancelled",
      output: { reason: "overlap" },
      error: undefined,
    })
  })

  it("keeps missing Scheduler executions unresolved", async () => {
    const fx = fixture()
    await reconcileAgentTaskRuntime(fx.deps)
    const resolveExecution = fx.reconcile.mock.calls[0][0]

    await expect(resolveExecution("missing")).resolves.toBeNull()
  })

  it("refuses a stale cancel, pause or resume before touching the Scheduler", async () => {
    const fx = fixture(task({ scheduledTaskId: "scheduled-existing", status: "completed" }))
    await expect(cancelAgentTask("task-1", fx.deps)).rejects.toBeInstanceOf(
      AgentTaskMoveDeniedError
    )
    await expect(pauseAgentTask("task-1", fx.deps)).rejects.toMatchObject({
      reason: "illegal-transition",
    })
    await expect(resumeAgentTask("task-1", fx.deps)).rejects.toMatchObject({
      reason: "illegal-transition",
    })
    expect(fx.deleteTask).not.toHaveBeenCalled()
    expect(fx.pauseTask).not.toHaveBeenCalled()
    expect(fx.resumeTask).not.toHaveBeenCalled()
    expect(fx.moveTask).not.toHaveBeenCalled()
  })
})

describe("applyAgentTaskMove", () => {
  const scheduled = { scheduledTaskId: "scheduled-1" }

  it("pauses the Scheduler task when a running task is moved to paused", async () => {
    const fx = fixture(task({ ...scheduled, status: "in_progress" }))
    await applyAgentTaskMove("task-1", "paused", fx.deps)
    expect(fx.pauseTask).toHaveBeenCalledWith("scheduled-1")
    expect(fx.moveTask).toHaveBeenCalledWith("task-1", "paused", 100)
  })

  it("deletes the Scheduler task when a task is cancelled", async () => {
    for (const status of ["pending", "in_progress", "paused", "failed"] as const) {
      const fx = fixture(task({ ...scheduled, status }))
      await applyAgentTaskMove("task-1", "cancelled", fx.deps)
      expect(fx.deleteTask).toHaveBeenCalledWith("scheduled-1")
      expect(fx.moveTask).toHaveBeenCalledWith("task-1", "cancelled", 100)
    }
  })

  it("resumes the Scheduler task when a paused task goes back to pending", async () => {
    const fx = fixture(task({ ...scheduled, status: "paused" }))
    await applyAgentTaskMove("task-1", "pending", fx.deps)
    expect(fx.moveTask).toHaveBeenCalledWith("task-1", "pending", 100, { expectedStatus: "paused" })
    expect(fx.resumeTask).toHaveBeenCalledWith("scheduled-1")
  })

  it("writes plain status moves without Scheduler side effects", async () => {
    const retry = fixture(task({ ...scheduled, status: "failed" }))
    await applyAgentTaskMove("task-1", "pending", retry.deps)
    expect(retry.moveTask).toHaveBeenCalledWith("task-1", "pending", 100)
    expect(retry.resumeTask).not.toHaveBeenCalled()

    expect(retry.pauseTask).not.toHaveBeenCalled()
    expect(retry.deleteTask).not.toHaveBeenCalled()
  })

  it.each(["completed", "failed"] as const)(
    "does not judge a result with a move to %s",
    async (to) => {
      const fx = fixture(task({ ...scheduled, status: "review" }))
      await expect(applyAgentTaskMove("task-1", to, fx.deps)).rejects.toMatchObject({
        reason: "verdict-required",
      })
      expect(fx.moveTask).not.toHaveBeenCalled()
    }
  )

  it("does nothing for a move onto the task's own column", async () => {
    const fx = fixture(task({ ...scheduled, status: "paused" }))
    await applyAgentTaskMove("task-1", "paused", fx.deps)
    expect(fx.pauseTask).not.toHaveBeenCalled()
    expect(fx.moveTask).not.toHaveBeenCalled()
  })

  it("throws the guard's reason and touches nothing for a refused move", async () => {
    const fx = fixture(task({ ...scheduled, status: "pending" }))
    await expect(applyAgentTaskMove("task-1", "in_progress", fx.deps)).rejects.toMatchObject({
      name: "AgentTaskMoveDeniedError",
      reason: "runtime-owned",
    })
    await expect(applyAgentTaskMove("task-1", "blocked", fx.deps)).rejects.toMatchObject({
      reason: "dependency-owned",
    })
    expect(fx.moveTask).not.toHaveBeenCalled()
    expect(fx.deleteTask).not.toHaveBeenCalled()
  })

  it("reports a missing task", async () => {
    const fx = fixture()
    const deps = { ...fx.deps, getTask: async () => undefined }
    await expect(applyAgentTaskMove("task-1", "cancelled", deps)).rejects.toThrow(
      "Agent task not found"
    )
  })
})

describe("startAgentTaskNow", () => {
  it("binds the schedule and asks for an accept-time start", async () => {
    const fx = fixture()
    expect(await startAgentTaskNow("task-1", fx.deps)).toEqual({
      executionId: "execution-1",
      status: "running",
    })
    expect(fx.startTaskNowMock).toHaveBeenCalledWith("scheduled-1")
    expect(fx.runTaskNowMock).not.toHaveBeenCalled()
  })

  it.each(["blocked", "in_progress", "paused", "review", "completed", "cancelled"] as const)(
    "refuses to start a task that is %s",
    async (status) => {
      const fx = fixture(task({ status }))
      for (const start of [startAgentTaskNow, runAgentTaskNow]) {
        await expect(start("task-1", fx.deps)).rejects.toMatchObject({
          name: "AgentTaskStartDeniedError",
          status,
        })
      }
      expect(fx.startTaskNowMock).not.toHaveBeenCalled()
      expect(fx.runTaskNowMock).not.toHaveBeenCalled()
    }
  )

  it("starts a failed task again", async () => {
    const fx = fixture(task({ status: "failed" }))
    await startAgentTaskNow("task-1", fx.deps)
    expect(fx.startTaskNowMock).toHaveBeenCalledTimes(1)
  })
})

describe("a failed task its issue started", () => {
  it("starts again only from the issue once that run ended", async () => {
    const fx = fixture(task({ status: "failed", scheduledTaskId: "scheduled-1" }))
    const issueRunEnded = jest.fn(async () => true)
    await expect(startAgentTaskNow("task-1", { ...fx.deps, issueRunEnded })).rejects.toThrow(
      AgentTaskIssueOwnedError
    )
    expect(issueRunEnded).toHaveBeenCalledWith("task-1")
    expect(fx.startTaskNowMock).not.toHaveBeenCalled()
  })
})

describe("acceptedStart", () => {
  function execution(status: TaskExecution["status"]): TaskExecution {
    return { id: "ex-1", status } as TaskExecution
  }

  it("answers at onAccepted, long before the execution settles", async () => {
    let settle: (value: TaskExecution) => void = () => {}
    const run = jest.fn(
      (_id: string, opts: { onAccepted: (execution: TaskExecution) => void }) =>
        new Promise<TaskExecution | null>((resolve) => {
          opts.onAccepted(execution("running"))
          settle = resolve
        })
    )
    await expect(acceptedStart(run, "sched-1")).resolves.toEqual({
      executionId: "ex-1",
      status: "running",
    })
    expect(run).toHaveBeenCalledWith("sched-1", expect.any(Object))
    settle(execution("completed"))
  })

  it("reads a buffered start as queued and a skipped or missing one as refused", async () => {
    await expect(acceptedStart(async () => execution("pending"), "s")).resolves.toEqual({
      executionId: "ex-1",
      status: "queued",
    })
    await expect(acceptedStart(async () => execution("skipped"), "s")).rejects.toThrow(
      "did not start"
    )
    await expect(acceptedStart(async () => null, "s")).rejects.toThrow("did not start")
  })

  it("passes a Scheduler refusal through, and ignores a failure after acceptance", async () => {
    await expect(
      acceptedStart(async () => {
        throw new Error("owner elsewhere")
      }, "s")
    ).rejects.toThrow("owner elsewhere")
    await expect(
      acceptedStart(async (_id, opts) => {
        opts.onAccepted(execution("running"))
        throw new Error("timed out later")
      }, "s")
    ).resolves.toMatchObject({ status: "running" })
  })
})

describe("Scheduler move refusal", () => {
  it.each([
    ["in_progress", "paused", "pauseTask"],
    ["paused", "pending", "resumeTask"],
    ["pending", "cancelled", "deleteTask"],
  ] as const)("does not write %s -> %s when %s refuses", async (from, to, operation) => {
    const fx = fixture(task({ status: from, scheduledTaskId: "scheduled-existing" }))
    fx[operation].mockResolvedValue(false)
    await expect(applyAgentTaskMove("task-1", to, fx.deps)).rejects.toThrow()
    expect(fx.moveTask).not.toHaveBeenCalled()
  })

  it("keeps the card paused when Scheduler resume throws", async () => {
    const fx = fixture(task({ status: "paused", scheduledTaskId: "scheduled-existing" }))
    fx.resumeTask.mockRejectedValue(new Error("owner elsewhere"))
    await expect(resumeAgentTask("task-1", fx.deps)).rejects.toThrow("owner elsewhere")
    expect(fx.moveTask).not.toHaveBeenCalled()
  })
})

it("disarms a resumed Scheduler if the conditional handoff fails", async () => {
  const fx = fixture(task({ status: "paused", scheduledTaskId: "scheduled-1" }))
  fx.moveTask.mockRejectedValue(new Error("database unavailable"))
  await expect(resumeAgentTask("task-1", fx.deps)).rejects.toThrow("database unavailable")
  expect(fx.pauseTaskIfIdle).toHaveBeenCalledWith("scheduled-1")
})

it("retains both errors if resume and its compensation fail", async () => {
  const fx = fixture(task({ status: "paused", scheduledTaskId: "scheduled-1" }))
  fx.resumeTask.mockRejectedValue(new Error("resume failed"))
  fx.pauseTaskIfIdle.mockRejectedValue(new Error("disarm failed"))
  await expect(resumeAgentTask("task-1", fx.deps)).rejects.toMatchObject({
    errors: [
      expect.objectContaining({ message: "resume failed" }),
      expect.objectContaining({ message: "disarm failed" }),
    ],
  })
  expect(fx.moveTask).not.toHaveBeenCalled()
})

it.each([
  ["in_progress", "paused", "pauseTask"],
  ["pending", "cancelled", "deleteTask"],
] as const)("does not write %s -> %s when %s throws", async (from, to, operation) => {
  const fx = fixture(task({ status: from, scheduledTaskId: "scheduled-existing" }))
  fx[operation].mockRejectedValue(new Error("Scheduler unavailable"))
  await expect(applyAgentTaskMove("task-1", to, fx.deps)).rejects.toThrow("Scheduler unavailable")
  expect(fx.moveTask).not.toHaveBeenCalled()
})

it("never disarms a new run when the resume handoff encounters an error", async () => {
  const row = task({ status: "paused", scheduledTaskId: "scheduled-1" })
  const fx = fixture(row)
  fx.resumeTask.mockImplementation(async () => {
    row.status = "in_progress"
    return true
  })
  fx.moveTask.mockRejectedValue(new Error("database unavailable"))
  await expect(resumeAgentTask("task-1", fx.deps)).rejects.toThrow("database unavailable")
  expect(fx.pauseTask).not.toHaveBeenCalled()
})

it("lets the Scheduler refuse compensation while a newly accepted attempt is not yet visible", async () => {
  const fx = fixture(task({ status: "paused", scheduledTaskId: "scheduled-1" }))
  fx.moveTask.mockRejectedValue(new Error("handoff failed"))
  fx.pauseTaskIfIdle.mockResolvedValue(false)
  await expect(resumeAgentTask("task-1", fx.deps)).rejects.toThrow("handoff failed")
  expect(fx.pauseTaskIfIdle).toHaveBeenCalledWith("scheduled-1")
  expect(fx.pauseTask).not.toHaveBeenCalled()
})

describe("Workspace ownership & concurrent schedule binding (P1-06, P2-01)", () => {
  it("forwards task.projectId and workspaceResolved to the Scheduler for plain single-Agent tasks (P1-06)", async () => {
    const fx = fixture(task({ projectId: "ws-alpha" }))
    await ensureAgentTaskSchedule("task-1", fx.deps)

    expect(fx.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        id: agentTaskScheduleId("task-1"),
        projectId: "ws-alpha",
        workspaceResolved: true,
      })
    )
  })

  it("falls back to executionContext.projectId when task.projectId is absent or blank (P1-06, R1-N1)", async () => {
    const fx = fixture(
      task({
        projectId: "   ",
        executionContext: {
          location: "managedWorktree",
          projectId: "ws-bundle",
          projectRoot: "/worktree",
          taskWorkspace: { taskId: "task-workspace:bundle:b1", workspaceKey: "bundle:b1" },
        },
      })
    )
    await ensureAgentTaskSchedule("task-1", fx.deps)

    expect(fx.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "ws-bundle",
        workspaceResolved: true,
      })
    )
  })

  it("deduplicates concurrent startAgentTaskNow calls to a single Scheduler definition (P2-01)", async () => {
    const row = task({ projectId: "ws-1" })
    const fx = fixture(row)
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    fx.createTask.mockImplementation(async (input) => {
      await createGate
      return { id: input.id ?? "scheduled-1" }
    })
    fx.bindSchedule.mockImplementation(async (_taskId, scheduledTaskId) => {
      if (!row.scheduledTaskId) row.scheduledTaskId = scheduledTaskId
      return row.scheduledTaskId
    })

    const p1 = startAgentTaskNow("task-1", fx.deps)
    const p2 = startAgentTaskNow("task-1", fx.deps)
    releaseCreate()
    await Promise.all([p1, p2])

    expect(fx.createTask).toHaveBeenCalledTimes(1)
    expect(fx.bindSchedule).toHaveBeenCalledTimes(1)
    expect(fx.startTaskNowMock).toHaveBeenNthCalledWith(1, agentTaskScheduleId("task-1"))
    expect(fx.startTaskNowMock).toHaveBeenNthCalledWith(2, agentTaskScheduleId("task-1"))

    await cancelAgentTask("task-1", fx.deps)
    expect(fx.deleteTask).toHaveBeenCalledWith(agentTaskScheduleId("task-1"))
  })

  it("cleans up the losing orphan schedule when two independent processes race to bind (P2-01)", async () => {
    const row = task({ projectId: "ws-1" })
    const fxA = fixture(row)
    const fxB = fixture(row)
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    fxA.createTask.mockImplementation(async () => {
      await gateA
      return { id: "sched-a" }
    })
    fxB.createTask.mockImplementation(async () => {
      await gateB
      return { id: "sched-b" }
    })
    const casBind = async (_taskId: string, scheduledTaskId: string) => {
      if (!row.scheduledTaskId) row.scheduledTaskId = scheduledTaskId
      return row.scheduledTaskId
    }
    fxA.bindSchedule.mockImplementation(casBind)
    fxB.bindSchedule.mockImplementation(casBind)

    const pA = ensureAgentTaskSchedule("task-1", fxA.deps)
    const pB = ensureAgentTaskSchedule("task-1", fxB.deps)
    releaseA()
    await pA
    releaseB()
    const idB = await pB

    expect(idB).toBe("sched-a")
    expect(row.scheduledTaskId).toBe("sched-a")
    expect(fxB.deleteTask).toHaveBeenCalledWith("sched-b")
    expect(fxA.deleteTask).not.toHaveBeenCalled()
  })

  it("recovers a pre-existing deterministic schedule after a crash before bindSchedule (P2-01)", async () => {
    const row = task({ projectId: "ws-1" })
    const fx = fixture(row)
    const getSchedule = jest.fn(async (id: string) =>
      id === agentTaskScheduleId("task-1") ? { id } : null
    )
    fx.deps.getSchedule = getSchedule
    fx.bindSchedule.mockImplementation(async (_taskId, scheduledTaskId) => {
      row.scheduledTaskId = scheduledTaskId
      return scheduledTaskId
    })

    const id = await ensureAgentTaskSchedule("task-1", fx.deps)

    expect(id).toBe(agentTaskScheduleId("task-1"))
    expect(fx.createTask).not.toHaveBeenCalled()
    expect(fx.bindSchedule).toHaveBeenCalledWith("task-1", agentTaskScheduleId("task-1"), 100)
  })

  it("recovers an already-created deterministic schedule if createTask hits a duplicate race (P2-01)", async () => {
    const row = task({ projectId: "ws-1" })
    const fx = fixture(row)
    let checks = 0
    fx.deps.getSchedule = jest.fn(async (id: string) => {
      checks += 1
      return checks === 1 ? null : { id }
    })
    fx.createTask.mockRejectedValueOnce(new Error("ConstraintError"))
    fx.bindSchedule.mockImplementation(async (_taskId, scheduledTaskId) => {
      row.scheduledTaskId = scheduledTaskId
      return scheduledTaskId
    })

    const id = await ensureAgentTaskSchedule("task-1", fx.deps)

    expect(id).toBe(agentTaskScheduleId("task-1"))
    expect(fx.bindSchedule).toHaveBeenCalledWith("task-1", agentTaskScheduleId("task-1"), 100)
  })

  it("deletes a newly created schedule if bindSchedule throws so no orphan survives (P2-01)", async () => {
    const fx = fixture(task({ projectId: "ws-1" }))
    fx.bindSchedule.mockRejectedValueOnce(new Error("db write failed"))

    await expect(ensureAgentTaskSchedule("task-1", fx.deps)).rejects.toThrow("db write failed")
    expect(fx.deleteTask).toHaveBeenCalledWith("scheduled-1")
  })

  it("cleans up the schedule and refuses to start if cancelAgentTask races an in-flight ensureAgentTaskSchedule (R1-H2)", async () => {
    const row = task({ projectId: "ws-1" })
    const fx = fixture(row)
    let releaseCreate!: () => void
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    fx.createTask.mockImplementation(async (input) => {
      await createGate
      return { id: input.id ?? "sched-race" }
    })
    fx.bindSchedule.mockImplementation(async (_taskId, scheduledTaskId) => {
      if (row.status === "cancelled") return null
      row.scheduledTaskId = scheduledTaskId
      return scheduledTaskId
    })
    fx.moveTask.mockImplementation(async (_id, status) => {
      row.status = status
      return row
    })

    const startPromise = startAgentTaskNow("task-1", fx.deps)
    // Cancel arrives while createTask is still awaiting.
    const cancelPromise = cancelAgentTask("task-1", fx.deps)
    releaseCreate()

    await expect(startPromise).rejects.toThrow(/cannot start while cancelled/)
    await cancelPromise

    expect(fx.deleteTask).toHaveBeenCalledWith(agentTaskScheduleId("task-1"))
    expect(fx.startTaskNowMock).not.toHaveBeenCalled()
    expect(row.status).toBe("cancelled")
  })

  it("deletes the schedule and rejects when bindSchedule reports task became cancelled cross-process (R1-H2)", async () => {
    const row = task({ projectId: "ws-1" })
    const fx = fixture(row)
    fx.bindSchedule.mockImplementationOnce(async () => {
      row.status = "cancelled"
      return null
    })

    await expect(startAgentTaskNow("task-1", fx.deps)).rejects.toThrow(/ended before its schedule/)
    expect(fx.deleteTask).toHaveBeenCalledWith("scheduled-1")
    expect(fx.startTaskNowMock).not.toHaveBeenCalled()
  })
})

it("settles a task with the verdict on the attempt it names, and only that one", async () => {
  const { getDb } = await import("@/lib/db/schema")
  const row = await createAgentTask({
    agentId: "agent-1",
    title: "Judge me",
    description: "Hand something back",
    approvalPolicy: "manual",
  })
  const attempt = (id: string, attemptNo: number) => ({
    id,
    taskId: row.id,
    agentId: "agent-1",
    attemptNo,
    status: "review" as const,
    createdAt: 1,
    updatedAt: 1,
  })
  await getDb().agentTaskAttempts.bulkPut([attempt("seen", 1), attempt("newer", 2)] as never)
  await getDb().agentTasks.update(row.id, { status: "review", latestAttemptNo: 2 })

  const verdict = { taskId: row.id, outcome: "accepted", by: { kind: "human" } } as const
  await expect(judgeAgentTaskResult({ ...verdict, attemptId: "seen" })).resolves.toEqual({
    ok: false,
    reason: "expired",
  })
  expect((await getAgentTask(row.id))?.status).toBe("review")
  await expect(judgeAgentTaskResult({ ...verdict, attemptId: "newer" })).resolves.toEqual({
    ok: true,
  })
  expect((await getAgentTask(row.id))?.status).toBe("completed")
})

describe("cancelling while the run winds down", () => {
  it("keeps the task as it was when the Scheduler cannot confirm the stop", async () => {
    const fx = fixture(task({ status: "in_progress", scheduledTaskId: "scheduled-1" }))
    fx.deleteTask.mockRejectedValueOnce(new Error("scheduled_task_still_running"))
    await expect(cancelAgentTask("task-1", fx.deps)).rejects.toThrow("still_running")
    expect(fx.moveTask).not.toHaveBeenCalled()
  })

  it("leaves the outcome of a run that finished before the stop reached it", async () => {
    const row = task({ status: "in_progress", scheduledTaskId: "scheduled-1" })
    const fx = fixture(row)
    fx.deleteTask.mockImplementationOnce(async () => {
      row.status = "review"
      return true
    })
    await expect(cancelAgentTask("task-1", fx.deps)).resolves.toBe("review")
    expect(fx.moveTask).not.toHaveBeenCalled()
  })

  it("goes on when an earlier attempt already removed the schedule", async () => {
    const fx = fixture(task({ status: "failed", scheduledTaskId: "scheduled-1" }))
    fx.deleteTask.mockResolvedValueOnce(false)
    await cancelAgentTask("task-1", { ...fx.deps, getSchedule: async () => null })
    expect(fx.moveTask).toHaveBeenCalledWith("task-1", "cancelled", 100)
  })

  it("waits for the Scheduler's run to exit by default", async () => {
    const deleteTask = jest
      .spyOn(getTaskScheduler(), "deleteTask")
      .mockRejectedValueOnce(new Error("scheduled_task_still_running"))
    const row = await createAgentTask({
      agentId: "agent-1",
      title: "Research",
      description: "",
    })
    await bindAgentTaskSchedule(row.id, "scheduled-1", 1)
    await expect(cancelAgentTask(row.id)).rejects.toThrow("still_running")
    expect(deleteTask).toHaveBeenCalledWith("scheduled-1", { confirmStop: true })
    deleteTask.mockRestore()
  })
})
