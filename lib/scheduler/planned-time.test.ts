import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

import { hasNoLeakingPii } from "@cognia/redact"
import { plannedTimeNote, withPlannedTime } from "./planned-time"

const at = (iso: string) => new Date(iso)
const task = (timezone?: string) =>
  ({
    trigger: { type: "cron", cronExpression: "0 9 * * *", ...(timezone ? { timezone } : {}) },
  }) as ScheduledTask
const run = (triggerSource: TaskExecution["triggerSource"], scheduledFor?: string) => ({
  triggerSource,
  ...(scheduledFor ? { scheduledFor: at(scheduledFor) } : {}),
})

describe("plannedTimeNote", () => {
  it.each(["backfill", "catch-up", "retry", "schedule"] as const)(
    "tells a late %s run its planned time, its zone and when it began",
    (source) => {
      const note = plannedTimeNote(
        task("Asia/Shanghai"),
        run(source, "2026-12-21T01:00:00Z"),
        at("2026-12-23T06:30:00Z")
      )
      expect(note).toContain("planned for 2026-12-21 09:00 GMT+08:00 (Monday)")
      expect(note).toContain("at 2026-12-23 14:30 GMT+08:00 (Wednesday)")
      expect(note).toContain("Time zone: Asia/Shanghai.")
    }
  )

  it.each(["run-now", "remote"] as const)("leaves a %s run on the present", (source) => {
    expect(
      plannedTimeNote(task(), run(source, "2026-12-21T01:00:00Z"), at("2026-12-23T06:30:00Z"))
    ).toBeNull()
  })

  it("says nothing when there was no planned time or the run is on time", () => {
    expect(plannedTimeNote(task(), run("event"), at("2026-12-23T06:30:00Z"))).toBeNull()
    expect(
      plannedTimeNote(
        task("UTC"),
        run("schedule", "2026-12-21T09:00:00Z"),
        at("2026-12-21T09:00:20Z")
      )
    ).toBeNull()
    expect(
      plannedTimeNote(task(), run("retry", "2026-12-21T09:00:00Z"), at("2026-12-21T08:59:59Z"))
    ).toBeNull()
  })

  it("speaks up when only a few seconds carried the run past midnight, where the task lives", () => {
    const planned = run("retry", "2026-12-21T15:59:50Z")
    const began = at("2026-12-21T16:00:10Z")
    expect(plannedTimeNote(task("Asia/Shanghai"), planned, began)).toContain(
      "planned for 2026-12-21 23:59 GMT+08:00 (Monday) and started late, at 2026-12-22 00:00"
    )
    expect(plannedTimeNote(task("UTC"), planned, began)).toBeNull()
  })

  it("tells apart the two half past ones of the night the clocks go back", () => {
    const zone = task("America/New_York")
    const first = plannedTimeNote(
      zone,
      run("backfill", "2026-11-01T05:30:00Z"),
      at("2026-11-01T06:30:00Z")
    )
    expect(first).toContain("planned for 2026-11-01 01:30 GMT-04:00")
    expect(first).toContain("at 2026-11-01 01:30 GMT-05:00")
  })

  it("uses this device's zone when the task names none", () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(
      plannedTimeNote(task(), run("backfill", "2026-12-21T01:00:00Z"), at("2026-12-23T06:30:00Z"))
    ).toContain(`Time zone: ${zone}.`)
  })
})

describe("withPlannedTime", () => {
  it("keeps the instruction first, so a slash command still leads the message", () => {
    const sent = withPlannedTime(
      "/standup yesterday",
      task("UTC"),
      run("backfill", "2026-12-21T14:30:00Z")
    )
    expect(sent.startsWith("/standup yesterday\n\n<planned_time>")).toBe(true)
    expect(hasNoLeakingPii(sent)).toBe(true)
  })

  it("sends an on-time run's instruction as written", () => {
    expect(withPlannedTime("Report", task("UTC"), run("run-now"))).toBe("Report")
  })
})
