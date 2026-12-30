import type { ScheduledTask } from "@/types/scheduler"
import { toUnified } from "./app-task-mapper"

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    name: "Daily report",
    description: "Summarize updates",
    type: "chat",
    status: "active",
    trigger: {
      type: "cron",
      cronExpression: "0 9 * * *",
      timezone: "Asia/Shanghai",
    },
    payload: { type: "chat", prompt: "hello" },
    config: {},
    notification: { onStart: false, onComplete: true, onError: true },
    runCount: 1,
    successCount: 1,
    failureCount: 0,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as ScheduledTask
}

describe("toUnified (app-task-mapper)", () => {
  it("names the app's own upkeep in the viewer's language, and a user's task as typed", () => {
    const upkeep = toUnified(makeTask({ type: "files-trash-purge", name: "Files Trash purge" }))
    expect(upkeep).toMatchObject({
      name: "Files Trash purge",
      nameKey: "unifiedNames.filesTrashPurge",
    })
    expect(toUnified(makeTask()).nameKey).toBeUndefined()
  })

  it("maps native app and plugin scheduled tasks to unified items", () => {
    const appItem = toUnified(makeTask())
    expect(appItem.unifiedId).toBe("app:task-1")
    expect(appItem.kind).toBe("app")
    expect(appItem.status).toBe("active")
    expect(appItem.origin.deepLinkHref).toBe("/scheduler?taskId=task-1")
    expect(appItem.capabilities.runNow).toBe(true)

    const pluginItem = toUnified(makeTask({ id: "p-1", type: "plugin", status: "paused" }))
    expect(pluginItem.unifiedId).toBe("plugin:p-1")
    expect(pluginItem.kind).toBe("plugin")
    expect(pluginItem.status).toBe("paused")
  })
})
