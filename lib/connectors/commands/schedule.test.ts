/** @jest-environment jsdom */

import {
  handleScheduleCommand,
  listVisibleScheduleTasks,
  MAX_SCHEDULES_PER_CONVERSATION,
  parseScheduleAction,
  type ScheduleCommandScheduler,
} from "./schedule"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { ScheduledTask } from "@/types/scheduler"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"

const restoreDb = setupDbTestFixture({ seeded: false })

function task(
  id: string,
  conversationKey = "telegram:bot:private",
  senderId = "alice"
): ScheduledTask {
  const now = new Date("2026-07-30T00:00:00.000Z")
  return {
    id,
    name: `Task ${id}`,
    type: "connection:scheduled:digest",
    trigger: { type: "interval", intervalMs: 300_000 },
    payload: {
      scheduleProvenance: {
        source: "im",
        adapterId: "bot",
        conversationKey,
        senderId,
      },
    },
    config: {
      timeout: 60_000,
      maxRetries: 0,
      retryDelay: 1_000,
      runMissedOnStartup: true,
    },
    notification: { onStart: false, onComplete: false, onError: true },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: now,
    updatedAt: now,
    nextRunAt: new Date("2026-07-30T00:05:00.000Z"),
  }
}

function event(): NormalizedInboundEvent {
  return {
    platform: "telegram",
    adapterId: "bot",
    selfId: "self",
    messageId: "m1",
    conversationRef: { platform: "telegram", adapterId: "bot" },
    conversationKey: "telegram:bot:private",
    sender: { id: "alice", remoteUserId: "alice", platform: "telegram", adapterId: "bot" },
    channel: { id: "private", kind: "private" },
    segments: [{ type: "text", text: "x" }],
    plainText: "x",
    mentions: { selfMentioned: false, users: [] },
    timestamp: Date.now(),
    raw: {},
  }
}

function scheduler(seed: ScheduledTask[] = []): ScheduleCommandScheduler & {
  createTask: jest.Mock
  deleteTask: jest.Mock
} {
  return {
    getAllTasks: jest.fn().mockResolvedValue(seed),
    createTask: jest.fn().mockImplementation(async (input) => ({
      ...task("created"),
      ...input,
      id: "created",
      nextRunAt: new Date("2026-07-30T00:05:00.000Z"),
    })),
    deleteTask: jest.fn().mockResolvedValue(true),
  }
}

describe("parseScheduleAction", () => {
  it("parses interval, cron, and off forms", () => {
    expect(parseScheduleAction("5m summarize")).toEqual({
      kind: "create",
      trigger: { type: "interval", intervalMs: 300_000 },
      prompt: "summarize",
    })
    expect(parseScheduleAction("cron 0 9 * * 1-5 daily digest")).toEqual({
      kind: "create",
      trigger: { type: "cron", cronExpression: "0 9 * * 1-5" },
      prompt: "daily digest",
    })
    expect(parseScheduleAction("off 2")).toEqual({ kind: "off", selector: "2" })
  })

  it("rejects sub-minute and incomplete schedules", () => {
    expect(parseScheduleAction("30s too often")).toEqual({ kind: "invalid" })
    expect(parseScheduleAction("5m")).toEqual({ kind: "invalid" })
    expect(parseScheduleAction("cron 0 9 * * *")).toEqual({ kind: "invalid" })
  })
})

