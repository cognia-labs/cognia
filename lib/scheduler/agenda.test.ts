import { CronExpressionParser } from "cron-parser"
import { buildAgenda, groupDayByItem } from "./agenda"
import { getNextCronTimes } from "./cron-parser"
import { dayKey } from "./upcoming-occurrences"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

const HOUR = 60 * 60 * 1000

function item(name: string, intervalMs: number, nextRunAt: number): UnifiedScheduledItem {
  return {
    unifiedId: `app:${name}`,
    kind: "app",
    sourceId: name,
    name,
    status: "active",
    triggerSummary: { type: "interval", intervalMs },
    nextRunAt,
    origin: { deepLinkHref: "/scheduler" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
  }
}

describe("buildAgenda", () => {
  const now = new Date(2026, 8, 13, 9, 0).getTime()

  it("groups projected occurrences by day, soonest first", () => {
    const agenda = buildAgenda([item("hourly", 6 * HOUR, now + HOUR)], { now, days: 2 })
    expect(agenda.next?.taskName).toBe("hourly")
    expect(agenda.days.length).toBeGreaterThanOrEqual(1)
    expect(agenda.days[0].key).toBe("2026-09-13")
    const times = agenda.occurrences.map((o) => o.date.getTime())
    expect(times).toEqual([...times].sort((a, b) => a - b))
    expect(agenda.countsByDay.get("2026-09-13")).toBe(agenda.days[0].occurrences.length)
  })

  it("expands each legacy day and full list only once, retaining chronological order", () => {
    const agenda = buildAgenda(
      [item("A", 2 * HOUR, now + HOUR), item("B", 3 * HOUR, now + 2 * HOUR)],
      { now, days: 2 }
    )
    const day = agenda.days[0]
    expect(day.occurrences).toBe(day.occurrences)
    expect(agenda.occurrences).toBe(agenda.occurrences)
    expect(agenda.occurrences[0]).toBe(day.occurrences[0])
    const times = agenda.occurrences.map((row) => row.date.getTime())
    expect(times).toEqual([...times].sort((a, b) => a - b))
    expect(times.length).toBe(agenda.totalCount)
  })

  it("is empty with nothing scheduled", () => {
    const agenda = buildAgenda([], { now })
    expect(agenda.days).toEqual([])
    expect(agenda.next).toBeUndefined()
  })

  it("projects a five-minute task across the whole window, not just its first hundred fires", () => {
    const agenda = buildAgenda([item("fast", 5 * 60 * 1000, now + 60 * 1000)], { now, days: 14 })
    const through = new Date(2026, 8, 27).getTime()
    expect(agenda.occurrences).toHaveLength(Math.ceil((through - now - 60_000) / (5 * 60_000)))
    expect(agenda.countsByDay.get("2026-09-20")).toBe(288)
  })

  it("walks a sparse schedule once for the whole calendar, including empty dates", () => {
    const cron: UnifiedScheduledItem = {
      ...item("weekday", HOUR, now + HOUR),
      triggerSummary: { type: "cron", cron: "15 8 * * 1-5" },
      nextRunAt: undefined,
    }
    const parsed = jest.spyOn(CronExpressionParser, "parse")
    try {
      const agenda = buildAgenda([cron], { now, days: 14 })
      expect(agenda.totalCount).toBe(10)
      expect(agenda.days[0].key).toBe("2026-09-14")
      expect(agenda.days.at(-1)?.key).toBe("2026-09-25")
      expect(parsed).toHaveBeenCalledTimes(1)
    } finally {
      parsed.mockRestore()
    }
  })

  it("bounds a cron walk to the window instead of enumerating years ahead", () => {
    const yearly: UnifiedScheduledItem = {
      ...item("yearly", HOUR, now + HOUR),
      triggerSummary: { type: "cron", cron: "0 0 1 1 *" },
      nextRunAt: undefined,
    }
    const started = Date.now()
    const agenda = buildAgenda([yearly], { now, days: 14 })
    expect(Date.now() - started).toBeLessThan(500)
    expect(agenda.occurrences).toEqual([])
  })
})

describe("groupDayByItem", () => {
  const now = new Date(2026, 8, 13, 9, 0).getTime()

  it("collapses a day to one entry per item with first, last and count", () => {
    const agenda = buildAgenda(
      [item("fast", 30 * 60 * 1000, now + 60 * 1000), item("daily", 24 * HOUR, now + 2 * HOUR)],
      { now, days: 1 }
    )
    const entries = groupDayByItem(agenda.days[0])
    expect(entries.map((e) => e.first.taskName)).toEqual(["fast", "daily"])
    const fast = entries[0]
    expect(fast.count).toBeGreaterThan(1)
    expect(fast.last.date.getTime()).toBeGreaterThan(fast.first.date.getTime())
    expect(entries[1]).toMatchObject({ count: 1 })
    expect(entries[1].last).toBe(entries[1].first)
  })
})

describe("bounded day summaries", () => {
  it.each([
    ["*/2 * * * *", 720],
    ["*/4 * * * *", 360],
    ["*/7 * * * *", 216],
    ["*/3 0-18 * * *", 380],
    ["*/2 * * * * *", 43200],
  ] as const)("counts %s across the whole window with a finite budget", (cron, daily) => {
    const now = new Date(2030, 0, 1).getTime()
    const task = {
      ...item("step", HOUR, now),
      nextRunAt: undefined,
      triggerSummary: { type: "cron" as const, cron, remainingRuns: daily * 20 },
    }
    const agenda = buildAgenda([task], { now })
    expect(agenda.totalCount).toBe(14 * daily - 1)
    expect(agenda.days).toHaveLength(14)
    expect(agenda.days[0].count).toBe(daily - 1)
    expect(agenda.days[13].count).toBe(daily)
    expect(agenda.truncated).toBe(false)
  })
  it("preserves a small finite budget across a skipped day without expanding fires", () => {
    const now = new Date(2030, 0, 1).getTime()
    const task = {
      ...item("step", HOUR, now),
      nextRunAt: undefined,
      triggerSummary: {
        type: "cron" as const,
        cron: "*/2 * * * *",
        remainingRuns: 724,
        excludedDates: ["2030-01-02"],
      },
    }
    const agenda = buildAgenda([task], { now })
    expect([...agenda.countsByDay]).toEqual([
      ["2030-01-01", 719],
      ["2030-01-03", 5],
    ])
    expect(agenda.days[1].entries[0].last.date).toEqual(new Date(2030, 0, 3, 0, 8))
    expect(agenda.truncated).toBe(false)
  })
  it.each([
    ["America/New_York", "2026-03-08T04:30Z"],
    ["America/New_York", "2026-11-01T03:30Z"],
    ["Australia/Lord_Howe", "2026-10-03T13:00Z"],
    ["Australia/Lord_Howe", "2026-04-04T13:00Z"],
  ])("splits the %s schedule at display midnights across %s", (timezone, instant) => {
    const from = new Date(instant)
    const until = new Date(from)
    until.setDate(until.getDate() + 3)
    until.setHours(0, 0, 0, 0)
    const cron = "*/20 * * * *"
    const expected = getNextCronTimes(cron, 300, from, timezone, new Date(+until - 1))
    const task = {
      ...item("calendar", HOUR, +expected[0]),
      triggerSummary: { type: "cron" as const, cron, timezone },
    }
    const agenda = buildAgenda([task], { now: +from, days: 3 })
    expect(agenda.occurrences.map((run) => run.date)).toEqual(expected)
    for (const day of agenda.days) {
      const dates = expected.filter((date) => dayKey(date) === day.key)
      expect(groupDayByItem(day)).toMatchObject([
        {
          first: { date: dates[0] },
          last: { date: dates.at(-1) },
          count: dates.length,
        },
      ])
    }
  })
  it("counts all fourteen days of a minute cron without enumerating them", () => {
    const now = new Date(2026, 8, 13).getTime()
    const cron = {
      ...item("dense", 60_000, now + 60_000),
      triggerSummary: { type: "cron" as const, cron: "* * * * *" },
    }
    const agenda = buildAgenda([cron], { now })
    expect(agenda.countsByDay.get("2026-09-26")).toBe(1440)
    expect(agenda.totalCount).toBe(14 * 1440 - 1)
    expect(agenda.truncated).toBe(false)
    expect(agenda.days.map((day) => day.entries.length)).toEqual(Array(14).fill(1))
    expect(agenda.days.at(-1)?.entries[0].count).toBe(1440)
  })
  it.each([
    [2, 8],
    [10, 1],
  ])("respects local day length on transition month %i", (month, day) => {
    const start = new Date(2026, month, day)
    const end = new Date(2026, month, day + 1)
    const now = start.getTime()
    const agenda = buildAgenda([item("fast", 60000, now + 60000)], { now, days: 1 })
    expect(agenda.totalCount).toBe((end.getTime() - now) / 60000 - 1)
    expect(agenda.days).toHaveLength(1)
  })
  it("uses the same cursor, deadlines and budget as the occurrence projection", () => {
    const now = new Date(2026, 8, 13, 8).getTime()
    const row = item("moved", 60000, now + 175000)
    row.triggerSummary = {
      ...row.triggerSummary,
      nextRunOverrideMs: row.nextRunAt,
      replacesSlotMs: now + 60000,
      endAtMs: now + 300000,
      remainingRuns: 2,
    }
    const agenda = buildAgenda([row], { now })
    expect(agenda.totalCount).toBe(2)
    expect(agenda.next?.date.getTime()).toBe(now + 175000)
    expect(agenda.days[0].entries[0].last.date.getTime()).toBe(now + 180000)
  })
  it("marks a deliberately truncated preview as a lower bound", () => {
    const now = new Date(2026, 8, 13, 9).getTime()
    const agenda = buildAgenda([item("limited", HOUR, now + HOUR)], { now, days: 1, maxPerTask: 2 })
    expect(agenda.truncated).toBe(true)
    expect(agenda.totalCount).toBe(2)
  })
})

it("counts an explicit occurrence cap over the whole calendar including an exact day boundary", () => {
  const now = new Date(2026, 8, 13, 22).getTime()
  const task = item("limit", HOUR, now + HOUR)
  const limited = buildAgenda([task], { now, days: 3, maxPerTask: 1 })
  expect(limited.totalCount).toBe(1)
  expect(limited.truncated).toBe(true)
  expect(limited.days[0].entries[0].truncated).toBe(true)
  expect(buildAgenda([task], { now, days: 1, maxPerTask: 1 }).truncated).toBe(false)
})
