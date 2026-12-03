import { resolveRunAt } from "./run-at"

const at = (iso: string) => ({ ok: true, runAt: new Date(iso) })

describe("resolveRunAt", () => {
  const hostZone = process.env.TZ
  afterEach(() => {
    if (hostZone === undefined) delete process.env.TZ
    else process.env.TZ = hostZone
  })

  it("takes a time with an offset as the instant it names", () => {
    expect(resolveRunAt("2026-12-03T09:00:00Z", undefined)).toEqual(at("2026-12-03T09:00:00Z"))
    expect(resolveRunAt("2026-12-03T09:00:00+08:00", "America/New_York")).toEqual(
      at("2026-12-03T01:00:00Z")
    )
    expect(resolveRunAt("2026-12-03 09:00-0530", undefined)).toEqual(at("2026-12-03T14:30:00Z"))
    expect(resolveRunAt("2026-12-03T09:00:00.250+08:00", undefined)).toEqual(
      at("2026-12-03T01:00:00.250Z")
    )
  })

  it.each(["UTC", "America/Los_Angeles", "Asia/Shanghai"])(
    "reads a time without an offset in the trigger's zone, whatever the Host's zone (%s)",
    (zone) => {
      process.env.TZ = zone
      expect(resolveRunAt("2026-12-03T09:00:00", "Asia/Shanghai")).toEqual(
        at("2026-12-03T01:00:00Z")
      )
      expect(resolveRunAt("2026-07-01T09:00", "America/New_York")).toEqual(
        at("2026-07-01T13:00:00Z")
      )
      expect(resolveRunAt("2026-12-03T09:00:00", "Asia/Kolkata")).toEqual(
        at("2026-12-03T03:30:00Z")
      )
    }
  )

  it("refuses a time without an offset when no zone says which one", () => {
    expect(resolveRunAt("2026-12-03T09:00:00", undefined)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/no UTC offset/),
    })
  })

  it("refuses a wall time the zone skips for daylight saving time", () => {
    expect(resolveRunAt("2026-03-08T02:30:00", "America/New_York")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/does not exist/),
    })
    expect(resolveRunAt("2026-03-29T01:30:00", "Europe/London")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/does not exist/),
    })
  })

  it("refuses a wall time the zone repeats when daylight saving time ends", () => {
    expect(resolveRunAt("2026-11-01T01:30:00", "America/New_York")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/happens twice/),
    })
    // Either side of the repeated hour is one instant.
    expect(resolveRunAt("2026-11-01T00:30:00", "America/New_York")).toEqual(
      at("2026-11-01T04:30:00Z")
    )
    expect(resolveRunAt("2026-11-01T02:30:00", "America/New_York")).toEqual(
      at("2026-11-01T07:30:00Z")
    )
  })

  it("refuses what is not an ISO date-time or not a real time", () => {
    for (const value of [
      "tomorrow at 9",
      "2026-12-03",
      "2026-02-30T09:00:00Z",
      "2026-12-03T25:00Z",
    ])
      expect(resolveRunAt(value, "Asia/Shanghai")).toMatchObject({ ok: false })
    expect(resolveRunAt("2026-12-03T09:00:00+24:00", undefined)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/offset/),
    })
  })
})
