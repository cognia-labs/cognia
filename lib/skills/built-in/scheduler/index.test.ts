/** @jest-environment jsdom */
/**
 * Family registration and tier assignments.
 *
 * The tiers are the part worth pinning in CI: `run_now` must not drift to
 * `read` merely because it stores no row, and `delete` must stay behind a
 * channel opt-in.
 */

const scheduler = {
  getAllTasks: jest.fn(),
  getTask: jest.fn(),
  getTaskExecutions: jest.fn(),
  createTask: jest.fn(),
  updateTask: jest.fn(),
  deleteTask: jest.fn(),
  pauseTask: jest.fn(),
  resumeTask: jest.fn(),
  runTaskNow: jest.fn(),
  cancelExecution: jest.fn(),
}
jest.mock("@/lib/scheduler/task-scheduler", () => ({ getTaskScheduler: () => scheduler }))
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    pinned: () => ({ getExecution: async () => ({ taskId: "task-1", runRevision: "original" }) }),
  },
}))

const authorizeTaskWrite = jest.fn()
const loadSchedulerPolicy = jest.fn()
jest.mock("@/lib/scheduler/write-authority", () => ({
  authorizeTaskWrite: (...args: unknown[]) => authorizeTaskWrite(...(args as [])),
  assertAgentMayRead: () =>
    jest.requireActual("@/lib/scheduler/write-authority").assertAgentMayRead({
      loadPolicy: loadSchedulerPolicy,
    }),
  verdictNeedsConfirmation: (v: { allowed?: boolean; requiresConfirmation?: boolean }) =>
    Boolean(v?.allowed && v?.requiresConfirmation),
}))

const killTaskJob = jest.fn()
jest.mock("@/lib/scheduler/task-processes", () => ({
  taskTypeSpawnsProcesses: (type: string) => type === "background-command",
  listTaskProcesses: async () => ({ supported: true, jobs: [{ id: "job" }] }),
  killTaskJob: () => killTaskJob(),
}))

import {
  activateAccountDatabase,
  captureDatabaseScope,
  clearAccountDatabaseSelection,
} from "@/lib/db/schema"
import { getSharedBuiltInSkillRegistry } from "../registry"
import type { BuiltInSkill } from "../types"
import "./index"

const registry = getSharedBuiltInSkillRegistry()

function skill(id: string): BuiltInSkill {
  const found = registry.list().find((entry) => entry.id === id)
  if (!found) throw new Error(`skill not registered: ${id}`)
  return found
}

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    name: "Morning digest",
    type: "chat",
    status: "active",
    trigger: { type: "cron", cronExpression: "0 9 * * *" },
    runCount: 3,
    successCount: 2,
    failureCount: 1,
    createdBy: { kind: "agent", sessionId: "sess-1" },
    createdAt: new Date("2026-09-01T00:00:00Z"),
    updatedAt: new Date("2026-09-01T00:00:00Z"),
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  authorizeTaskWrite.mockResolvedValue({ allowed: true })
  loadSchedulerPolicy.mockResolvedValue({ agentToolsEnabled: true })
  scheduler.createTask.mockResolvedValue(task())
  scheduler.deleteTask.mockResolvedValue(true)
  scheduler.runTaskNow.mockResolvedValue({ id: "run", status: "completed", startedAt: new Date(0) })
  scheduler.updateTask.mockResolvedValue(task())
  scheduler.pauseTask.mockResolvedValue(true)
  scheduler.cancelExecution.mockResolvedValue({ cancelled: true })
  killTaskJob.mockResolvedValue({ status: "stopped" })
  scheduler.getTask.mockResolvedValue(task())
  scheduler.getAllTasks.mockResolvedValue([])
  scheduler.getTaskExecutions.mockResolvedValue([])
})

