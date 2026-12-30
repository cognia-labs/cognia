import { alignOccurrenceInstant } from "@/lib/workflow/runtime/trigger-idempotency"
import { getNextCronTime } from "./cron-parser"
import {
  OCCURRENCE_RESOLUTION_MS,
  latestElapsedSlot,
  scheduledBotTickRecordId,
  scheduledOccurrenceExecutionId,
} from "./occurrence"

const SLOT = new Date("2026-10-12T09:00:00.000Z")

describe("OCCURRENCE_RESOLUTION_MS", () => {
  it("is the alignment an occurrence id uses, so slots that far apart get two ids", () => {
    for (const ms of [0, 1, 999, 1_000, 1_999, 2_000, SLOT.getTime() + 437]) {
      expect(alignOccurrenceInstant(ms)).toBe(
        Math.floor(ms / OCCURRENCE_RESOLUTION_MS) * OCCURRENCE_RESOLUTION_MS
      )
    }
    const id = (offset: number) =>
      scheduledOccurrenceExecutionId({
        taskId: "t",
        triggerSource: "schedule",
        scheduledFor: new Date(SLOT.getTime() + 999 + offset),
      })
    expect(id(0)).not.toBe(id(OCCURRENCE_RESOLUTION_MS))
  })
})

describe("scheduledOccurrenceExecutionId", () => {
  it("names a slot's automatic fire the same way whenever it fires", () => {
    const onTime = scheduledOccurrenceExecutionId({
      taskId: "task_1",
      triggerSource: "schedule",
      scheduledFor: SLOT,
    })
    const caughtUp = scheduledOccurrenceExecutionId({
      taskId: "task_1",
      triggerSource: "catch-up",
      scheduledFor: new Date(SLOT.getTime() + 400),
    })
    expect(onTime).toBe(`occ-task_1-${SLOT.getTime()}`)
    expect(caughtUp).toBe(onTime)
    // Usable as a directory name.
    expect(onTime).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it("identifies a descendant by root and task across event and forwarding paths", () => {
    const input = { taskId: "a-b", rootExecutionId: "c", triggerSource: "event" as const }
    const id = scheduledOccurrenceExecutionId(input)
    expect(id).toMatch(/^[a-zA-Z0-9_-]{1,100}$/)
    expect(scheduledOccurrenceExecutionId({ ...input, triggerSource: "dependency" })).toBe(id)
    expect(scheduledOccurrenceExecutionId({ ...input, taskId: "other" })).not.toBe(id)
    expect(scheduledOccurrenceExecutionId({ ...input, rootExecutionId: "other" })).not.toBe(id)
    expect(
      scheduledOccurrenceExecutionId({ ...input, taskId: "a", rootExecutionId: "b-c" })
    ).not.toBe(id)
    expect(scheduledOccurrenceExecutionId({ ...input, triggerSource: "retry" })).toBeUndefined()
  })

  it("keeps two slots and two tasks apart", () => {
    const base = { taskId: "task_1", triggerSource: "schedule" as const, scheduledFor: SLOT }
    expect(
      scheduledOccurrenceExecutionId({ ...base, scheduledFor: new Date(SLOT.getTime() + 60_000) })
    ).not.toBe(scheduledOccurrenceExecutionId(base))
    expect(scheduledOccurrenceExecutionId({ ...base, taskId: "task_2" })).not.toBe(
      scheduledOccurrenceExecutionId(base)
    )
  })

  it("leaves a start somebody asked for unkeyed", () => {
    for (const triggerSource of ["run-now", "retry", "event", "dependency", "remote", "backfill"]) {
      expect(
        scheduledOccurrenceExecutionId({
          taskId: "task_1",
          triggerSource: triggerSource as never,
          scheduledFor: SLOT,
        })
      ).toBeUndefined()
    }
    expect(
      scheduledOccurrenceExecutionId({ taskId: "task_1", triggerSource: "schedule" })
    ).toBeUndefined()
  })
})

describe("latestElapsedSlot", () => {
  it.each([99_999, 100_000, 100_001, 172_800])(
    "preserves a subsecond grid after %i intervals",
    (elapsed) => {
      const nextRunAt = new Date(+SLOT + 123)
      const now = new Date(+nextRunAt + elapsed * 1_000 + 877)
      expect(
        latestElapsedSlot({
          nextRunAt,
          now,
          trigger: { type: "interval", intervalMs: 1_000 },
        })
      ).toEqual(new Date(+nextRunAt + elapsed * 1_000))
    }
  )

  it("jumps over seventy days of minutes without losing eight hundred of them", () => {
    const now = new Date(+SLOT + 70 * 86_400_000 + 335)
    expect(
      latestElapsedSlot({
        nextRunAt: SLOT,
        now,
        trigger: { type: "cron", cronExpression: "* * * * *", timezone: "UTC" },
      })
    ).toEqual(new Date(+now - 335))
  })

  it.each([
    ["30 1 * * *", "04:00", "05:30"],
    ["30 1 * * *", "06:00", "06:30"],
    ["30 * * * *", "04:00", "06:30"],
  ])(
    "honors the app cron's forward DST sequence for %s from %s",
    (cronExpression, start, latest) => {
      const stamp = (time: string) => new Date(`2026-11-01T${time}:00Z`)
      const timezone = "America/New_York"
      const nextRunAt = getNextCronTime(cronExpression, stamp(start), timezone)!
      const slot = latestElapsedSlot({
        nextRunAt,
        now: stamp("07:15"),
        trigger: { type: "cron", cronExpression, timezone },
      })
      expect(slot).toEqual(stamp(latest))
    }
  )

  it.each([
    { type: "interval", intervalMs: 60_000 },
    { type: "cron", cronExpression: "* * * * *" },
  ] as const)("skips entire excluded local dates for $type across a DST change", (trigger) => {
    const slot = latestElapsedSlot({
      nextRunAt: SLOT,
      now: new Date("2026-11-02T06:15:00Z"),
      trigger: {
        ...trigger,
        timezone: "America/New_York",
        excludedDates: ["2026-11-02", "2026-11-01"],
      },
    })
    expect(slot).toEqual(new Date("2026-11-01T03:59:00Z"))
  })

  it("resumes the original cadence after an early override replaces its regular slot", () => {
    const nextRunAt = new Date(+SLOT - 20 * 60_000)
    const trigger = {
      type: "interval" as const,
      intervalMs: 3_600_000,
      nextRunOverride: { runAt: nextRunAt, replacesSlot: SLOT },
    }
    expect(latestElapsedSlot({ nextRunAt, now: SLOT, trigger })).toEqual(nextRunAt)
    expect(latestElapsedSlot({ nextRunAt, now: new Date(+SLOT + 6_000_000), trigger })).toEqual(
      new Date(+SLOT + 3_600_000)
    )
  })

  const hourly = { type: "interval" as const, intervalMs: 3_600_000 }

  it("is the persisted slot when the wake came just after it", () => {
    const now = new Date(SLOT.getTime() + 90_000)
    expect(latestElapsedSlot({ nextRunAt: SLOT, now, trigger: hourly })).toEqual(SLOT)
  })

  it("is the last elapsed slot after a long sleep, the same on every later wake", () => {
    const at = (ms: number) =>
      latestElapsedSlot({ nextRunAt: SLOT, now: new Date(ms), trigger: hourly })
    const lastElapsed = new Date(SLOT.getTime() + 3 * 3_600_000)
    expect(at(SLOT.getTime() + 3 * 3_600_000 + 5_000)).toEqual(lastElapsed)
    expect(at(SLOT.getTime() + 3 * 3_600_000 + 50 * 60_000)).toEqual(lastElapsed)
  })

  it("has no slot for an early wake or an unscheduled task", () => {
    expect(
      latestElapsedSlot({ nextRunAt: SLOT, now: new Date(SLOT.getTime() - 1), trigger: hourly })
    ).toBeUndefined()
    expect(latestElapsedSlot({ nextRunAt: undefined, now: SLOT, trigger: hourly })).toBeUndefined()
  })

  it("stops at a schedule with no further slot, or one that does not advance", () => {
    const now = new Date(SLOT.getTime() + 10 * 3_600_000)
    expect(
      latestElapsedSlot({ nextRunAt: SLOT, now, trigger: { type: "once", runAt: SLOT } })
    ).toEqual(SLOT)
    expect(
      latestElapsedSlot({ nextRunAt: SLOT, now, trigger: { type: "interval", intervalMs: 0 } })
    ).toEqual(SLOT)
  })
})

describe("scheduledBotTickRecordId", () => {
  const oneOff = jest.fn((prefix: string) => `${prefix}_random`)

  it("keys a timed tick on its slot, so firing it again lands on the same delivery", () => {
    const base = { installationId: "inst", triggerId: "trg", oneOff }
    const first = scheduledBotTickRecordId({
      ...base,
      triggerSource: "schedule",
      scheduledFor: SLOT,
    })
    // The same slot reached again, by the catch-up path.
    const caughtUp = scheduledBotTickRecordId({
      ...base,
      triggerSource: "catch-up",
      scheduledFor: SLOT,
    })
    expect(first).toBe(`inst-trg@${SLOT.getTime()}`)
    expect(caughtUp).toBe(first)
    const nextSlot = scheduledBotTickRecordId({
      ...base,
      triggerSource: "schedule",
      scheduledFor: new Date(SLOT.getTime() + 60_000),
    })
    expect(nextSlot).not.toBe(first)
  })

  it("makes a tick started by hand, or a retry, its own event", () => {
    expect(
      scheduledBotTickRecordId({
        installationId: "inst",
        triggerId: "trg",
        triggerSource: "retry",
        scheduledFor: SLOT,
        oneOff,
      })
    ).toBe("inst-trg_random")
    expect(
      scheduledBotTickRecordId({
        installationId: "inst",
        triggerId: "trg",
        triggerSource: "run-now",
        scheduledFor: SLOT,
        oneOff,
      })
    ).toBe("inst-trg_random")
    expect(
      scheduledBotTickRecordId({
        installationId: "inst",
        triggerId: "trg",
        triggerSource: "schedule",
        oneOff,
      })
    ).toBe("inst-trg_random")
  })
})

it("T066 keeps the original interval phase for an override without a replacement slot", () => {
  const intervalMs = 3_600_000
  const nextRunAt = new Date(+SLOT + 1.5 * intervalMs)
  expect(
    latestElapsedSlot({
      nextRunAt,
      now: new Date(+SLOT + 2.25 * intervalMs),
      trigger: { type: "interval", intervalMs, nextRunOverride: { runAt: nextRunAt } },
      intervalAnchorMs: +SLOT,
    })
  ).toEqual(new Date(+SLOT + 2 * intervalMs))
})
