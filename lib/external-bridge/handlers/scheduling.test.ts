/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { runOrchestrationExec } from "./orchestration"
import {
  cancelScheduledTaskCore,
  captureScheduleRequest,
  listScheduledTasksCore,
  scheduleTaskCore,
} from "./scheduling"
import type { ScheduledTask } from "@/types/scheduler"

const mockSettings = jest.fn()
jest.mock("@/lib/db/settings", () => ({ getSettings: () => mockSettings() }))
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectLocalCapabilities: () => ["sidecar"],
}))

function task(id: string, sessionId: string): ScheduledTask {
  const now = new Date("2026-07-30T00:00:00.000Z")
  return {
    id,
    name: id,
    type: "chat",
    trigger: { type: "interval", intervalMs: 60_000 },
    payload: { prompt: "x", sessionId },
    config: { timeout: 1, maxRetries: 0, retryDelay: 1, runMissedOnStartup: true },
    notification: { onStart: false, onComplete: false, onError: true },
    status: "active",
    createdBy: { kind: "agent", sessionId },
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: now,
    updatedAt: now,
  }
}

function deps(seed: ScheduledTask[] = []) {
  return {
    scheduler: {
      getTask: jest.fn(async (id: string) => seed.find((row) => row.id === id) ?? null),
      getAllTasks: jest.fn().mockResolvedValue(seed),
      createTask: jest.fn().mockImplementation(async (input) => ({
        ...task("created", input.createdBy?.sessionId ?? ""),
        ...input,
        id: "created",
        nextRunAt: new Date("2026-07-30T00:01:00.000Z"),
      })),
      deleteTask: jest.fn().mockResolvedValue(true),
    },
    getSession: jest.fn().mockResolvedValue({ id: "session-1" }),
  }
}