describe("IM schedule policy", () => {
  it.each(["schedule", "tasks"] as const)(
    "pins %s rendering to the command's database",
    async (name) => {
      const render = jest.fn().mockResolvedValue({ type: "text", text: "preview" })
      await handleScheduleCommand({
        name,
        arg: name === "tasks" ? "" : "5m digest",
        event: event(),
        scheduler: scheduler([task("visible")]),
        reply: jest.fn(),
        renderTasks: render,
        renderScheduleCreated: render,
      })
      expect(render.mock.calls[0].at(-1)).toEqual({ assertCurrent: expect.any(Function) })
    }
  )

  it("lists only tasks from the current conversation", () => {
    expect(
      listVisibleScheduleTasks(
        [task("visible"), task("other", "telegram:bot:other")],
        "telegram:bot:private"
      ).map((row) => row.id)
    ).toEqual(["visible"])
  })

  it("creates a digest bound to the source conversation and IM failure target", async () => {
    const runtime = scheduler()
    const reply = jest.fn().mockResolvedValue(undefined)
    await handleScheduleCommand({
      name: "schedule",
      arg: "5m summarize this chat",
      event: event(),
      session: { id: "chat-1" },
      characterId: "char-1",
      reply,
      scheduler: runtime,
    })

    expect(runtime.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "connection:scheduled:digest",
        trigger: { type: "interval", intervalMs: 300_000 },
        payload: expect.objectContaining({
          adapterId: "bot",
          conversationKey: "telegram:bot:private",
          characterId: "char-1",
          prompt: "summarize this chat",
          sessionId: "chat-1",
          projectId: null,
        }),
        notification: expect.objectContaining({
          channels: ["im"],
          imTarget: { conversationKey: "telegram:bot:private" },
        }),
      }),
      {
        imScheduleProvenance: {
          source: "im",
          adapterId: "bot",
          conversationKey: "telegram:bot:private",
          senderId: "alice",
        },
      }
    )
    // The provenance is never put in the payload, where the scheduler drops it.
    expect(runtime.createTask.mock.calls[0][0].payload).not.toHaveProperty("scheduleProvenance")
  })

  it("enforces the per-conversation quota before creating", async () => {
    const runtime = scheduler(
      Array.from({ length: MAX_SCHEDULES_PER_CONVERSATION }, (_, index) => task(`task-${index}`))
    )
    const reply = jest.fn().mockResolvedValue(undefined)
    await handleScheduleCommand({
      name: "schedule",
      arg: "5m summarize",
      event: event(),
      reply,
      scheduler: runtime,
    })
    expect(runtime.createTask).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledWith(
      expect.stringContaining("最多"),
      "denied",
      expect.objectContaining({ reason: "schedule_conversation_quota" })
    )
  })

  it.each(["1", "first", "other"])(
    "refuses stale list positions, prefixes and foreign IDs (%s)",
    async (selector) => {
      const first = task("first-full")
      const current = [first, task("other", "telegram:bot:other")]
      const runtime = scheduler(current)
      const reply = jest.fn().mockResolvedValue(undefined)
      await handleScheduleCommand({
        name: "tasks",
        arg: "",
        event: event(),
        reply,
        scheduler: runtime,
      })
      expect(JSON.stringify(reply.mock.calls[0][0])).toContain("/schedule off first-full")
      current.push({ ...task("second"), createdAt: new Date(first.createdAt.getTime() + 1) })
      await handleScheduleCommand({
        name: "schedule",
        arg: `off ${selector}`,
        event: event(),
        reply,
        scheduler: runtime,
      })
      expect(runtime.deleteTask).not.toHaveBeenCalled()
      expect(reply).toHaveBeenLastCalledWith(
        expect.stringContaining("/tasks"),
        "denied",
        expect.anything()
      )
    }
  )

  it("does not report a deletion if the task changed since the lookup", async () => {
    const runtime = scheduler([task("visible")])
    runtime.deleteTask.mockResolvedValue(false)
    const reply = jest.fn().mockResolvedValue(undefined)
    await handleScheduleCommand({
      name: "schedule",
      arg: "off visible",
      event: event(),
      reply,
      scheduler: runtime,
    })
    expect(reply).toHaveBeenCalledWith(
      expect.stringContaining("/tasks"),
      "denied",
      expect.anything()
    )
  })

  it("T121 refuses an intervening replacement with the identical ID and timestamp", async () => {
    await restoreDb()
    const { createTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const engine = createTaskScheduler()
    const before = { ...task("visible"), definitionRevision: "before", status: "paused" as const }
    await schedulerDb.createTask(before)
    const runtime = scheduler([before])
    runtime.deleteTask.mockImplementation(async (id, options) => {
      await schedulerDb.deleteTask(id)
      await schedulerDb.createTask({ ...before, name: "replacement", definitionRevision: "new" })
      return engine.deleteTask(id, options)
    })
    const reply = jest.fn().mockResolvedValue(undefined)
    try {
      await handleScheduleCommand({
        name: "schedule",
        arg: "off visible",
        event: event(),
        reply,
        scheduler: runtime,
      })
      expect(reply).toHaveBeenCalledWith(expect.stringContaining("/tasks"), "denied", {
        reason: "schedule_changed",
        taskId: "visible",
      })
      expect((await schedulerDb.getTask(before.id))?.name).toBe("replacement")
    } finally {
      engine.stop()
    }
  })

  it("removes only a visible task selected by full ID", async () => {
    const runtime = scheduler([task("visible"), task("other", "telegram:bot:other")])
    await handleScheduleCommand({
      name: "schedule",
      arg: "off visible",
      event: event(),
      reply: jest.fn().mockResolvedValue(undefined),
      scheduler: runtime,
    })
    expect(runtime.deleteTask).toHaveBeenCalledWith("visible", {
      expectedCreatedAt: task("visible").createdAt.toISOString(),
      expectedUpdatedAt: task("visible").updatedAt.toISOString(),
      expectedDefinitionRevision: null,
    })
  })

  it("renders /tasks as a portable A2UI card", async () => {
    const reply = jest.fn().mockResolvedValue(undefined)
    await handleScheduleCommand({
      name: "tasks",
      arg: "",
      event: event(),
      reply,
      scheduler: scheduler([task("visible")]),
    })
    expect(reply).toHaveBeenCalledWith([expect.objectContaining({ type: "a2ui" })], "applied", {
      taskCount: 1,
    })
    expect(JSON.stringify(reply.mock.calls[0]?.[0])).toContain("cognia://scheduler/task/visible")
  })
})
