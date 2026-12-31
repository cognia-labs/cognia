import {
  applyTaskEdit,
  buildTaskEditPatch,
  previewTaskTiming,
  readLocalInstant,
  sameTaskCadence,
  toLocalDateInput,
  toLocalTimeInput,
} from "./task-edit"
import type { CreateScheduledTaskInput } from "@/types/scheduler"
import { makeScheduledTask } from "@/lib/storybook/fixtures/scheduler"
import { calculateNextRunTime } from "./lifecycle-plan"
import { projectTaskFireTimes } from "./upcoming-occurrences"

it("T066 derives the same interval phase as save when a legacy row lacks an anchor", () => {
  const now = new Date("2030-04-20T10:21:00Z")
  const task = makeScheduledTask({
    trigger: { type: "interval", intervalMs: 300_000 },
    createdAt: new Date("2030-04-20T10:00:00Z"),
    nextRunAt: new Date("2030-04-20T10:23:00Z"),
  })
  const trigger = { ...task.trigger, jitterMs: 1000 }
  const saved = calculateNextRunTime({ ...task, trigger }, { fromDate: now })
  expect(saved).toEqual(task.nextRunAt)
  const preview = previewTaskTiming(task, trigger, "patch")
  expect(projectTaskFireTimes(preview, 1, now)).toEqual([saved])
})

it("T066 keeps a single override on a patch and drops it on a replacement", () => {
  const nextRunAt = new Date("2030-04-20T06:05:00Z")
  const trigger = { type: "interval" as const, intervalMs: 60_000 }
  const task = {
    trigger: { ...trigger, nextRunOverride: { runAt: nextRunAt } },
    nextRunAt,
    runCount: 3,
  }
  expect(previewTaskTiming(task, trigger, "patch")).toMatchObject(task)
  expect(previewTaskTiming(task, trigger, "replace")).toEqual({
    trigger,
    nextRunAt: undefined,
    runCount: 3,
  })
  const changed = { ...trigger, intervalMs: 120_000 }
  const timing = previewTaskTiming(task, changed, "patch")
  expect(timing.trigger).toEqual(changed)
  expect(timing.nextRunAt).toBeUndefined()
  expect(timing.runCount).toBe(3)
})

it("T066 keeps a skipped cursor for unchanged triggers and reconsiders removed exclusions", () => {
  const nextRunAt = new Date("2030-04-21T09:00:00Z")
  const cron = { type: "cron" as const, cronExpression: "0 9 * * *", timezone: "UTC" }
  const task = { trigger: cron, nextRunAt }
  const excluded = { ...task, trigger: { ...cron, excludedDates: ["2030-04-20"] } }
  for (const mode of ["patch", "replace"] as const) {
    expect(previewTaskTiming(task, { ...cron }, mode).nextRunAt).toBe(nextRunAt)
    expect(previewTaskTiming(task, { ...cron, jitterMs: 100 }, mode).nextRunAt).toBe(nextRunAt)
    expect(previewTaskTiming(task, { ...cron, dependsOn: ["first"] }, mode).nextRunAt).toBe(
      nextRunAt
    )
    expect(previewTaskTiming(excluded, cron, mode).nextRunAt).toBeUndefined()
  }
})

it("T066 shares cadence identity across persisted and draft triggers", () => {
  const once = { type: "once" as const, runAt: new Date("2030-05-14T11:24:31.456Z") }
  expect(sameTaskCadence(once, { ...once, runAt: new Date(once.runAt) })).toBe(true)
  expect(sameTaskCadence(once, { ...once, runAt: new Date(+once.runAt + 1) })).toBe(false)
  const cron = { type: "cron" as const, cronExpression: "0 9 * * *", timezone: "UTC" }
  expect(sameTaskCadence(cron, { ...cron, jitterMs: 2500 })).toBe(true)
  expect(sameTaskCadence(cron, { ...cron, timezone: "Asia/Shanghai" })).toBe(false)
})

it("keeps seconds and the original offset of ambiguous local times", () => {
  for (const original of [
    new Date("2030-05-14T11:24:31.456Z"),
    new Date("2026-11-01T06:30:31.456Z"),
  ]) {
    expect(
      readLocalInstant(toLocalDateInput(original), toLocalTimeInput(original), original)
    ).toEqual(original)
  }
})

