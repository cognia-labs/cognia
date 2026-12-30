import { buildAgenda } from "./agenda"
import { getNextCronTimes } from "./cron-parser"
import {
  computeUnifiedOccurrences,
  countOccurrencesByDay,
  dayKey,
  groupOccurrencesByDay,
  groupOccurrencesByTask,
  projectTaskFireTimes,
  projectTriggerFireTimes,
  scheduleProjection,
  type Occurrence,
} from "./upcoming-occurrences"

it("T066 gives the editor and task readers the same cursor, deadline and run budget", () => {
  const from = new Date("2030-04-20T06:00:00Z")
  const task = {
    trigger: { type: "interval" as const, intervalMs: 60_000 },
    nextRunAt: new Date(+from + 90_000),
    endAt: new Date(+from + 210_000),
    config: { maxRuns: 3 },
    runCount: 1,
  }
  expect(projectTaskFireTimes(task, 10, from)).toEqual([task.nextRunAt, new Date(+from + 150_000)])
  expect(projectTaskFireTimes({ ...task, runCount: 2 }, 10, from)).toEqual([task.nextRunAt])
  expect(projectTaskFireTimes({ ...task, runCount: 3 }, 10, from)).toEqual([])
})

it.each([
  ["2030-03-10T05:00:00Z", "2030-03-11T04:00:00Z", 690],
  ["2030-11-03T04:00:00Z", "2030-11-04T05:00:00Z", 750],
] as const)(
  "counts a two-minute cron on a New York clock change from %s until %s",
  (from, until, count) => {
    const start = Date.parse(from)
    const stop = Date.parse(until)
    const day = scheduleProjection(
      { type: "cron", cron: "*/2 * * * *", timezone: "America/New_York", nextRunAtMs: start },
      start,
      stop,
      10000
    )
    expect(day.count).toBe(count)
    expect(day.sequences).toHaveLength(count / 30)
    const last = day.sequences.at(-1)!
    expect(last.first + last.step * (last.count - 1)).toBe(stop - 120000)
  }
)

