/**
 * Cron Parser Tests
 *
 * Covers the `cron-parser@5`-backed implementation: 5/6-field parsing, macros,
 * the OCPS modifiers `L`/`#`, timezone handling, the rejected `W` modifier, and
 * parity guarantees carried over from the previous hand-rolled parser
 * (DOM/DOW OR semantics, impossible-expression → null).
 */

import {
  parseCronExpression,
  validateCronExpression,
  getNextCronTime,
  getNextCronTimes,
  getNextCronSequences,
  getNextWorkflowCronTime,
  countWorkflowCronTimes,
  getPreviousCronTime,
  isWorkflowCronSlot,
  validateWorkflowCronTimezone,
  describeCronExpression,
  formatCronExpression,
  matchesCronExpression,
  validateWorkflowCronExpression,
} from "./cron-parser"
import workflowVectors from "@/protocol/workflow-cron-vectors.json"
import dialectContract from "@/test-fixtures/scheduler/cron-dialect.json"

it("T066 stops at the requested count without a date window and honors an explicit window", () => {
  const from = new Date("2026-09-25T00:00:00Z")
  const leapDay = "0 9 29 2 *"
  const first = Date.parse("2028-02-29T09:00:00Z")
  expect(getNextCronSequences(leapDay, 1, from, "UTC", undefined)).toMatchObject([
    { first, count: 1 },
  ])
  expect(getNextCronSequences(leapDay, 0, from, "UTC", undefined)).toEqual([])
  expect(getNextCronSequences(leapDay, Infinity, from, "UTC", undefined)).toEqual([])
  expect(getNextCronSequences(leapDay, 1, from, "UTC", from)).toEqual([])
  expect(getNextCronSequences(leapDay, 1, from, "UTC", new Date(first - 1))).toEqual([])
})

/** Read the wall-clock hour of `date` in a given IANA zone. */
function hourInZone(date: Date, timeZone: string): number {
  const s = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hour12: false,
  }).format(date)
  return parseInt(s, 10) % 24
}