it("diffs projected fields before JSON strips clears", () => {
  const before: CreateScheduledTaskInput = {
    name: "Original",
    type: "test",
    description: "Before",
    tags: ["old"],
    trigger: {
      type: "interval",
      intervalMs: 300_000,
      dependsOn: ["a"],
      excludedDates: ["2031-11-02"],
    },
    config: {
      maxRuns: 2,
      stopCondition: { mode: "on-success" },
      conditions: [{ kind: "new-commits" }],
    },
    notification: { imTarget: { conversationKey: "chat" }, webhookUrl: "https://example.test" },
    endAt: new Date(),
    onSuccessTaskIds: ["s"],
    onFailureTaskIds: ["f"],
  }
  expect(buildTaskEditPatch(before, { ...before, name: "New" })).toEqual({ name: "New" })
  const next = {
    name: "Original",
    type: "test" as const,
    trigger: { type: "interval" as const, intervalMs: 600_000 },
  }
  const patch = JSON.parse(JSON.stringify(buildTaskEditPatch(before, next)))
  expect(patch).toEqual({
    trigger: { intervalMs: 600_000 },
    endAt: null,
    clearFields: expect.arrayContaining([
      "description",
      "tags",
      "trigger.dependsOn",
      "trigger.excludedDates",
      "config.maxRuns",
      "config.stopCondition",
      "config.conditions",
      "notification.imTarget",
      "notification.webhookUrl",
      "onSuccessTaskIds",
      "onFailureTaskIds",
    ]),
  })
})

it("keeps the unedited fields and only clears optional fields", () => {
  const original = {
    name: "old",
    trigger: { type: "event", eventType: "init", eventSource: "a" },
    config: { timeout: 30, maxRuns: 2 },
  } as import("@/types/scheduler").ScheduledTask
  const patch = applyTaskEdit(original, {
    trigger: { eventType: "next" },
    clearFields: ["config.maxRuns"],
  })
  expect(patch).toEqual({
    trigger: { type: "event", eventType: "next", eventSource: "a" },
    config: { timeout: 30 },
  })
  expect(
    applyTaskEdit(original, { trigger: { type: "event", eventType: "next" } }, true).trigger
  ).toEqual({ type: "event", eventType: "next" })
  expect(() => applyTaskEdit(original, { clearFields: ["config.timeout" as never] })).toThrow()
  expect(original.config.maxRuns).toBe(2)
})

it("keeps partial create settings while applying clears to a copied task", () => {
  const original: CreateScheduledTaskInput = {
    name: "Copy",
    type: "test",
    trigger: { type: "event", eventType: "init" },
    config: { queueRetentionMs: 1234, maxRuns: 4 },
  }
  const edit: Partial<CreateScheduledTaskInput> = applyTaskEdit(original, {
    clearFields: ["config.maxRuns"],
    trigger: { eventType: "next" },
  })
  expect(edit).toEqual({
    config: { queueRetentionMs: 1234 },
    trigger: { type: "event", eventType: "next" },
  })
  expect(original.config?.maxRuns).toBe(4)
})

it.each([true, false])(
  "retains compatible settings on interval to cron, serialized=%s",
  (serialized) => {
    const shared = {
      timezone: "UTC",
      jitterMs: 1000,
      dependsOn: ["dep"],
      excludedDates: ["2030-11-27"],
    }
    const before: CreateScheduledTaskInput = {
      name: "a",
      type: "test",
      trigger: { type: "interval", intervalMs: 300000, ...shared },
    }
    const trigger = { type: "cron" as const, cronExpression: "0 9 * * *", ...shared }
    const patch = buildTaskEditPatch(before, { ...before, trigger })
    const edit = applyTaskEdit(before, serialized ? JSON.parse(JSON.stringify(patch)) : patch)
    expect(edit.trigger).toEqual(trigger)
    expect(edit.trigger).not.toHaveProperty("intervalMs")
  }
)
it("changing trigger kind keeps concurrent shared fields, drops incompatible fields and honors replacements", () => {
  const trigger = {
    type: "cron" as const,
    cronExpression: "0 9 * * *",
    timezone: "UTC",
    dependsOn: ["a"],
    jitterMs: 1000,
    excludedDates: ["2031-10-12"],
  }
  const before: CreateScheduledTaskInput = { name: "a", type: "test", trigger }
  const next = { type: "event" as const, eventType: "custom" }
  const subsequent = { ...before, trigger: { ...trigger, dependsOn: ["b"] } }
  expect(applyTaskEdit(subsequent, { trigger: next }).trigger).toEqual({
    ...next,
    dependsOn: ["b"],
    timezone: "UTC",
  })
  expect(applyTaskEdit(subsequent, { trigger: next }, true).trigger).toEqual(next)
})
