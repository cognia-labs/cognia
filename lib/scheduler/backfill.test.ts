/**
 * Tests for backfill slot enumeration (pure module). Uses the real
 * cron-parser so cron slot math is verified end-to-end.
 */

import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

import { BACKFILL_MAX_SLOTS, enumerateBackfillSlots, summarizeBackfillExecutions } from "./backfill"

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "bf-task",
    name: "Backfill Task",
    type: "custom",
    trigger: { type: "cron", cronExpression: "0 * * * *", timezone: "UTC" },
    config: {
      timeout: 1000,
      maxRetries: 0,
      retryDelay: 100,
      runMissedOnStartup: false,
    },
    notification: { onStart: false, onComplete: false, onError: false },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date("2026-06-01T00:00:00Z"),
    updatedAt: new Date("2026-06-01T00:00:00Z"),
    ...overrides,
  }
}

describe("enumerateBackfillSlots", () => {
  it("enumerates hourly cron slots inside the range, inclusive of boundaries", () => {
    const slots = enumerateBackfillSlots(
      makeTask(),
      new Date("2026-06-05T01:00:00Z"),
      new Date("2026-06-05T03:00:00Z")
    )

    expect(slots.map((d) => d.toISOString())).toEqual([
      "2026-06-05T01:00:00.000Z",
      "2026-06-05T02:00:00.000Z",
      "2026-06-05T03:00:00.000Z",
    ])
  })

  it("returns oldest-first ordering", () => {
    const slots = enumerateBackfillSlots(
      makeTask(),
      new Date("2026-06-05T00:00:00Z"),
      new Date("2026-06-05T05:00:00Z")
    )
    for (let i = 1; i < slots.length; i++) {
      expect(slots[i].getTime()).toBeGreaterThan(slots[i - 1].getTime())
    }
    expect(slots).toHaveLength(6)
  })

  it("caps cron enumeration at maxSlots", () => {
    const slots = enumerateBackfillSlots(
      makeTask({ trigger: { type: "cron", cronExpression: "* * * * *", timezone: "UTC" } }),
      new Date("2026-06-01T00:00:00Z"),
      new Date("2026-06-05T00:00:00Z"),
      10
    )
    expect(slots).toHaveLength(10)
  })

  it("skips excludedDates for both cron and interval backfill enumeration", () => {
    const cronSlots = enumerateBackfillSlots(
      makeTask({
        trigger: {
          type: "cron",
          cronExpression: "0 9 * * *",
          timezone: "UTC",
          excludedDates: ["2026-06-02"],
        },
      }),
      new Date("2026-06-01T00:00:00Z"),
      new Date("2026-06-03T23:59:00Z")
    )
    expect(cronSlots.map((d) => d.toISOString())).toEqual([
      "2026-06-01T09:00:00.000Z",
      "2026-06-03T09:00:00.000Z",
    ])

    const intervalSlots = enumerateBackfillSlots(
      makeTask({
        createdAt: new Date("2026-06-01T09:00:00Z"),
        trigger: {
          type: "interval",
          intervalMs: 24 * 60 * 60_000,
          timezone: "UTC",
          excludedDates: ["2026-06-03"],
        },
      }),
      new Date("2026-06-02T00:00:00Z"),
      new Date("2026-06-04T23:59:00Z")
    )
    expect(intervalSlots.map((d) => d.toISOString())).toEqual([
      "2026-06-02T09:00:00.000Z",
      "2026-06-04T09:00:00.000Z",
    ])
  })

  it.each([
    { type: "cron", cronExpression: "* * * * *" } as const,
    { type: "interval", intervalMs: 60_000 } as const,
  ])("reaches the slots after a long excluded stretch of a minute schedule ($type)", (trigger) => {
    const excludedDates = ["2026-06-02", "2026-06-03", "2026-06-04", "2026-06-05"]
    const slots = enumerateBackfillSlots(
      makeTask({
        createdAt: new Date("2026-06-01T00:00:00Z"),
        trigger: { ...trigger, timezone: "UTC", excludedDates },
      }),
      new Date("2026-06-02T00:00:00Z"),
      new Date("2026-06-06T23:59:00Z"),
      2
    )
    expect(slots.map((d) => d.toISOString())).toEqual([
      "2026-06-06T00:00:00.000Z",
      "2026-06-06T00:01:00.000Z",
    ])
  })

  it("enumerates interval slots phase-anchored on createdAt", () => {
    const task = makeTask({
      trigger: { type: "interval", intervalMs: 3_600_000 }, // hourly
      createdAt: new Date("2026-06-01T00:30:00Z"),
    })

    const slots = enumerateBackfillSlots(
      task,
      new Date("2026-06-01T01:00:00Z"),
      new Date("2026-06-01T04:00:00Z")
    )

    // Slots are createdAt + k*interval: 01:30, 02:30, 03:30.
    expect(slots.map((d) => d.toISOString())).toEqual([
      "2026-06-01T01:30:00.000Z",
      "2026-06-01T02:30:00.000Z",
      "2026-06-01T03:30:00.000Z",
    ])
  })

  it("excludes the interval base itself (first slot is base + interval)", () => {
    const task = makeTask({
      trigger: { type: "interval", intervalMs: 60_000 },
      createdAt: new Date("2026-06-01T00:00:00Z"),
    })

    const slots = enumerateBackfillSlots(
      task,
      new Date("2026-06-01T00:00:00Z"),
      new Date("2026-06-01T00:02:00Z")
    )

    expect(slots.map((d) => d.toISOString())).toEqual([
      "2026-06-01T00:01:00.000Z",
      "2026-06-01T00:02:00.000Z",
    ])
  })

  it("caps interval enumeration at the default maximum", () => {
    const task = makeTask({
      trigger: { type: "interval", intervalMs: 1_000 },
      createdAt: new Date("2026-06-01T00:00:00Z"),
    })

    const slots = enumerateBackfillSlots(
      task,
      new Date("2026-06-01T00:00:00Z"),
      new Date("2026-06-01T01:00:00Z") // 3600 candidate slots
    )

    expect(slots).toHaveLength(BACKFILL_MAX_SLOTS)
  })

  it("returns empty for once and event triggers", () => {
    const start = new Date("2026-06-01T00:00:00Z")
    const end = new Date("2026-06-05T00:00:00Z")
    expect(
      enumerateBackfillSlots(
        makeTask({ trigger: { type: "once", runAt: new Date("2026-06-02T00:00:00Z") } }),
        start,
        end
      )
    ).toEqual([])
    expect(
      enumerateBackfillSlots(
        makeTask({ trigger: { type: "event", eventType: "custom" } }),
        start,
        end
      )
    ).toEqual([])
  })

  it("returns empty when end precedes start or maxSlots is non-positive", () => {
    expect(
      enumerateBackfillSlots(
        makeTask(),
        new Date("2026-06-05T00:00:00Z"),
        new Date("2026-06-01T00:00:00Z")
      )
    ).toEqual([])
    expect(
      enumerateBackfillSlots(
        makeTask(),
        new Date("2026-06-01T00:00:00Z"),
        new Date("2026-06-05T00:00:00Z"),
        0
      )
    ).toEqual([])
  })

  it("respects the cron timezone", () => {
    // 09:00 daily in Asia/Shanghai = 01:00 UTC.
    const slots = enumerateBackfillSlots(
      makeTask({
        trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "Asia/Shanghai" },
      }),
      new Date("2026-06-01T00:00:00Z"),
      new Date("2026-06-03T00:00:00Z")
    )

    expect(slots.map((d) => d.toISOString())).toEqual([
      "2026-06-01T01:00:00.000Z",
      "2026-06-02T01:00:00.000Z",
    ])
  })
})

describe("summarizeBackfillExecutions (F05)", () => {
  function exec(id: string, status: TaskExecution["status"]): TaskExecution {
    return {
      id,
      taskId: "bf-task",
      taskName: "Backfill Task",
      taskType: "custom",
      status,
      retryAttempt: 0,
      startedAt: new Date("2026-06-05T01:00:00Z"),
      logs: [],
    }
  }

  it("counts each execution status separately instead of treating total rows as completed", () => {
    const executions = [exec("e1", "failed"), exec("e2", "skipped"), exec("e3", "pending")]
    expect(summarizeBackfillExecutions(executions)).toEqual({
      total: 3,
      completed: 0,
      failed: 1,
      skipped: 1,
      pending: 1,
      running: 0,
      cancelled: 0,
      executions,
    })
  })

  it("counts mixed completed, running, and cancelled outcomes accurately", () => {
    const executions = [
      exec("e1", "completed"),
      exec("e2", "completed"),
      exec("e3", "running"),
      exec("e4", "cancelled"),
    ]
    expect(summarizeBackfillExecutions(executions)).toMatchObject({
      total: 4,
      completed: 2,
      failed: 0,
      skipped: 0,
      pending: 0,
      running: 1,
      cancelled: 1,
    })
  })
})