describe("account and confirmation lifetime", () => {
  const ctx = { sessionId: "sess-1", humanConfirmed: true }
  const writes: [string, Record<string, unknown>, jest.Mock][] = [
    [
      "create",
      {
        name: "n",
        type: "chat",
        trigger: { type: "interval", intervalMs: 60_000 },
        payload: { prompt: "hi" },
      },
      scheduler.createTask,
    ],
    ["delete", {}, scheduler.deleteTask],
    ["run_now", {}, scheduler.runTaskNow],
    ["set_status", { status: "paused" }, scheduler.pauseTask],
    ["update", { name: "changed" }, scheduler.updateTask],
    ["cancel_run", { runId: "run" }, scheduler.cancelExecution],
    ["stop_process", { processId: "job", kind: "job" }, killTaskJob],
  ]
  afterEach(clearAccountDatabaseSelection)

  it.each(writes)(
    "stops %s if the account changes while policy is pending",
    async (id, input, effect) => {
      scheduler.getTask.mockResolvedValue(task({ type: "background-command" }))
      authorizeTaskWrite.mockImplementationOnce(async () => {
        activateAccountDatabase("account-b")
        return { allowed: true }
      })
      const args = id === "create" ? input : { taskId: "task-1", ...input }
      await expect(skill("schedule." + id).execute(args as never, ctx)).rejects.toThrow(
        /account changed/i
      )
      expect(effect).not.toHaveBeenCalled()
    }
  )

  it.each(writes)("honors cancellation during %s authorization", async (id, input, effect) => {
    scheduler.getTask.mockResolvedValue(task({ type: "background-command" }))
    const controller = new AbortController()
    authorizeTaskWrite.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled"))
      return { allowed: true }
    })
    const args = id === "create" ? input : { taskId: "task-1", ...input }
    await expect(
      skill("schedule." + id).execute(args as never, { ...ctx, signal: controller.signal })
    ).rejects.toThrow("cancelled")
    expect(effect).not.toHaveBeenCalled()
  })

  it.each(writes)(
    "pins the original account epoch across the %s approval",
    async (id, input, effect) => {
      scheduler.getTask.mockResolvedValue(task({ type: "background-command" }))
      const entry = skill("schedule." + id)
      const args = entry.inputSchema.parse(id === "create" ? input : { taskId: "task-1", ...input })
      const invocationScope = captureDatabaseScope()
      const approved = await entry.preflight!(args as never, { ...ctx, invocationScope })
      scheduler.getTask.mockClear()
      activateAccountDatabase("account-b")
      clearAccountDatabaseSelection()
      await expect(
        entry.execute(args as never, {
          ...ctx,
          invocationScope,
          confirmationTarget: approved?.confirmationTarget,
        })
      ).rejects.toThrow(/changed/i)
      expect(scheduler.getTask).not.toHaveBeenCalled()
      expect(effect).not.toHaveBeenCalled()
    }
  )

  it("revalidates an IM binding in a fresh invocation against the original account and task", async () => {
    const entry = skill("schedule.delete")
    const args = { taskId: "task-1" }
    const reviewed = await entry.preflight!(args, ctx)
    const replay = { ...ctx, hitlBypass: true, confirmationTarget: reviewed?.confirmationTarget }
    activateAccountDatabase("account-b")
    await expect(entry.preflight!(args, replay)).rejects.toThrow(/account changed/i)
    clearAccountDatabaseSelection()
    await expect(entry.preflight!(args, replay)).resolves.toEqual(reviewed)
    await expect(entry.execute(args, replay)).resolves.toMatchObject({ status: "deleted" })
    expect(scheduler.deleteTask).toHaveBeenCalledTimes(1)
    scheduler.getTask.mockResolvedValue(task({ definitionRevision: "newer" }))
    await expect(entry.preflight!(args, replay)).rejects.toThrow(/task changed/i)
  })

  it.each(["list", "inspect"])("does not read another account after %s policy", async (id) => {
    loadSchedulerPolicy.mockImplementationOnce(async () => {
      activateAccountDatabase("account-b")
      return { agentToolsEnabled: true }
    })
    const entry = skill("schedule." + id)
    const args = entry.inputSchema.parse({ taskId: "task-1" })
    await expect(entry.execute(args as never, ctx)).rejects.toThrow(/account changed/i)
    expect(scheduler.getAllTasks).not.toHaveBeenCalled()
    expect(scheduler.getTask).not.toHaveBeenCalled()
  })
})

describe("the schedule family", () => {
  it("registers all nine skills under one family", () => {
    expect(
      registry
        .listByFamily("schedule")
        .map((s) => s.id)
        .sort()
    ).toEqual([
      "schedule.cancel_run",
      "schedule.create",
      "schedule.delete",
      "schedule.inspect",
      "schedule.list",
      "schedule.run_now",
      "schedule.set_status",
      "schedule.stop_process",
      "schedule.update",
    ])
  })

  it("classifies run_now as a write, not a read", () => {
    // It stores no row of its own, but it CAUSES the task's effects: an
    // im-push task sends a message, a background-command task runs a command.
    expect(skill("schedule.run_now").mutation).toBe("write")
  })

  it("classifies cancel_run as a write, for the mirror of run_now's reason", () => {
    // It stores no row either, and it abandons an agent turn or signals a
    // spawned process on the user's machine.
    expect(skill("schedule.cancel_run").mutation).toBe("write")
    // Stopping is the recoverable direction, so unlike delete it is not gated
    // behind a channel opt-in.
    expect(skill("schedule.cancel_run").imAccess).toBe("always")
  })

  it("keeps stop_process destructive, because a signalled process leaves work half-done", () => {
    // Cancelling a run records a cancelled execution and can be re-run.
    // Killing a process mid-write leaves whatever it was doing part-done with
    // nothing to inspect afterwards.
    expect(skill("schedule.stop_process").mutation).toBe("destructive")
    expect(skill("schedule.stop_process").imAccess).toBe("opt-in")
  })

  it("keeps delete destructive and behind a channel opt-in", () => {
    // The only irreversible verb in the family.
    expect(skill("schedule.delete").mutation).toBe("destructive")
    expect(skill("schedule.delete").imAccess).toBe("opt-in")
  })

  it("gives every non-read skill a confirm card", () => {
    // The dispatcher refuses to register a write without one, but that refusal
    // happens at runtime. This fails in CI instead.
    for (const entry of registry.listByFamily("schedule")) {
      if (entry.mutation === "read") continue
      expect(entry.hitlSurface).toBeDefined()
    }
  })

  it("names each skill's tool distinctly", () => {
    const names = registry.listByFamily("schedule").map((entry) => entry.mcpToolName)
    expect(new Set(names).size).toBe(names.length)
  })
})