describe("Cron Parser", () => {
  it.each([
    ["*/2 * * * *", "America/New_York", "2030-03-10T05:37:30Z", "general"],
    ["5-59/4 * * * *", "America/New_York", "2030-11-03T04:25:30Z", "general"],
    ["*/4 * * * *", "America/New_York", "2030-11-03T04:25:30Z", "workflow"],
    ["*/3 1,2,3 * * *", "America/New_York", "2030-03-10T05:53:00Z", "general"],
    ["*/4 1,2,3 * * *", "Australia/Lord_Howe", "2026-10-03T14:53:07Z", "general"],
    ["7,23,54 */2 * * * *", "Asia/Kathmandu", "2030-01-01T16:42:03Z", "general"],
  ] as const)(
    "compresses %s without changing the %s wall-clock sequence from %s (%s)",
    (cron, zone, start, dialect) => {
      const from = new Date(start)
      const until = new Date(+from + 4 * 3600_000)
      const expected = getNextCronTimes(cron, 309, from, zone, until, dialect)
      const runs = getNextCronSequences(cron, 309, from, zone, until, dialect)
      expect(
        runs.flatMap(({ first, step, count }) =>
          Array.from({ length: count }, (_, i) => new Date(first + step * i))
        )
      ).toEqual(expected)
      expect(runs.length).toBeLessThan(expected.length)
    }
  )
  it.each([
    ["30 1 * * *", "11-01T05:30", "11-01T06:15", "11-02T06:30"],
    ["30 1 * * *", "11-01T06:00", "11-01T06:15", "11-01T06:30"],
    ["30 * * * *", "11-01T05:30", "11-01T06:15", "11-01T06:30"],
    ["30 2 * * *", "03-07T07:30", "03-08T07:10", "03-08T07:30"],
    ["30 2 * * *", "03-07T07:30", "03-08T07:30", "03-09T06:30"],
  ])("keeps %s anchored at %s while seeking past %s", (expression, start, cursor, expected) => {
    const at = (value: string) => new Date("2026-" + value + ":00Z")
    const zone = "America/New_York"
    const forward = getNextCronTimes(expression, 3, at(start), zone)
    expect(forward.find((slot) => slot > at(cursor))).toEqual(at(expected))
    expect(getNextCronTime(expression, at(cursor), zone, at(start))).toEqual(at(expected))
  })

  describe("workflow TS/Rust dialect contract", () => {
    it.each(dialectContract.cases)(
      "keeps parser acceptance and next-fire parity for $expression",
      (testCase) => {
        const validation = validateWorkflowCronExpression(testCase.expression)
        expect(validation.valid).toBe(testCase.accepted)
        if (!testCase.accepted) return

        const next = getNextCronTime(
          testCase.expression,
          new Date(dialectContract.anchorUtc),
          dialectContract.timezone
        )
        expect(next?.toISOString()).toBe(new Date(testCase.nextUtc as string).toISOString())
      }
    )

    it.each(dialectContract.timezoneCases)(
      "keeps one local daily fire across $name DST",
      (testCase) => {
        const next = getNextCronTimes(
          testCase.expression,
          testCase.nextUtc.length,
          new Date(testCase.anchorUtc),
          testCase.timezone
        )
        expect(next.map((date) => date.toISOString())).toEqual(
          testCase.nextUtc.map((value) => new Date(value).toISOString())
        )
      }
    )
  })

  describe("parseCronExpression", () => {
    it("should parse valid 5-field cron expression", () => {
      const result = parseCronExpression("0 9 * * 1")
      expect(result).toEqual({
        minute: "0",
        hour: "9",
        dayOfMonth: "*",
        month: "*",
        dayOfWeek: "1",
      })
      expect(result?.seconds).toBeUndefined()
    })

    it("should parse a 6-field (seconds) expression", () => {
      const result = parseCronExpression("30 0 9 * * 1-5")
      expect(result).toEqual({
        seconds: "30",
        minute: "0",
        hour: "9",
        dayOfMonth: "*",
        month: "*",
        dayOfWeek: "1-5",
      })
    })

    it("should expand predefined macros", () => {
      expect(parseCronExpression("@daily")).toEqual({
        seconds: "0",
        minute: "0",
        hour: "0",
        dayOfMonth: "*",
        month: "*",
        dayOfWeek: "*",
      })
    })

    it("should return null for invalid format", () => {
      expect(parseCronExpression("0 9 * *")).toBeNull() // 4 fields
      expect(parseCronExpression("0 0 12 1 1 * 2026")).toBeNull() // 7 fields (year)
      expect(parseCronExpression("")).toBeNull()
    })

    it("should handle expressions with multiple spaces", () => {
      const result = parseCronExpression("  0  9  *  *  1  ")
      expect(result).toEqual({
        minute: "0",
        hour: "9",
        dayOfMonth: "*",
        month: "*",
        dayOfWeek: "1",
      })
    })
  })

  describe("validateCronExpression", () => {
    it("should validate correct expressions", () => {
      expect(validateCronExpression("* * * * *").valid).toBe(true)
      expect(validateCronExpression("0 9 * * 1").valid).toBe(true)
      expect(validateCronExpression("*/5 * * * *").valid).toBe(true)
      expect(validateCronExpression("0 9 1-15 * *").valid).toBe(true)
      expect(validateCronExpression("0,30 * * * *").valid).toBe(true)
      expect(validateCronExpression("0 9 * * 1-5").valid).toBe(true)
    })

    it("should accept the new grammar (seconds, L, #, macros, 7=Sunday)", () => {
      expect(validateCronExpression("*/30 * * * * *").valid).toBe(true) // seconds
      expect(validateCronExpression("0 0 L * *").valid).toBe(true) // last day
      expect(validateCronExpression("0 0 * * 5#2").valid).toBe(true) // 2nd Friday
      expect(validateCronExpression("@daily").valid).toBe(true) // macro
      expect(validateCronExpression("* * * * 7").valid).toBe(true) // 7 = Sunday
    })

    it("should reject invalid expressions", () => {
      expect(validateCronExpression("60 * * * *").valid).toBe(false) // minute > 59
      expect(validateCronExpression("* 24 * * *").valid).toBe(false) // hour > 23
      expect(validateCronExpression("* * 32 * *").valid).toBe(false) // day > 31
      expect(validateCronExpression("* * * 13 *").valid).toBe(false) // month > 12
      expect(validateCronExpression("").valid).toBe(false)
    })

    it("should reject the unsupported W (nearest weekday) modifier", () => {
      const result = validateCronExpression("0 0 15W * *")
      expect(result.valid).toBe(false)
      expect(result.error).toMatch(/W/)
    })

    it("should reject 7-field (year) expressions", () => {
      const result = validateCronExpression("0 0 12 1 1 * 2026")
      expect(result.valid).toBe(false)
      expect(result.error).toMatch(/year/i)
    })
  })

  describe("getNextCronTime", () => {
    it("should calculate next run time for simple expressions", () => {
      const baseDate = new Date("2024-01-15T08:30:00")
      const next = getNextCronTime("0 * * * *", baseDate)
      expect(next).not.toBeNull()
      expect(next!.getMinutes()).toBe(0)
      expect(next!.getHours()).toBe(9)
    })

    it("should calculate next run time for daily expressions", () => {
      const baseDate = new Date("2024-01-15T10:00:00")
      const next = getNextCronTime("0 9 * * *", baseDate)
      expect(next).not.toBeNull()
      expect(next!.getHours()).toBe(9)
      expect(next!.getMinutes()).toBe(0)
      expect(next!.getDate()).toBe(16) // past 9am → next day
    })

    it("should handle day of week expressions", () => {
      const baseDate = new Date("2024-01-15T08:00:00") // Monday
      const next = getNextCronTime("0 9 * * 5", baseDate)
      expect(next).not.toBeNull()
      expect(next!.getDay()).toBe(5) // Friday
    })

    it("should handle step expressions", () => {
      const baseDate = new Date("2024-01-15T08:32:00")
      const next = getNextCronTime("*/15 * * * *", baseDate)
      expect(next).not.toBeNull()
      expect([0, 15, 30, 45]).toContain(next!.getMinutes())
    })

    it("should handle seconds-granular expressions", () => {
      const baseDate = new Date("2024-01-15T08:32:05")
      const next = getNextCronTime("*/30 * * * * *", baseDate)
      expect(next).not.toBeNull()
      expect([0, 30]).toContain(next!.getSeconds())
    })

    it("should honor an explicit timezone", () => {
      // 9am in New York, computed from a UTC anchor.
      const next = getNextCronTime(
        "0 9 * * *",
        new Date("2024-01-15T00:00:00Z"),
        "America/New_York"
      )
      expect(next).not.toBeNull()
      expect(hourInZone(next!, "America/New_York")).toBe(9)
    })

    it("should return null for invalid expressions", () => {
      expect(getNextCronTime("invalid")).toBeNull()
    })

    it("should return null for impossible expressions", () => {
      expect(getNextCronTime("0 0 30 2 *")).toBeNull() // Feb 30 never happens
    })

    it("should return null for the W modifier", () => {
      expect(getNextCronTime("0 0 15W * *")).toBeNull()
    })
  })

  describe("getNextCronTimes", () => {
    it("should return multiple upcoming times", () => {
      const baseDate = new Date("2024-01-15T08:00:00")
      const times = getNextCronTimes("0 * * * *", 5, baseDate)
      expect(times.length).toBe(5)
      for (const time of times) {
        expect(time.getMinutes()).toBe(0)
      }
      // Strictly increasing.
      for (let i = 1; i < times.length; i++) {
        expect(times[i].getTime()).toBeGreaterThan(times[i - 1].getTime())
      }
    })

    it("should return empty array for invalid expressions or non-positive count", () => {
      expect(getNextCronTimes("invalid", 5)).toEqual([])
      expect(getNextCronTimes("0 * * * *", 0)).toEqual([])
    })

    it("stops at endDate instead of walking past the window", () => {
      const baseDate = new Date("2024-01-15T08:00:00")
      const endDate = new Date("2024-01-15T10:30:00")
      const times = getNextCronTimes("0 * * * *", 50, baseDate, undefined, endDate)
      expect(times.length).toBe(2)
      expect(times.every((d) => d <= endDate)).toBe(true)
      expect(getNextCronTimes("0 0 1 1 *", 4000, baseDate, undefined, endDate)).toEqual([])
    })
  })

  describe("describeCronExpression", () => {
    it("should describe common expressions in English by default", () => {
      expect(describeCronExpression("* * * * *")).toContain("every minute")
      expect(describeCronExpression("*/5 * * * *")).toContain("5 minutes")
      expect(describeCronExpression("0 * * * *")).toContain("hour")
      expect(describeCronExpression("0 9 * * 1-5")).toContain("weekdays")
      expect(describeCronExpression("0 0 0,6 * 0,6").length).toBeGreaterThan(0)
    })

    it("should describe new grammar tokens", () => {
      expect(describeCronExpression("0 0 L * *")).toContain("last day")
      expect(describeCronExpression("0 0 * * 5#2")).toMatch(/2.*Friday|Friday/)
      expect(describeCronExpression("0 0 * * 0,6")).toContain("weekends")
    })

    it("should use a translator when provided", () => {
      const t = (key: string) => `T:${key}`
      expect(describeCronExpression("* * * * *", t)).toContain("T:everyMinute")
      expect(describeCronExpression("invalid", t)).toBe("T:invalid")
    })

    it("should return error text for invalid expressions", () => {
      expect(describeCronExpression("invalid")).toBe("Invalid expression")
    })

    it("covers every field-shape branch via the English fallback", () => {
      const cases: Array<[string, string]> = [
        ["30 0 9 * * *", "at second 30"],
        ["*/30 0 9 * * *", "every 30 seconds"],
        ["0 */2 * * *", "every 2 hours"],
        ["0 9 * * *", "at 9:00"],
        ["0 0 */3 * *", "every 3 days"],
        ["0 0 15 * *", "on day 15"],
        ["0 0 L * *", "last day"],
        ["0 0 1 */2 *", "every 2 months"],
        ["0 0 1 6 *", "Jun"],
        ["0 0 * * 5#2", "occurrence"],
        ["0 0 * * 5L", "last Friday"],
        ["0 0 * * 3", "Wednesday"],
        ["0 0 * * 0,6", "weekends"],
      ]
      for (const [expr, expected] of cases) {
        expect(describeCronExpression(expr)).toContain(expected)
      }
    })

    it("keeps seconds=0/* out of the description", () => {
      // 6-field with seconds "0" should not add a seconds segment.
      expect(describeCronExpression("0 0 9 * * *")).not.toContain("second")
    })
  })

  describe("formatCronExpression", () => {
    it("should round-trip a 5-field expression byte-identically", () => {
      const parts = parseCronExpression("0 9 * * 1-5")
      expect(parts).not.toBeNull()
      expect(formatCronExpression(parts!)).toBe("0 9 * * 1-5")
    })

    it("should emit 6 fields when seconds are present", () => {
      const parts = parseCronExpression("30 0 9 * * 1")
      expect(formatCronExpression(parts!)).toBe("30 0 9 * * 1")
    })
  })

  describe("matchesCronExpression", () => {
    it("should match wildcard expression", () => {
      const date = new Date("2024-01-15T09:30:00")
      expect(matchesCronExpression("* * * * *", date)).toBe(true)
    })

    it("should match specific time", () => {
      const date = new Date("2024-01-15T09:30:00")
      expect(matchesCronExpression("30 9 * * *", date)).toBe(true)
      expect(matchesCronExpression("0 9 * * *", date)).toBe(false)
    })

    it("should match day of week", () => {
      const monday = new Date("2024-01-15T09:00:00") // Monday
      expect(matchesCronExpression("0 9 * * 1", monday)).toBe(true)
      expect(matchesCronExpression("0 9 * * 5", monday)).toBe(false)
    })

    it("should use OR/union semantics when both DOM and DOW are restricted", () => {
      // "0 0 13 * 5" → fires on the 13th OR on any Friday, at 00:00.
      expect(matchesCronExpression("0 0 13 * 5", new Date("2024-01-13T00:00:00"))).toBe(true) // Sat 13th (DOM)
      expect(matchesCronExpression("0 0 13 * 5", new Date("2024-01-05T00:00:00"))).toBe(true) // Fri 5th (DOW)
      expect(matchesCronExpression("0 0 13 * 5", new Date("2024-01-06T00:00:00"))).toBe(false) // Sat 6th (neither)
    })

    it("should return false for invalid expressions", () => {
      expect(matchesCronExpression("invalid", new Date())).toBe(false)
    })
  })
})

