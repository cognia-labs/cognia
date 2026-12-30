import {
  pausePlan,
  resumePlan,
  calculateNextRunTime,
  getRawNextRunAfter,
  intervalAnchor,
  taskPrecondition,
  matchesTaskPrecondition,
} from "./lifecycle-plan"
import type { ScheduledTask } from "@/types/scheduler"
import { RETIRED_MAINTENANCE_TAG } from "./maintenance-tasks"

const now = new Date("2026-11-01T12:00:00.000Z")
const task = {
  id: "t",
  type: "workflow",
  status: "paused",
  config: { maxRuns: 5 },
  runCount: 1,
  createdAt: new Date("2026-10-31T12:00:00.000Z"),
  trigger: { type: "interval", intervalMs: 60000, timezone: "UTC" },
} as ScheduledTask

it("leaves no future occurrence on a paused task that consumed its run limit", () => {
  expect(resumePlan({ ...task, runCount: 5 }, now)).toMatchObject({
    status: "expired",
    lastTerminalReason: "max-runs-reached",
    nextRunAt: undefined,
  })
})

it("plans from the next future grid slot and discards elapsed overrides", () => {
  const elapsed = new Date(now.getTime() - 1)
  const plan = resumePlan(
    { ...task, trigger: { ...task.trigger, nextRunOverride: { runAt: elapsed } } },
    now
  )
  expect(plan?.nextRunAt).toEqual(new Date(now.getTime() + 60_000))
  expect(plan?.trigger?.nextRunOverride).toBeUndefined()
  const future = new Date(now.getTime() + 1)
  expect(
    resumePlan({ ...task, trigger: { ...task.trigger, nextRunOverride: { runAt: future } } }, now)
      ?.nextRunAt
  ).toEqual(future)
})

it("advances interval and cron over excluded dates on their own schedules", () => {
  for (const trigger of [
    task.trigger,
    { type: "cron" as const, cronExpression: "0 8 * * *", timezone: "UTC" },
  ]) {
    const next = calculateNextRunTime(
      { ...task, trigger: { ...trigger, excludedDates: ["2026-11-01", "2026-11-02"] } },
      { fromDate: now }
    )
    expect(next?.toISOString()).toBe(
      trigger.type === "cron" ? "2026-11-03T08:00:00.000Z" : "2026-11-03T00:00:00.000Z"
    )
  }
})

it("never revives a retired maintenance task", () => {
  const retired = { ...task, tags: [RETIRED_MAINTENANCE_TAG] }
  expect(pausePlan(retired)).toBeNull()
  expect(resumePlan(retired, now)).toBeNull()
  expect(resumePlan({ ...task, status: "active" }, now)).toBeNull()
})

it("T066 reconstructs the original interval from a legacy cursor and its replaced slot", () => {
  const base = {
    trigger: { type: "interval" as const, intervalMs: 300_000 },
    createdAt: new Date("2030-04-20T10:00:00Z"),
    nextRunAt: new Date("2030-04-20T10:23:00Z"),
  }
  const expected = new Date("2030-04-20T09:58:00Z")
  expect(intervalAnchor(base)).toEqual(expected)
  const runAt = new Date("2030-04-20T10:30:00Z")
  expect(
    intervalAnchor({
      ...base,
      trigger: { ...base.trigger, nextRunOverride: { runAt, replacesSlot: base.nextRunAt } },
      nextRunAt: runAt,
    })
  ).toEqual(expected)
})

it("preserves the schedule anchor across manual runs and cadence revisions", () => {
  const withRun = { ...task, lastRunAt: new Date(now.getTime() - 43_000) }
  expect(calculateNextRunTime(withRun, { fromDate: now })).toEqual(new Date(now.getTime() + 60_000))
  const edited = { ...withRun, intervalAnchorMs: now.getTime() - 5_000 }
  expect(calculateNextRunTime(edited, { fromDate: now })).toEqual(new Date(now.getTime() + 55_000))
})

it("binds a legacy row with no definition revision as well as its timestamp", () => {
  const legacy = { updatedAt: now }
  const expected = taskPrecondition(legacy)
  expect(matchesTaskPrecondition(legacy, expected)).toBe(true)
  expect(matchesTaskPrecondition({ ...legacy, definitionRevision: "new" }, expected)).toBe(false)
  expect(
    matchesTaskPrecondition({ ...legacy, updatedAt: new Date(now.getTime() + 1) }, expected)
  ).toBe(false)
})

it("T130 keeps an expired schedule out of the pause and resume cycle", () => {
  expect(pausePlan({ ...task, status: "expired" })).toBeNull()
})

it("T104 checks creation time even if a replacement reused the definition and update time", () => {
  const current = { ...task, updatedAt: now, definitionRevision: "same" }
  const expected = {
    ...taskPrecondition(current),
    expectedCreatedAt: current.createdAt.toISOString(),
  }
  expect(matchesTaskPrecondition(current, expected)).toBe(true)
  expect(matchesTaskPrecondition({ ...current, createdAt: now }, expected)).toBe(false)
})

it.each([true, false])(
  "clears only the auto-pause streak when activation is possible (override=%s)",
  (override) => {
    const paused = {
      ...task,
      lastTerminalReason: "auto-paused" as const,
      failureCount: 8,
      consecutiveFailures: 3,
      trigger: {
        ...task.trigger,
        ...(override ? { nextRunOverride: { runAt: new Date(now.getTime() + 60000) } } : {}),
      },
    }
    expect({ ...paused, ...resumePlan(paused, now) }).toMatchObject({
      status: "active",
      failureCount: 8,
      consecutiveFailures: 0,
    })
    expect(resumePlan({ ...paused, runCount: 5 }, now)).not.toHaveProperty("consecutiveFailures")
    expect(resumePlan({ ...paused, lastTerminalReason: undefined }, now)).not.toHaveProperty(
      "consecutiveFailures"
    )
  }
)

it("T066 moves an anchored interval directly to the first slot after the reference", () => {
  const reference = new Date(now.getTime() + 140_000)
  expect(getRawNextRunAfter(task.trigger, reference, now)).toEqual(new Date(+now + 180_000))
  expect(getRawNextRunAfter(task.trigger, now, reference)).toEqual(new Date(+reference + 60_000))
})

it("T066 ends a cadence when the next interval no longer fits a Date", () => {
  const trigger = { ...task.trigger, intervalMs: 4_000_000_000_000_000 }
  const last = new Date(now.getTime() + 2 * trigger.intervalMs)
  const recurring = { ...task, trigger, createdAt: now }
  expect(getRawNextRunAfter(trigger, last)).toBeUndefined()
  expect(calculateNextRunTime(recurring, { fromDate: last })).toBeUndefined()
  expect(calculateNextRunTime(recurring, { fromDate: new Date(+last - 1) })).toEqual(last)
})

it("T066 preserves a future cron cursor at resume and advances past newly excluded dates", () => {
  const cursor = new Date("2026-11-04T09:00:00Z")
  const trigger = { type: "cron" as const, cronExpression: "0 9 * * *", timezone: "UTC" }
  const paused = { ...task, nextRunAt: cursor, trigger }
  expect(resumePlan(paused, now)?.nextRunAt).toEqual(cursor)
  expect(
    resumePlan({ ...paused, trigger: { ...trigger, excludedDates: ["2026-11-04"] } }, now)
      ?.nextRunAt
  ).toEqual(new Date("2026-11-05T09:00:00Z"))
})
