import { normalizeTaskTrigger, isValidTimezone } from "./trigger-normalizer"
import { SchedulerError } from "./errors"

describe("trigger-normalizer", () => {
  describe("isValidTimezone", () => {
    it("returns true for valid IANA timezone", () => {
      expect(isValidTimezone("UTC")).toBe(true)
      expect(isValidTimezone("Asia/Shanghai")).toBe(true)
    })

    it("returns false for invalid timezone", () => {
      expect(isValidTimezone("Not/A-Timezone")).toBe(false)
    })
  })

  describe("normalizeTaskTrigger", () => {
    it("normalizes valid cron trigger", () => {
      const trigger = normalizeTaskTrigger({
        type: "cron",
        cronExpression: " 0 9 * * * ",
        timezone: "UTC",
        dependsOn: ["a", "b", "a"],
      })

      expect(trigger).toEqual({
        type: "cron",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        dependsOn: ["a", "b"],
      })
    })

    it("floors and keeps positive jitterMs on cron and interval triggers", () => {
      expect(
        normalizeTaskTrigger({ type: "cron", cronExpression: "0 9 * * *", jitterMs: 1500.9 })
          .jitterMs
      ).toBe(1500)
      expect(
        normalizeTaskTrigger({ type: "interval", intervalMs: 60000, jitterMs: 250 }).jitterMs
      ).toBe(250)
    })

    it("drops zero, negative, or invalid jitterMs", () => {
      expect(
        normalizeTaskTrigger({ type: "interval", intervalMs: 60000, jitterMs: 0 }).jitterMs
      ).toBeUndefined()
      expect(
        normalizeTaskTrigger({ type: "interval", intervalMs: 60000, jitterMs: -5 }).jitterMs
      ).toBeUndefined()
      expect(
        normalizeTaskTrigger({
          type: "interval",
          intervalMs: 60000,
          jitterMs: Number.NaN,
        }).jitterMs
      ).toBeUndefined()
    })

    it("throws for invalid cron expression", () => {
      expect(() =>
        normalizeTaskTrigger({
          type: "cron",
          cronExpression: "invalid-cron",
        })
      ).toThrow(SchedulerError)
    })

    it("throws for invalid timezone", () => {
      expect(() =>
        normalizeTaskTrigger({
          type: "cron",
          cronExpression: "0 9 * * *",
          timezone: "Not/A-Timezone",
        })
      ).toThrow(SchedulerError)
    })

    it("normalizes excludedDates and preserves nextRunOverride on cron and interval triggers", () => {
      const overrideRunAt = new Date("2026-10-05T14:00:00Z")
      const replacesSlot = new Date("2026-10-05T09:00:00Z")
      const cron = normalizeTaskTrigger({
        type: "cron",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        excludedDates: ["2026-10-02", "2026-10-01", "2026-10-01"],
        nextRunOverride: { runAt: overrideRunAt, replacesSlot },
      })
      expect(cron.excludedDates).toEqual(["2026-10-01", "2026-10-02"])
      expect(cron.nextRunOverride).toEqual({ runAt: overrideRunAt, replacesSlot })

      const interval = normalizeTaskTrigger({
        type: "interval",
        intervalMs: 60_000,
        excludedDates: ["2026-12-25"],
      })
      expect(interval.excludedDates).toEqual(["2026-12-25"])
    })

    it("throws for malformed excludedDates", () => {
      expect(() =>
        normalizeTaskTrigger({
          type: "cron",
          cronExpression: "0 9 * * *",
          excludedDates: ["2026-02-30"],
        })
      ).toThrow(SchedulerError)
    })

    it("keeps chosen outcomes in one order, and none for the default", () => {
      const outcomesOf = (outcomes?: unknown) =>
        normalizeTaskTrigger({
          type: "event",
          eventType: "goal:completed",
          outcomes: outcomes as never,
        })
      expect(outcomesOf(["cancelled", "failure", "cancelled"])).toMatchObject({
        outcomes: ["failure", "cancelled"],
      })
      expect(outcomesOf(["success"])).not.toHaveProperty("outcomes")
      expect(outcomesOf()).not.toHaveProperty("outcomes")
      for (const wrong of [[], ["done"], "failure"])
        expect(() => outcomesOf(wrong)).toThrow(SchedulerError)
    })

    it("normalizes interval trigger and floors interval", () => {
      const trigger = normalizeTaskTrigger({
        type: "interval",
        intervalMs: 60000.7,
      })

      expect(trigger).toEqual({
        type: "interval",
        intervalMs: 60000,
        dependsOn: undefined,
      })
    })

    it("throws for non-positive interval trigger", () => {
      expect(() =>
        normalizeTaskTrigger({
          type: "interval",
          intervalMs: 0,
        })
      ).toThrow(SchedulerError)
    })

    it("refuses an interval finer than a slot's identity, and accepts one second", () => {
      // Two 100 ms slots share one second-aligned occurrence id, so both spent
      // the run budget while only the first ran.
      for (const intervalMs of [1, 100, 999, 999.9]) {
        expect(() => normalizeTaskTrigger({ type: "interval", intervalMs })).toThrow(
          /intervalMs >= 1000/
        )
      }
      expect(normalizeTaskTrigger({ type: "interval", intervalMs: 1000 })).toMatchObject({
        intervalMs: 1000,
      })
    })

    it("T066 only accepts an interval with a representable first run", () => {
      const now = new Date("2026-01-01T00:00:00Z")
      const intervalMs = 8_640_000_000_000_000 - now.getTime()
      expect(normalizeTaskTrigger({ type: "interval", intervalMs }, { now }).intervalMs).toBe(
        intervalMs
      )
      expect(() =>
        normalizeTaskTrigger({ type: "interval", intervalMs: intervalMs + 1 }, { now })
      ).toThrow(/intervalMs/)
    })

    it("normalizes valid one-time trigger", () => {
      const future = new Date(Date.now() + 5 * 60_000)
      const trigger = normalizeTaskTrigger({
        type: "once",
        runAt: future,
      })

      expect(trigger.type).toBe("once")
      expect(trigger.runAt).toEqual(future)
    })

    it.each(["expired", "disabled", "paused"] as const)(
      "preserves a historical %s one-shot",
      (status) => {
        const runAt = new Date(0)
        expect(normalizeTaskTrigger({ type: "once", runAt }, { status })).toMatchObject({
          type: "once",
          runAt,
        })
      }
    )

    it("throws when one-time runAt is in the past", () => {
      const past = new Date(Date.now() - 60_000)
      expect(() =>
        normalizeTaskTrigger({
          type: "once",
          runAt: past,
        })
      ).toThrow(SchedulerError)
    })

    it("normalizes event trigger", () => {
      const trigger = normalizeTaskTrigger({
        type: "event",
        eventType: " workflow.completed ",
        eventSource: " system ",
      })

      expect(trigger).toEqual({
        type: "event",
        eventType: "workflow.completed",
        eventSource: "system",
        dependsOn: undefined,
      })
    })

    it("throws for missing event type", () => {
      expect(() =>
        normalizeTaskTrigger({
          type: "event",
          eventType: "  ",
        })
      ).toThrow(SchedulerError)
    })
  })
})