describe("dayKey", () => {
  it("formats a local YYYY-MM-DD key", () => {
    expect(dayKey(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05")
    expect(dayKey(new Date(2026, 11, 1, 0, 0))).toBe("2026-12-01")
  })
})

describe("groupOccurrencesByDay", () => {
  it("buckets a sorted list into per-day groups at local midnight", () => {
    const occs: Occurrence[] = [
      occ("2026-01-05T09:00:00"),
      occ("2026-01-05T18:00:00"),
      occ("2026-01-06T00:00:00"),
    ]
    const days = groupOccurrencesByDay(occs)
    expect(days).toHaveLength(2)
    expect(days[0].occurrences).toHaveLength(2)
    expect(days[0].date.getHours()).toBe(0)
    expect(days[1].key).toBe("2026-01-06")
  })

  it("returns an empty array for no occurrences", () => {
    expect(groupOccurrencesByDay([])).toEqual([])
  })
})

describe("countOccurrencesByDay", () => {
  it("counts occurrences per day key", () => {
    const counts = countOccurrencesByDay([
      occ("2026-01-05T09:00:00"),
      occ("2026-01-05T18:00:00"),
      occ("2026-01-07T10:00:00"),
    ])
    expect(counts.get("2026-01-05")).toBe(2)
    expect(counts.get("2026-01-07")).toBe(1)
    expect(counts.get("2026-01-06")).toBeUndefined()
  })
})

describe("groupOccurrencesByTask", () => {
  it("collapses a task's repeated runs into one group, ordered by first run", () => {
    const groups = groupOccurrencesByTask([
      occ("2026-01-05T09:00:00", "a", "Alpha"),
      occ("2026-01-05T09:05:00", "b", "Beta"),
      occ("2026-01-05T09:10:00", "a", "Alpha"),
    ])
    expect(groups.map((g) => g.taskId)).toEqual(["a", "b"])
    expect(groups[0].times.map((d) => d.getMinutes())).toEqual([0, 10])
    expect(groups[1].times).toHaveLength(1)
  })

  it("carries the task metadata onto the group", () => {
    const [group] = groupOccurrencesByTask([occ("2026-01-05T09:00:00", "a", "Alpha")])
    expect(group).toMatchObject({
      taskId: "a",
      taskName: "Alpha",
      taskType: "chat",
      triggerType: "cron",
      status: "active",
      kind: "app",
    })
  })

  it("drops an exact duplicate instant for the same task", () => {
    const groups = groupOccurrencesByTask([
      occ("2026-01-05T09:00:00", "a", "Alpha"),
      occ("2026-01-05T09:00:00", "a", "Alpha"),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].times).toHaveLength(1)
  })

  it("keeps the same instant when it belongs to different tasks", () => {
    const groups = groupOccurrencesByTask([
      occ("2026-01-05T09:00:00", "a", "Alpha"),
      occ("2026-01-05T09:00:00", "b", "Beta"),
    ])
    expect(groups).toHaveLength(2)
  })

  it("returns an empty list for no occurrences", () => {
    expect(groupOccurrencesByTask([])).toEqual([])
  })
})

function occ(iso: string, taskId = "x", taskName = "X"): Occurrence {
  return {
    taskId,
    taskName,
    taskType: "chat",
    triggerType: "cron",
    status: "active",
    kind: "app",
    date: new Date(iso),
  }
}

// ---------------------------------------------------------------------------
// Cross-source projection (computeUnifiedOccurrences)
// ---------------------------------------------------------------------------

describe("computeUnifiedOccurrences", () => {
  const from = new Date("2026-03-02T00:00:00Z")

  function unified(
    overrides: Partial<import("@/types/scheduler/unified").UnifiedScheduledItem> & {
      sourceId: string
    }
  ): import("@/types/scheduler/unified").UnifiedScheduledItem {
    const kind = overrides.kind ?? "app"
    return {
      unifiedId: `${kind}:${overrides.sourceId}`,
      kind,
      name: "Item",
      status: "active",
      triggerSummary: { type: "interval", intervalMs: 60 * 60 * 1000 },
      origin: { deepLinkHref: "/scheduler" },
      capabilities: { runNow: true, pause: true, edit: true, delete: true },
      ...overrides,
    } as import("@/types/scheduler/unified").UnifiedScheduledItem
  }

  it.each([
    [2, 8],
    [10, 1],
  ])("uses local calendar days across transition %i/%i", (month, day) => {
    const from = new Date(2026, month, day, 0)
    const end = new Date(2026, month, day + 1, 0)
    const rows = computeUnifiedOccurrences([unified({ sourceId: "hourly" })], { from, days: 1 })
    expect(rows).toHaveLength((end.getTime() - from.getTime()) / 3600000 - 1)
  })
  it("does not resurrect a skipped cron or project past the deadline and remaining budget", () => {
    const first = Date.parse("2026-03-03T09:00:00Z")
    const triggerSummary = { type: "cron" as const, cron: "0 9 * * *", timezone: "UTC" }
    const project = (
      extra: Partial<typeof triggerSummary> & { endAtMs?: number; remainingRuns?: number }
    ) =>
      computeUnifiedOccurrences(
        [
          unified({
            sourceId: "cron",
            nextRunAt: first,
            triggerSummary: { ...triggerSummary, ...extra },
          }),
        ],
        { from, days: 14 }
      ).map((x) => x.date.getTime())
    expect(project({ remainingRuns: 1 })).toEqual([first])
    expect(project({ endAtMs: first + 86_400_000 })).toEqual([first])
    expect(project({ remainingRuns: 0 })).toEqual([])
    expect(project({ endAtMs: first })).toEqual([])
  })

  it.each([
    ["30 2 * * *", "America/New_York", "2026-03-08T06:12:00Z", "2026-03-08T07:30:00Z"],
    ["0,30 2 * * *", "America/New_York", "2026-03-08T06:44:00Z", "2026-03-08T07:00:00Z"],
    ["15 2 * * *", "Australia/Lord_Howe", "2026-10-03T15:17:00Z", "2026-10-03T15:45:00Z"],
    ["30 1 * * *", "America/New_York", "2026-11-01T06:02:00Z", "2026-11-01T06:30:00Z"],
  ])("keeps the engine cursor and budget for %s in %s starting %s", (cron, timezone, at, first) => {
    const from = new Date(at)
    const expected = getNextCronTimes(cron, 3, from, timezone)
    const nextRunAt = new Date(first)
    expect(expected[0]).toEqual(nextRunAt)
    const trigger = { type: "cron" as const, cronExpression: cron, timezone }
    const task = unified({
      sourceId: "clock-change",
      nextRunAt: +nextRunAt,
      triggerSummary: { type: "cron", cron, timezone, remainingRuns: 3 },
    })
    for (const start of [from, nextRunAt]) {
      const agenda = buildAgenda([task], { now: +start, days: 5 })
      expect(agenda.totalCount).toBe(3)
      expect(agenda.occurrences.map((run) => run.date)).toEqual(expected)
      expect(projectTriggerFireTimes(trigger, 3, { from: start, nextRunAt })).toEqual(expected)
      expect(projectTriggerFireTimes(trigger, 1, { from: start, nextRunAt })).toEqual([nextRunAt])
    }
    const expired = { from, nextRunAt, endAtMs: +nextRunAt }
    expect(projectTriggerFireTimes(trigger, 3, expired)).toEqual([])
  })

  it("does not restore a clock-shifted cursor that was excluded or replaced", () => {
    const from = new Date("2026-03-08T06:12:00Z")
    const nextRunAt = new Date("2026-03-08T07:30:00Z")
    const following = new Date("2026-03-09T06:30:00Z")
    const trigger = {
      type: "cron" as const,
      cronExpression: "30 2 * * *",
      timezone: "America/New_York",
    }
    const skipped = { ...trigger, excludedDates: ["2026-03-08"] }
    expect(projectTriggerFireTimes(skipped, 1, { from, nextRunAt })).toEqual([following])
    const runAt = new Date("2026-03-08T07:00:00Z")
    const moved = { ...trigger, nextRunOverride: { runAt, replacesSlot: nextRunAt } }
    expect(projectTriggerFireTimes(moved, 2, { from, nextRunAt: runAt })).toEqual([
      runAt,
      following,
    ])
  })

  it("treats a late moved slot as next and resumes on the original interval grid", () => {
    const at = from.getTime()
    const override = at + 175000
    const projected = computeUnifiedOccurrences(
      [
        unified({
          sourceId: "override",
          nextRunAt: override,
          triggerSummary: {
            type: "interval",
            intervalMs: 60000,
            replacesSlotMs: at + 60000,
            nextRunOverrideMs: override,
            remainingRuns: 3,
          },
        }),
      ],
      { from, days: 1 }
    )
    expect(projected.map((x) => x.date.getTime() - at)).toEqual([175000, 180000, 240000])
  })

  it("projects every source, not just app items", () => {
    const occ = computeUnifiedOccurrences(
      [
        unified({ sourceId: "a", kind: "app", name: "App task" }),
        unified({
          sourceId: "b",
          kind: "workflow",
          name: "Workflow trigger",
          triggerSummary: { type: "cron", cron: "0 * * * *" },
        }),
        unified({
          sourceId: "c",
          kind: "backup",
          name: "Backup",
          triggerSummary: { type: "interval", intervalMs: 2 * 60 * 60 * 1000 },
        }),
      ],
      { from, days: 1 }
    )
    expect(new Set(occ.map((o) => o.kind))).toEqual(new Set(["app", "workflow", "backup"]))
  })

  it("projects a workflow cron on the dates its daemon fires (T11)", () => {
    const project = (cronDialect?: "workflow") =>
      computeUnifiedOccurrences(
        [
          unified({
            sourceId: "wf",
            kind: "workflow",
            triggerSummary: { type: "cron", cron: "0 9 13 * 5", timezone: "UTC", cronDialect },
          }),
        ],
        { from, days: 14 }
      ).map((o) => o.date.toISOString())
    expect(project("workflow")).toEqual(["2026-03-13T09:00:00.000Z"])
    expect(project()).toHaveLength(2)
  })

  it("tags each occurrence with its source kind and routes by unifiedId", () => {
    const occ = computeUnifiedOccurrences(
      [unified({ sourceId: "x", kind: "connector", name: "Outbound queue" })],
      { from, days: 1 }
    )
    expect(occ[0].kind).toBe("connector")
    expect(occ[0].taskId).toBe("connector:x")
  })

  it("skips items that are not active", () => {
    const occ = computeUnifiedOccurrences(
      [
        unified({ sourceId: "p", status: "paused" }),
        unified({ sourceId: "d", status: "disabled" }),
      ],
      { from, days: 2 }
    )
    expect(occ).toEqual([])
  })

  it("anchors interval expansion on the source-reported next run", () => {
    const nextRunAt = from.getTime() + 15 * 60 * 1000
    const occ = computeUnifiedOccurrences(
      [
        unified({
          sourceId: "a",
          nextRunAt,
          triggerSummary: { type: "interval", intervalMs: 60 * 60 * 1000 },
        }),
      ],
      { from, days: 1 }
    )
    expect(occ[0].date.getTime()).toBe(nextRunAt)
  })

  it("falls back to the known next run for a trigger it cannot expand", () => {
    const nextRunAt = from.getTime() + 3 * 60 * 60 * 1000
    const occ = computeUnifiedOccurrences(
      [
        unified({
          sourceId: "sys",
          kind: "system",
          nextRunAt,
          triggerSummary: { type: "event", eventType: "os" },
        }),
      ],
      { from, days: 1 }
    )
    expect(occ).toHaveLength(1)
    expect(occ[0].date.getTime()).toBe(nextRunAt)
    expect(occ[0].kind).toBe("system")
  })

  it("T066 never extends an empty or explicitly bounded calendar to a distant cursor", () => {
    const nextRunAt = Date.parse("2030-09-26T08:00:00Z")
    const item = unified({
      sourceId: "far",
      nextRunAt,
      triggerSummary: { type: "once", runAtMs: nextRunAt },
    })
    expect(computeUnifiedOccurrences([item], { from, days: 366 })).toEqual([])
    expect(computeUnifiedOccurrences([item], { from: new Date(nextRunAt), days: 0 })).toEqual([])
    expect(computeUnifiedOccurrences([item], { from: new Date(nextRunAt), days: 1 })).toHaveLength(
      1
    )
  })

  it("drops an unexpandable item whose next run is outside the window", () => {
    const occ = computeUnifiedOccurrences(
      [
        unified({
          sourceId: "sys",
          kind: "system",
          nextRunAt: from.getTime() + 30 * 24 * 60 * 60 * 1000,
          triggerSummary: { type: "event" },
        }),
      ],
      { from, days: 1 }
    )
    expect(occ).toEqual([])
  })

  it("returns occurrences sorted ascending by date", () => {
    const occ = computeUnifiedOccurrences(
      [
        unified({
          sourceId: "late",
          nextRunAt: from.getTime() + 5 * 60 * 60 * 1000,
          triggerSummary: { type: "once", runAtMs: from.getTime() + 5 * 60 * 60 * 1000 },
        }),
        unified({
          sourceId: "early",
          triggerSummary: { type: "once", runAtMs: from.getTime() + 60 * 60 * 1000 },
        }),
      ],
      { from, days: 1 }
    )
    expect(occ.map((o) => o.taskId)).toEqual(["app:early", "app:late"])
  })

  it("skips excludedDates and reflects a one-off nextRunOverride in unified projections", () => {
    const occ = computeUnifiedOccurrences(
      [
        unified({
          sourceId: "holidays",
          nextRunAt: Date.UTC(2026, 8, 25, 14, 0),
          triggerSummary: {
            type: "cron",
            cron: "0 9 * * *",
            timezone: "UTC",
            excludedDates: ["2026-09-26"],
            nextRunOverrideMs: Date.UTC(2026, 8, 25, 14, 0),
            replacesSlotMs: Date.UTC(2026, 8, 25, 9, 0),
          },
        }),
      ],
      { from: new Date("2026-09-25T00:00:00Z"), days: 4 }
    )
    expect(occ.map((o) => o.date.toISOString())).toEqual([
      "2026-09-25T14:00:00.000Z",
      "2026-09-27T09:00:00.000Z",
      "2026-09-28T09:00:00.000Z",
    ])
  })
})

describe("projectTriggerFireTimes", () => {
  const from = new Date("2026-09-25T00:00:00Z")

  it.each([
    { type: "cron", cronExpression: "* * * * *" } as const,
    { type: "interval", intervalMs: 60_000 } as const,
  ])("reaches past a long excluded stretch of a minute schedule ($type)", (trigger) => {
    const dates = projectTriggerFireTimes(
      {
        ...trigger,
        timezone: "UTC",
        excludedDates: ["2026-09-25", "2026-09-26", "2026-09-27", "2026-09-28"],
      },
      1,
      { from }
    )
    expect(dates.map((date) => date.toISOString())).toEqual(["2026-09-29T00:00:00.000Z"])
  })

  it("uses the engine interval anchor until a next cursor is known", () => {
    const trigger = { type: "interval" as const, intervalMs: 60000 }
    const intervalAnchorMs = from.getTime() - 85000
    const times = projectTriggerFireTimes(trigger, 2, { from, intervalAnchorMs })
    expect(times.map((time) => time.getTime() - from.getTime())).toEqual([35000, 95000])
    expect(
      projectTriggerFireTimes(trigger, 1, { from, intervalAnchorMs: from.getTime() + 17000 })
    ).toEqual([new Date(from.getTime() + 77000)])
  })
  it("lists the next cron fires in the trigger's own zone", () => {
    const dates = projectTriggerFireTimes(
      { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" },
      3,
      { from }
    )
    expect(dates.map((date) => date.toISOString())).toEqual([
      "2026-09-25T09:00:00.000Z",
      "2026-09-26T09:00:00.000Z",
      "2026-09-27T09:00:00.000Z",
    ])
  })

  it("steps an interval from the task's known next run", () => {
    const nextRunAt = new Date("2026-09-25T00:30:00Z")
    const dates = projectTriggerFireTimes({ type: "interval", intervalMs: 3_600_000 }, 2, {
      from,
      nextRunAt,
    })
    expect(dates.map((date) => date.toISOString())).toEqual([
      "2026-09-25T00:30:00.000Z",
      "2026-09-25T01:30:00.000Z",
    ])
  })

  it("T066 previews distant one-offs, intervals and overrides", () => {
    const runAt = new Date("2030-09-26T08:00:00Z")
    const once = { type: "once" as const, runAt }
    expect(projectTriggerFireTimes(once, 3, { from })).toEqual([runAt])
    expect(projectTriggerFireTimes(once, 3, { from, nextRunAt: runAt })).toEqual([runAt])
    expect(projectTriggerFireTimes(once, 3, { from, endAtMs: +runAt })).toEqual([])
    expect(projectTriggerFireTimes(once, 3, { from, remainingRuns: 0 })).toEqual([])
    const intervalMs = 700 * 86_400_000
    const interval = { type: "interval" as const, intervalMs }
    expect(projectTriggerFireTimes(interval, 2, { from })).toEqual([
      new Date(+from + intervalMs),
      new Date(+from + 2 * intervalMs),
    ])
    expect(
      projectTriggerFireTimes({ ...interval, nextRunOverride: { runAt } }, 1, { from })
    ).toEqual([runAt])
  })

  it("T066 stops at the last representable interval without losing the final valid instant", () => {
    const intervalMs = 4_000_000_000_000_000
    const dates = projectTriggerFireTimes({ type: "interval", intervalMs }, 3, { from })
    expect(dates).toEqual([new Date(+from + intervalMs), new Date(+from + 2 * intervalMs)])
    const last = new Date(8_640_000_000_000_000)
    expect(
      projectTriggerFireTimes({ type: "interval", intervalMs: 60_000 }, 2, {
        from: new Date(+last - 60_000),
      })
    ).toEqual([last])
  })

  it("T066 stops an interval with exclusions at the last representable local date", () => {
    const last = new Date(8_640_000_000_000_000)
    const intervalMs = 60_000
    const trigger = {
      type: "interval" as const,
      timezone: "America/New_York",
      excludedDates: ["2030-04-20"],
      intervalMs,
    }
    expect(projectTriggerFireTimes(trigger, 3, { from: new Date(+last - 2 * intervalMs) })).toEqual(
      [new Date(+last - intervalMs), last]
    )
  })

  it.each([0, -1, 0.5, NaN, Infinity])("T066 rejects invalid preview count %s", (count) => {
    expect(
      projectTriggerFireTimes({ type: "interval", intervalMs: 60_000 }, count, { from })
    ).toEqual([])
  })

  it("T066 finds sparse valid dates after a timezone exclusion and stops on impossible dates", () => {
    const leap = {
      type: "cron" as const,
      cronExpression: "0 23 29 2 *",
      timezone: "America/New_York",
      excludedDates: ["2028-02-29"],
    }
    expect(projectTriggerFireTimes(leap, 1, { from })).toEqual([new Date("2032-03-01T04:00:00Z")])
    expect(projectTriggerFireTimes({ ...leap, cronExpression: "0 9 31 2 *" }, 3, { from })).toEqual(
      []
    )
    expect(
      projectTriggerFireTimes(leap, 1, { from, endAtMs: Date.parse("2030-01-01T00:00:00Z") })
    ).toEqual([])
  })

  it("returns a one-off only while it is still ahead", () => {
    const runAt = new Date("2026-09-26T08:00:00Z")
    expect(projectTriggerFireTimes({ type: "once", runAt }, 3, { from })).toEqual([runAt])
    expect(
      projectTriggerFireTimes({ type: "once", runAt: new Date("2026-09-24T00:00:00Z") }, 3, {
        from,
      })
    ).toEqual([])
  })

  it("has nothing for an event trigger, an invalid cron, or a zero count", () => {
    expect(
      projectTriggerFireTimes({ type: "event", eventType: "chat:completed" }, 3, { from })
    ).toEqual([])
    expect(projectTriggerFireTimes({ type: "cron", cronExpression: "nope" }, 3, { from })).toEqual(
      []
    )
    expect(projectTriggerFireTimes({ type: "interval", intervalMs: 1000 }, 0, { from })).toEqual([])
  })
})

it("T066 resumes a displaced interval on its existing phase after an unpaired override", () => {
  const createdAt = new Date("2030-04-20T10:00:00Z")
  const runAt = new Date("2030-04-20T11:30:00Z")
  const trigger = { type: "interval" as const, intervalMs: 3_600_000, nextRunOverride: { runAt } }
  expect(projectTaskFireTimes({ trigger, createdAt, nextRunAt: runAt }, 2, createdAt)).toEqual([
    runAt,
    new Date("2030-04-20T12:00:00Z"),
  ])
})