describe("agent scheduler handlers", () => {
  const owner = { sessionId: "session-1", taskId: "own" }
  const create = { sessionId: owner.sessionId, prompt: "run a check", intervalMs: 60_000 }
  const allowed = { agentToolsEnabled: true, agentAutoCreate: true, confirmationRequired: [] }
  function reactivate() {
    activateAccountDatabase("temporary-scheduler-account")
    clearAccountDatabaseSelection()
  }

  beforeEach(() => {
    mockSettings.mockReset().mockResolvedValue({ schedulerPermissionPolicy: allowed })
  })

  it.each(["session", "policy"])(
    "T006 refuses a create after account reactivation during %s",
    async (stage) => {
      const port = deps()
      if (stage === "session") {
        port.getSession.mockImplementationOnce(async () => {
          reactivate()
          return { id: create.sessionId }
        })
      } else {
        mockSettings.mockImplementationOnce(async () => {
          reactivate()
          return { schedulerPermissionPolicy: allowed }
        })
      }
      expect(await scheduleTaskCore(create, port)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/account changed/),
      })
      expect(port.scheduler.createTask).not.toHaveBeenCalled()
      if (stage === "session") expect(mockSettings).not.toHaveBeenCalled()
    }
  )

  it("T005 discards a task list read across an account switch", async () => {
    const port = deps()
    port.scheduler.getAllTasks.mockImplementationOnce(async () => {
      reactivate()
      return [task(owner.taskId, owner.sessionId)]
    })
    expect(await listScheduledTasksCore(owner, port)).toEqual({
      ok: false,
      error: expect.stringMatching(/account changed/),
    })
  })

  it("T005 checks the current agent policy before reading a task list", async () => {
    mockSettings.mockResolvedValueOnce({ schedulerPermissionPolicy: { agentToolsEnabled: false } })
    const port = deps()
    expect(await listScheduledTasksCore(owner, port)).toEqual({
      ok: false,
      error: expect.stringContaining("not allowed"),
    })
    expect(port.scheduler.getAllTasks).not.toHaveBeenCalled()
  })

  it("T033 refuses cancellation if the account was reactivated while authorizing", async () => {
    const port = deps([task(owner.taskId, owner.sessionId)])
    mockSettings.mockImplementationOnce(async () => {
      reactivate()
      return { schedulerPermissionPolicy: allowed }
    })
    expect(await cancelScheduledTaskCore(owner, port)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/account changed/),
    })
    expect(port.scheduler.deleteTask).not.toHaveBeenCalled()
  })

  it.each(["create", "delete"] as const)(
    "T007 drops a stopped MCP request before %s dispatch",
    async (operation) => {
      const controller = new AbortController()
      const port = deps([task(owner.taskId, owner.sessionId)])
      const request = { ...port, ...captureScheduleRequest(controller.signal) }
      mockSettings.mockImplementationOnce(async () => {
        controller.abort(new Error("request stopped"))
        return { schedulerPermissionPolicy: allowed }
      })
      const result =
        operation === "create"
          ? await scheduleTaskCore(create, request)
          : await cancelScheduledTaskCore(owner, request)
      expect(result).toEqual({ ok: false, error: "request stopped" })
      expect(port.scheduler.deleteTask).not.toHaveBeenCalled()
      expect(port.scheduler.createTask).not.toHaveBeenCalled()
    }
  )

  it.each([
    { policy: { agentToolsEnabled: false }, message: "not allowed" },
    { policy: { confirmationRequired: ["chat"] }, message: "needs your confirmation" },
  ])("T033 honors the policy on cancellation ($message)", async ({ policy, message }) => {
    const port = deps([task(owner.taskId, owner.sessionId)])
    mockSettings.mockResolvedValueOnce({ schedulerPermissionPolicy: { ...allowed, ...policy } })
    expect(await cancelScheduledTaskCore(owner, port)).toEqual({
      ok: false,
      error: expect.stringContaining(message),
    })
    expect(port.scheduler.deleteTask).not.toHaveBeenCalled()
  })

  it("T033 lists and cancels an owned task through renderer dispatch at the creation limit", async () => {
    mockSettings.mockResolvedValue({
      schedulerPermissionPolicy: { ...allowed, maxTasksPerSource: 0 },
    })
    const owned = task(owner.taskId, owner.sessionId)
    await schedulerDb.createTask(owned)
    try {
      await expect(runOrchestrationExec("list_scheduled_tasks", owner)).resolves.toEqual({
        ok: true,
        tasks: [expect.objectContaining({ id: owned.id })],
      })
      await expect(
        runOrchestrationExec("cancelScheduledTask", { arguments: [owner] })
      ).resolves.toEqual({
        ok: true,
        cancelled: true,
      })
      expect(await schedulerDb.getTask(owned.id)).toBeNull()
    } finally {
      await schedulerDb.deleteTask(owned.id)
    }
  })

  it("T007 T033 does not delete a replacement owned by another session after ownership lookup", async () => {
    const original = { ...task("replace-me", owner.sessionId), definitionRevision: "old" }
    const replacement = { ...task(original.id, "session-2"), definitionRevision: "new" }
    const scheduler = getTaskScheduler()
    await schedulerDb.createTask(original)
    const remove = jest.spyOn(scheduler, "deleteTask")
    const replaceAfterLookup = async <T>(value: T) => {
      await schedulerDb.deleteTask(original.id)
      await schedulerDb.createTask(replacement)
      return value
    }
    try {
      const port = deps()
      port.scheduler.getTask.mockImplementationOnce(async (id) =>
        replaceAfterLookup(await scheduler.getTask(id))
      )
      port.scheduler.getAllTasks.mockImplementationOnce(async () =>
        replaceAfterLookup(await scheduler.getAllTasks())
      )
      port.scheduler.deleteTask.mockImplementation(scheduler.deleteTask.bind(scheduler))
      const result = await cancelScheduledTaskCore(
        { sessionId: owner.sessionId, taskId: original.id },
        port
      )
      expect(await schedulerDb.getTask(original.id)).toMatchObject({
        createdBy: replacement.createdBy,
      })
      expect(result).toEqual({ ok: true, cancelled: false })
      expect(remove).toHaveBeenCalledWith(original.id, {
        expectedCreatedAt: original.createdAt.toISOString(),
        expectedUpdatedAt: original.updatedAt.toISOString(),
        expectedDefinitionRevision: "old",
      })
    } finally {
      remove.mockRestore()
      await schedulerDb.deleteTask(original.id)
    }
  })

  it("rejects sub-minute schedules and ambiguous trigger inputs", async () => {
    await expect(
      scheduleTaskCore({ sessionId: "session-1", prompt: "x", intervalMs: 30_000 }, deps())
    ).resolves.toEqual(expect.objectContaining({ ok: false }))
    await expect(
      scheduleTaskCore(
        {
          sessionId: "session-1",
          prompt: "x",
          intervalMs: 60_000,
          cronExpression: "* * * * *",
        },
        deps()
      )
    ).resolves.toEqual(expect.objectContaining({ ok: false }))
  })

  it("creates a provenance-scoped chat task", async () => {
    const port = deps()
    const result = await scheduleTaskCore(
      { sessionId: "session-1", prompt: "run a check", intervalMs: 60_000 },
      port
    )
    expect(result.ok).toBe(true)
    expect(port.scheduler.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "chat",
        createdBy: { kind: "agent", sessionId: "session-1" },
        payload: { sessionId: "session-1", prompt: "run a check" },
      }),
      { quota: "agent" }
    )
  })

  it("relays the policy's refusal instead of scheduling", async () => {
    // The tools used to enforce a hardcoded quota of 8 per session that no
    // setting could reach, while the user's own policy went unread.
    const port = deps()
    mockSettings.mockResolvedValueOnce({
      schedulerPermissionPolicy: { ...allowed, agentAutoCreate: false },
    })

    const result = await scheduleTaskCore(
      { sessionId: "session-1", prompt: "run a check", intervalMs: 60_000 },
      port
    )

    expect(result).toEqual({ ok: false, error: expect.stringContaining("not allowed") })
    expect(port.scheduler.createTask).not.toHaveBeenCalled()
  })

  it("refuses rather than deciding, when the policy wants the user to confirm", async () => {
    // These tools have no confirmation surface. Guessing the user's answer is
    // the one thing the setting exists to prevent.
    const port = deps()
    mockSettings.mockResolvedValueOnce({
      schedulerPermissionPolicy: { ...allowed, confirmationRequired: ["chat"] },
    })

    const result = await scheduleTaskCore(
      { sessionId: "session-1", prompt: "run a check", intervalMs: 60_000 },
      port
    )

    expect(result.ok).toBe(false)
    expect(result.error).toContain("needs your confirmation")
    expect(port.scheduler.createTask).not.toHaveBeenCalled()
  })

  it("uses the connector digest executor for an IM-bound session", async () => {
    const port = deps()
    port.getSession.mockResolvedValue({
      id: "session-1",
      projectId: "p-1",
      characterId: "char-1",
      platformBinding: { adapterId: "bot-1", conversationKey: "telegram:bot-1:chat" },
    })
    await scheduleTaskCore(
      { sessionId: "session-1", prompt: "digest", cronExpression: "0 9 * * *" },
      port
    )
    expect(port.scheduler.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection:scheduled:digest",
        payload: expect.objectContaining({
          adapterId: "bot-1",
          conversationKey: "telegram:bot-1:chat",
          sessionId: "session-1",
          projectId: "p-1",
          characterId: "char-1",
        }),
      }),
      { quota: "agent" }
    )
  })

  it("lists and cancels only tasks owned by the calling agent session", async () => {
    const port = deps([task("own", "session-1"), task("other", "session-2")])
    await expect(listScheduledTasksCore({ sessionId: "session-1" }, port)).resolves.toEqual({
      ok: true,
      tasks: [expect.objectContaining({ id: "own" })],
    })
    await expect(
      cancelScheduledTaskCore({ sessionId: "session-1", taskId: "other" }, port)
    ).resolves.toEqual({ ok: false, error: "task is not owned by this agent session" })
    await expect(
      cancelScheduledTaskCore({ sessionId: "session-1", taskId: "own" }, port)
    ).resolves.toEqual({ ok: true, cancelled: true })
    expect(port.scheduler.getAllTasks).toHaveBeenCalledTimes(1)
    expect(port.scheduler.getTask).toHaveBeenCalledWith("own")
    expect(port.scheduler.deleteTask).toHaveBeenCalledWith("own", {
      expectedCreatedAt: "2026-07-30T00:00:00.000Z",
      expectedUpdatedAt: "2026-07-30T00:00:00.000Z",
      expectedDefinitionRevision: null,
    })
  })
})
