import { buildOutcomeCells, summarizeOutcomeCells, outcomeWindowStart } from "./outcome-strip"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

const DAY = 24 * 60 * 60 * 1000

function run(startedAt: number, status: UnifiedExecutionRun["status"]): UnifiedExecutionRun {
  return {
    unifiedId: `app:${startedAt}`,
    kind: "app",
    itemUnifiedId: "app:x",
    itemName: "x",
    status,
    startedAt,
    origin: { tableName: "t", nativeId: String(startedAt) },
  }
}

describe("buildOutcomeCells", () => {
  const now = new Date(2026, 8, 13, 15, 30).getTime()

  it("builds one cell per day ending today, oldest first", () => {
    const cells = buildOutcomeCells([], { now, days: 3 })
    expect(cells.map((c) => c.key)).toEqual(["2026-09-11", "2026-09-12", "2026-09-13"])
    expect(cells.every((c) => c.tone === "none")).toBe(true)
  })

  it("tones each day by its outcomes", () => {
    const cells = buildOutcomeCells(
      [
        run(now - 2 * DAY, "succeeded"),
        run(now - DAY, "succeeded"),
        run(now - DAY, "failed"),
        run(now - 3 * DAY, "failed"),
        run(now, "running"),
        run(now - 4 * DAY, "cancelled"),
        run(now - 40 * DAY, "failed"),
      ],
      { now, days: 5 }
    )
    expect(cells.map((c) => c.tone)).toEqual(["none", "failure", "success", "mixed", "running"])
    expect(cells[0].other).toBe(1)
  })

  it.each([
    [2, 12],
    [10, 5],
  ])("keeps calendar midnights through DST, month %i", (month, day) => {
    const end = new Date(2026, month, day, 12).getTime()
    const cells = buildOutcomeCells([], { now: end, days: 7 })
    expect(cells.map((c) => c.date)).toEqual(
      Array.from({ length: 7 }, (_, i) => new Date(2026, month, day - 6 + i))
    )
    expect(outcomeWindowStart(end, 7)).toBe(new Date(2026, month, day - 6).getTime())
  })

  it("defaults to fourteen days", () => {
    expect(buildOutcomeCells([], { now })).toHaveLength(14)
  })
})

describe("summarizeOutcomeCells", () => {
  it("withholds the success rate when a source failed", () => {
    const now = Date.now()
    const cells = buildOutcomeCells([run(now, "succeeded")], { now, incomplete: true })
    expect(summarizeOutcomeCells(cells)).toEqual({ succeeded: 1, failed: 0, successRate: null })
  })

  it("totals and rates, with null when nothing finished", () => {
    const now = Date.now()
    expect(summarizeOutcomeCells(buildOutcomeCells([], { now }))).toEqual({
      succeeded: 0,
      failed: 0,
      successRate: null,
    })
    const cells = buildOutcomeCells(
      [run(now, "succeeded"), run(now, "succeeded"), run(now, "failed"), run(now, "running")],
      { now }
    )
    expect(summarizeOutcomeCells(cells)).toEqual({ succeeded: 2, failed: 1, successRate: 66.7 })
  })
})

it("never reports a perfect window if any included run failed", () => {
  const now = Date.now()
  const cells = buildOutcomeCells(
    [...Array.from({ length: 200 }, () => run(now, "succeeded")), run(now, "failed")],
    { now, days: 1 }
  )
  expect(summarizeOutcomeCells(cells)).toEqual({ succeeded: 200, failed: 1, successRate: 99.5 })
  expect(summarizeOutcomeCells([{ ...cells[0], succeeded: 100000 }]).successRate).toBeLessThan(100)
})
