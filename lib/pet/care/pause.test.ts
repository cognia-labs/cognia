import {
  activeCarePause,
  carePauseEdges,
  carePausesOf,
  MAX_CARE_PAUSE_WINDOWS,
  pausedOverlapMs,
  pruneCarePauses,
  streakGapExcused,
} from "./pause"
import { createDefaultProfile } from "@/lib/pet/defaults"

const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()
const at = (local: string) => new Date(local).getTime()

describe("pausedOverlapMs", () => {
  const pauses = [{ from: iso(10 * HOUR), until: iso(20 * HOUR) }]

  it("counts only the part of a span a window covers", () => {
    expect(pausedOverlapMs(0, 5 * HOUR, pauses)).toBe(0)
    expect(pausedOverlapMs(0, 15 * HOUR, pauses)).toBe(5 * HOUR)
    expect(pausedOverlapMs(12 * HOUR, 30 * HOUR, pauses)).toBe(8 * HOUR)
    expect(pausedOverlapMs(0, 30 * HOUR, pauses)).toBe(10 * HOUR)
    expect(pausedOverlapMs(30 * HOUR, 10 * HOUR, pauses)).toBe(0)
    expect(pausedOverlapMs(0, 30 * HOUR, undefined)).toBe(0)
  })

  it("never subtracts a doubly-covered moment twice and ignores malformed windows", () => {
    const overlapping = [
      { from: iso(0), until: iso(10 * HOUR) },
      { from: iso(5 * HOUR), until: iso(15 * HOUR) },
      { from: "not a date", until: iso(20 * HOUR) },
      { from: iso(30 * HOUR), until: iso(25 * HOUR) },
    ]
    expect(pausedOverlapMs(0, 40 * HOUR, overlapping)).toBe(15 * HOUR)
  })
})

describe("activeCarePause", () => {
  it("finds the window covering now, with an exclusive end", () => {
    const pauses = [{ from: iso(10 * HOUR), until: iso(20 * HOUR) }]
    expect(activeCarePause(pauses, 9 * HOUR)).toBeNull()
    expect(activeCarePause(pauses, 10 * HOUR)).toEqual(pauses[0])
    expect(activeCarePause(pauses, 20 * HOUR)).toBeNull()
  })
})

describe("carePauseEdges", () => {
  it("lists where paused-ness can change, merged and in order", () => {
    expect(
      carePauseEdges([
        { from: iso(5 * HOUR), until: iso(8 * HOUR) },
        { from: iso(0), until: iso(6 * HOUR) },
      ])
    ).toEqual([0, 8 * HOUR])
    expect(carePauseEdges(undefined)).toEqual([])
  })
})

describe("carePausesOf", () => {
  it("reads the host-side field and defaults to none", () => {
    const profile = createDefaultProfile("acct", 0)
    expect(carePausesOf(profile)).toEqual([])
    const pauses = [{ from: iso(0), until: iso(HOUR) }]
    expect(carePausesOf({ ...profile, carePauses: pauses } as never)).toEqual(pauses)
    expect(carePausesOf(undefined)).toEqual([])
  })
})

describe("streakGapExcused", () => {
  // Friday 6 pm to Monday 9 am, local time.
  const weekend = [{ from: iso(at("2026-12-04T18:00:00")), until: iso(at("2026-12-07T09:00:00")) }]

  it("excuses a gap whose every day a pause touches", () => {
    // Last counted Friday, back on Monday: Saturday and Sunday are covered.
    expect(streakGapExcused("2026-12-04", at("2026-12-07T10:00:00"), weekend)).toBe(true)
    // Back on Tuesday: Monday is touched by the pause's last hours too.
    expect(streakGapExcused("2026-12-04", at("2026-12-08T10:00:00"), weekend)).toBe(true)
    // Last counted Thursday: Friday is touched by the pause's first hours.
    expect(streakGapExcused("2026-12-03", at("2026-12-07T10:00:00"), weekend)).toBe(true)
  })

  it("breaks on a day no pause touches", () => {
    expect(streakGapExcused("2026-12-04", at("2026-12-09T10:00:00"), weekend)).toBe(false)
    expect(streakGapExcused("2026-12-01", at("2026-12-07T10:00:00"), weekend)).toBe(false)
    expect(streakGapExcused("2026-12-04", at("2026-12-07T10:00:00"), [])).toBe(false)
    expect(streakGapExcused("garbage", at("2026-12-07T10:00:00"), weekend)).toBe(false)
  })
})

describe("pruneCarePauses", () => {
  it("drops windows a reader can no longer need and keeps the newest few", () => {
    const pauses = [
      { from: iso(0), until: iso(HOUR) },
      { from: iso(2 * HOUR), until: iso(3 * HOUR) },
    ]
    expect(pruneCarePauses(pauses, 2 * HOUR)).toEqual([pauses[1]])
    expect(pruneCarePauses(pauses, 3 * HOUR)).toEqual([])

    const many = Array.from({ length: MAX_CARE_PAUSE_WINDOWS + 3 }, (_, i) => ({
      from: iso(i * 2 * HOUR),
      until: iso((i * 2 + 1) * HOUR),
    }))
    const kept = pruneCarePauses(many, 0)
    expect(kept).toHaveLength(MAX_CARE_PAUSE_WINDOWS)
    expect(kept.at(-1)).toEqual(many.at(-1))
  })
})