describe("workflow cron shared vectors", () => {
  it.each(workflowVectors.cases)("$name", (vector) => {
    expect(validateWorkflowCronExpression(vector.expression).valid).toBe(!vector.reject)
    if (vector.reject) return
    expect(
      getNextCronTimes(
        vector.expression,
        3,
        new Date(vector.from),
        vector.timezone ?? "UTC",
        undefined,
        "workflow"
      ).map((date) => date.toISOString())
    ).toEqual(vector.next?.map((value) => new Date(value).toISOString()))
  })

  it("computes the newest slot at or before a timestamp in general and workflow dialects", () => {
    expect(
      getPreviousCronTime("0 * * * *", new Date("2026-06-01T11:30:00Z"), "UTC")?.toISOString()
    ).toBe("2026-06-01T11:00:00.000Z")
    // Exact boundary and sub-second boundary both stay inclusive (<= atOrBefore).
    expect(
      getPreviousCronTime("0 * * * *", new Date("2026-06-01T11:00:00.000Z"), "UTC")?.toISOString()
    ).toBe("2026-06-01T11:00:00.000Z")
    expect(
      getPreviousCronTime("* * * * * *", new Date("2026-06-01T11:00:00.500Z"), "UTC")?.toISOString()
    ).toBe("2026-06-01T11:00:00.000Z")
    // Workflow dialect intersects DOM and DOW: 2026-03-13 is a Friday the 13th.
    expect(
      getPreviousCronTime(
        "0 9 13 * 5",
        new Date("2026-06-01T12:00:00Z"),
        "UTC",
        "workflow"
      )?.toISOString()
    ).toBe("2026-03-13T09:00:00.000Z")
    expect(
      getNextWorkflowCronTime("0 9 13 * 5", new Date("2026-03-13T08:00:00Z"), "UTC")?.toISOString()
    ).toBe("2026-03-13T09:00:00.000Z")
  })

  it.each([
    ["30 1 * * *", "04:00", "08:00", "05:30"],
    ["30 1 * * *", "06:00", "08:00", "06:30"],
    ["30 1 * * *", "05:30", "08:00", undefined],
    ["* * * * *", "04:00", "06:05", "05:59"],
    ["* * * * *", "06:00", "06:05", "06:05"],
  ])(
    "uses the same workflow slots in both directions for %s from %s until %s",
    (cron, after, until, newest) => {
      const at = (time: string) => new Date(`2026-11-01T${time}:00Z`)
      const zone = "America/New_York"
      const slots = getNextCronTimes(
        cron,
        200,
        at(after),
        zone,
        new Date(+at(until) + 1),
        "workflow"
      )
      const latest = getPreviousCronTime(cron, at(until), zone, "workflow", at(after))
      expect(latest).toEqual(newest ? at(newest) : null)
      expect(latest).toEqual(slots.at(-1) ?? null)
    }
  )

  it.each([
    ["30 2 * * *", "07:02", "07:40", null],
    ["15,45 1,2 * * *", "05:30", "07:54", "07:15"],
  ])(
    "only shifts the first missing spring slot when armed before the gap for %s",
    (cron, after, until, expected) => {
      const at = (time: string) => new Date("2026-03-08T" + time + ":00Z")
      const zone = "America/New_York"
      const newest = expected ? at(expected) : null
      expect(getNextCronTimes(cron, 10, at(after), zone, at(until)).at(-1) ?? null).toEqual(newest)
      expect(getPreviousCronTime(cron, at(until), zone, "general", at(after))).toEqual(newest)
    }
  )

  it("resumes from the shifted instant across a half-hour spring transition", () => {
    const at = (time: string) => new Date("2026-10-03T" + time + ":00Z")
    const zone = "Australia/Lord_Howe",
      cron = "15,30,45 1,2 * * *"
    expect(getNextCronTimes(cron, 10, at("15:00"), zone, at("15:56"))).toEqual([
      at("15:15"),
      at("15:45"),
    ])
    expect(getPreviousCronTime(cron, at("15:42"), zone, "general", at("15:00"))).toEqual(
      at("15:15")
    )
    expect(getPreviousCronTime(cron, at("15:56"), zone, "general", at("15:00"))).toEqual(
      at("15:45")
    )
  })

  it.each<["general" | "workflow", string, string, string, string[]]>([
    ["general", "15,45 1,2 * * *", "14:02", "15:24", ["14:15", "14:45"]],
    ["workflow", "15,45 1,2 * * *", "14:02", "15:24", ["14:15", "14:45"]],
    ["workflow", "0 * * * *", "14:02", "16:05", ["15:30"]],
    ["workflow", "45 1 * * *", "15:00", "16:05", ["15:15"]],
    ["general", "45 * * * *", "14:02", "16:05", ["14:45", "15:15"]],
    ["general", "0 * * * *", "14:02", "16:05", ["15:30"]],
  ])(
    "walks %s %s in both directions across a half-hour offset change",
    (dialect, cron, after, until, expected) => {
      const at = (time: string) => new Date("2026-04-04T" + time + ":00Z")
      const zone = "Australia/Lord_Howe"
      expect(getNextCronTimes(cron, 10, at(after), zone, at(until), dialect)).toEqual(
        expected.map(at)
      )
      expect(getPreviousCronTime(cron, at(until), zone, dialect, at(after))).toEqual(
        at(expected.at(-1)!)
      )
    }
  )

  it("counts the slots of a window up to a limit, and knows its own slots", () => {
    const from = new Date("2026-06-01T08:00:00Z")
    const count = (until: string, limit = 1_000, cron = "* * * * *") =>
      countWorkflowCronTimes(cron, from, new Date(until), "UTC", limit)
    expect(count("2026-06-01T08:00:59Z")).toBe(0)
    expect(count("2026-06-01T08:03:00Z")).toBe(3)
    expect(count("2026-06-02T08:00:00Z")).toBe(1_000)
    expect(count("2026-06-02T08:00:00Z", 2_000)).toBe(1_440)
    expect(count("2027-06-01T00:00:00Z", 10, "0 0 13 * 5")).toBe(1)

    const isSlot = (at: string) => isWorkflowCronSlot("0 0 13 * 5", new Date(at), "UTC")
    expect(isSlot("2026-11-13T00:00:00Z")).toBe(true)
    expect(isSlot("2026-06-05T00:00:00Z")).toBe(false)
    // A schedule armed inside the repeated hour fires on its second pass.
    expect(
      isWorkflowCronSlot("30 1 * * *", new Date("2026-11-01T06:30:00Z"), "America/New_York")
    ).toBe(true)
  })

  it.each([
    ["UTC", true],
    ["Asia/Shanghai", true],
    ["US/Pacific", true],
    ["utc", false],
    ["asia/shanghai", false],
    ["+08:00", false],
    ["Mars/Olympus", false],
  ])("accepts the timezone %s as the daemon does: %s", (timezone, valid) => {
    expect(validateWorkflowCronTimezone(timezone).valid).toBe(valid)
  })
})
