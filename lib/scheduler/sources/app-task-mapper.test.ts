import type { ScheduledTask } from "@/types/scheduler"
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import {
  manualRunConfirmation,
  manualRunException,
  projectionLimits,
  toUnified,
  visibleNextRunAt,
} from "./app-task-mapper"

jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: { language: "en" } }) },
}))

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

it("T066 shows a distant one-time run and hides stale or excluded cursors in summaries", () => {
  const now = Date.parse("2026-04-20T00:00:00Z")
  const runAt = new Date("2030-04-21T02:00:00Z")
  const once = makeTask({ trigger: { type: "once", runAt }, nextRunAt: runAt })
  expect(visibleNextRunAt(once, now)).toBe(+runAt)
  expect(visibleNextRunAt(toUnified(once), now)).toBe(+runAt)
  const excluded = makeTask({
    trigger: {
      type: "cron",
      cronExpression: "0 22 * * *",
      timezone: "America/New_York",
      excludedDates: ["2030-04-20"],
    },
    nextRunAt: runAt,
  })
  for (const task of [excluded, makeTask({ nextRunAt: new Date(1) })]) {
    expect(visibleNextRunAt(task, now)).toBeUndefined()
    expect(visibleNextRunAt(toUnified(task), now)).toBeUndefined()
  }
  const moved = { ...excluded, trigger: { ...excluded.trigger, nextRunOverride: { runAt } } }
  expect(visibleNextRunAt(moved, now)).toBe(+runAt)
  expect(visibleNextRunAt(toUnified(moved), now)).toBe(+runAt)
})

it("T066 hides unavailable next runs without altering the action cursor", () => {
  const nextRunAt = new Date(Date.now() + 60_000)
  const task = makeTask({ nextRunAt })
  expect(visibleNextRunAt(task)).toBe(nextRunAt.getTime())
  for (const blocked of [
    { ...task, status: "paused" as const },
    { ...task, endAt: new Date(nextRunAt.getTime() - 1) },
    { ...task, endAt: nextRunAt },
    { ...task, config: { ...task.config, maxRuns: task.runCount } },
  ]) {
    const item = toUnified(blocked)
    expect(visibleNextRunAt(blocked)).toBeUndefined()
    expect(visibleNextRunAt(item)).toBeUndefined()
    expect(item.nextRunAt).toBe(nextRunAt.getTime())
    expect(blocked.nextRunAt).toBe(nextRunAt)
  }
})

describe("toUnified (app-task-mapper)", () => {
  it("T066 anchors saved intervals without inventing a history for a draft", () => {
    const draft = {
      trigger: { type: "interval" as const, intervalMs: 60_000 },
      config: { maxRuns: 2 },
    }
    expect(projectionLimits(draft)).toEqual({ remainingRuns: 2 })
    expect(projectionLimits({ ...draft, createdAt: new Date(0), runCount: 1 })).toEqual({
      intervalAnchorMs: 0,
      remainingRuns: 1,
    })
  })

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

  it("keeps the outcomes an event task runs on, when they are not the default", () => {
    const trigger = { type: "event" as const, eventType: "goal:completed" }
    expect(toUnified(makeTask({ trigger })).triggerSummary).not.toHaveProperty("outcomes")
    expect(
      toUnified(makeTask({ trigger: { ...trigger, outcomes: ["failure"] } })).triggerSummary
    ).toMatchObject({ outcomes: ["failure"] })
  })
})

it("projects the schedule deadline, remaining budget and reconciliation totals", () => {
  const endAt = new Date("2030-03-04T00:00:00Z")
  const missedSummary = {
    at: 120,
    policy: "bounded-all" as const,
    missedCount: 10,
    skippedCount: 8,
    replayedCount: 2,
    expiredCount: 0,
    startAt: 10,
    endAt: 100,
  }
  const row = makeTask({
    endAt,
    config: { ...makeTask().config, maxRuns: 2 },
    runCount: 1,
    missedSummary,
  })
  expect(toUnified(row)).toMatchObject({
    triggerSummary: { endAtMs: endAt.getTime(), remainingRuns: 1 },
    missedSummary,
  })
})

it("supplies the cadence anchor when the next interval cursor has not been persisted yet", () => {
  const task = makeTask({ trigger: { type: "interval", intervalMs: 60_000 } })
  expect(toUnified(task).triggerSummary.intervalAnchorMs).toBe(task.createdAt.getTime())
  expect(toUnified({ ...task, intervalAnchorMs: 12345 }).triggerSummary.intervalAnchorMs).toBe(
    12345
  )
})

it("T130 keeps manual execution distinct from pause on an expired task", () => {
  const expired = toUnified(makeTask({ status: "expired" }))
  expect(expired.capabilities).toMatchObject({ runNow: true, pause: false })
})

it("T130 projects the exact creation, state and definition used to confirm an action", () => {
  const task = makeTask({
    definitionRevision: "first",
    updatedAt: new Date("2026-01-02T00:00:00Z"),
  })
  expect(toUnified(task).actionTarget).toEqual({
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: "first",
  })
  expect(toUnified(makeTask()).actionTarget?.expectedDefinitionRevision).toBeNull()
})

it("T130 distinguishes the two instants of the same repeated hour in confirmation text", async () => {
  const t = await getRuntimeTranslator("scheduler")
  const confirmation = (at: string) =>
    manualRunConfirmation(
      { limit: false, once: false, deadline: Date.parse(at) },
      { id: "task-1", name: "Daily report" },
      t
    ).text
  expect(confirmation("2021-11-07T01:30:00.123-04:00")).toContain("2021-11-07 05:30:00.123 UTC")
  expect(confirmation("2021-11-07T01:30:00.123-05:00")).toContain("2021-11-07 06:30:00.123 UTC")
})

it("T130 applies identical manual exceptions to a stored task and its projected item", () => {
  const deadline = new Date("2026-01-02T10:00:00Z")
  const task = makeTask({
    status: "paused",
    endAt: deadline,
    config: { ...makeTask().config, maxRuns: 2 },
    trigger: { type: "once", runAt: new Date(+deadline - 60_000) },
  })
  for (const item of [task, toUnified(task)]) {
    expect(manualRunException(item, +deadline - 60_001)).toBeUndefined()
    expect(manualRunException(item, +deadline - 60_000)).toEqual({ limit: false, once: true })
    expect(manualRunException(item, +deadline)).toEqual({
      limit: false,
      once: true,
      deadline: +deadline,
    })
  }
  expect(manualRunException({ ...task, runCount: 2 }, +deadline)).toEqual({
    limit: true,
    once: true,
    deadline: +deadline,
  })
})

it("T130 evaluates a notification from its timing and count fields alone", () => {
  const runAt = new Date("2026-01-02T10:00:00Z")
  expect(
    manualRunException(
      { status: "active", trigger: { type: "once", runAt }, config: { maxRuns: 1 }, runCount: 1 },
      +runAt
    )
  ).toEqual({ limit: true, once: true })
})
