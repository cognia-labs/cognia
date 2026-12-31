import { overdueFrom, parseCalendarEvents, parseMoment, planAgenda } from "./calendar"

const NOW = Date.parse("2026-11-28T08:00:00Z")
const google = (id: string, from: string, to: string, extra: Record<string, unknown> = {}) => ({
  id,
  summary: id,
  start: { dateTime: from },
  end: { dateTime: to },
  ...extra,
})

describe("parseMoment", () => {
  it("reads a wall time in the zone named beside it, not the device's", () => {
    expect(parseMoment({ dateTime: "2026-11-28T09:00:00.0000000", timeZone: "UTC" })?.at).toBe(
      Date.parse("2026-11-28T09:00:00Z")
    )
    expect(parseMoment({ dateTime: "2026-11-28T09:00:00", timeZone: "Asia/Shanghai" })?.at).toBe(
      Date.parse("2026-11-28T01:00:00Z")
    )
  })

  it("holds across a daylight-saving switch", () => {
    const zone = "America/New_York"
    expect(parseMoment({ dateTime: "2026-03-08T01:30:00", timeZone: zone })?.at).toBe(
      Date.parse("2026-03-08T06:30:00Z")
    )
    expect(parseMoment({ dateTime: "2026-03-08T03:30:00", timeZone: zone })?.at).toBe(
      Date.parse("2026-03-08T07:30:00Z")
    )
  })

  it("trusts an offset over the zone, and lark-cli's own field name", () => {
    expect(
      parseMoment({ dateTime: "2026-11-28T09:00:00+08:00", timeZone: "America/New_York" })?.at
    ).toBe(Date.parse("2026-11-28T01:00:00Z"))
    expect(parseMoment({ datetime: "2026-11-28T09:00:00+08:00" })?.at).toBe(
      Date.parse("2026-11-28T01:00:00Z")
    )
    expect(parseMoment({ timestamp: "1795831200" })?.at).toBe(1_795_831_200_000)
  })

  it("names no instant for a zone the runtime does not know", () => {
    const moment = parseMoment({
      dateTime: "2026-11-28T09:00:00",
      timeZone: "Pacific Standard Time",
    })
    expect(moment?.at).toBeUndefined()
    expect(moment?.raw).toContain("Pacific Standard Time")
  })
})

describe("planAgenda", () => {
  it("finds an overlap between two calendars, wherever in the list it is", () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      google(`g${i}`, `2026-11-29T0${i % 8}:00:00Z`, `2026-11-29T0${i % 8}:10:00Z`, {
        transparency: "transparent",
      })
    )
    const agenda = planAgenda(
      [
        ...parseCalendarEvents("google-calendar", [
          ...rows,
          google("Planning", "2026-11-28T11:00:00Z", "2026-11-28T13:00:00Z"),
        ]),
        ...parseCalendarEvents("lark", [
          {
            event_id: "l1",
            summary: "Design review",
            start_time: { datetime: "2026-11-28T18:00:00+08:00" },
            end_time: { datetime: "2026-11-28T20:00:00+08:00" },
          },
        ]),
      ],
      NOW,
      "UTC"
    )
    expect(agenda.slice(0, 2)).toEqual([
      expect.objectContaining({
        title: "Design review",
        when: "2026-11-28 10:00-12:00",
        overlaps: ["Planning (2026-11-28 11:00-13:00)"],
      }),
      expect.objectContaining({
        title: "Planning",
        overlaps: ["Design review (2026-11-28 10:00-12:00)"],
      }),
    ])
    expect(agenda.slice(2).every((event) => event.overlaps.length === 0)).toBe(true)
  })

  it("counts neither cancelled, declined, free nor whole-day entries as conflicts", () => {
    const slot = ["2026-11-28T10:00:00Z", "2026-11-28T11:00:00Z"] as const
    const agenda = planAgenda(
      [
        ...parseCalendarEvents("google-calendar", [
          google("Real", ...slot),
          google("Cancelled", ...slot, { status: "cancelled" }),
          google("Declined", ...slot, { attendees: [{ self: true, responseStatus: "declined" }] }),
          google("Optional", ...slot, { transparency: "transparent" }),
          {
            id: "day",
            summary: "Holiday",
            start: { date: "2026-11-28" },
            end: { date: "2026-11-29" },
          },
        ]),
        ...parseCalendarEvents("outlook", [
          { ...google("Gone", ...slot), isCancelled: true },
          { ...google("Tentative room", ...slot), showAs: "free" },
        ]),
      ],
      NOW,
      "UTC"
    )
    expect(agenda.map((event) => event.title).sort()).toEqual([
      "Holiday",
      "Optional",
      "Real",
      "Tentative room",
    ])
    expect(agenda.every((event) => event.overlaps.length === 0)).toBe(true)
  })

  it("is one meeting when two calendars hold the same invitation", () => {
    const slot = ["2026-11-28T10:00:00Z", "2026-11-28T11:00:00Z"] as const
    const agenda = planAgenda(
      [
        ...parseCalendarEvents("google-calendar", [
          google("Sync", ...slot, { iCalUID: "u1" }),
          google("Standup", "2026-11-28T14:00:00Z", "2026-11-28T14:15:00Z"),
        ]),
        ...parseCalendarEvents("outlook", [
          { ...google("Sync (updated)", ...slot), iCalUId: "u1" },
          google("standup", "2026-11-28T14:00:00Z", "2026-11-28T14:15:00Z"),
        ]),
      ],
      NOW,
      "UTC"
    )
    expect(agenda).toHaveLength(2)
    expect(agenda[0]).toMatchObject({ sources: ["google-calendar", "outlook"], overlaps: [] })
  })

  // B07: title and time used to be enough, and the conflict was gone.
  it("keeps two meetings apart that only look alike, and each occurrence of one", () => {
    const slot = ["2026-11-28T10:00:00Z", "2026-11-28T11:00:00Z"] as const
    const plan = (...sources: [Parameters<typeof parseCalendarEvents>[0], object[]][]) =>
      planAgenda(
        sources.flatMap(([id, rows]) => parseCalendarEvents(id, rows as never)),
        NOW,
        "UTC"
      )
    const twins = plan(
      ["google-calendar", [google("1:1", ...slot, { iCalUID: "a" })]],
      ["outlook", [google("1:1", ...slot, { iCalUId: "b" })]]
    )
    expect(twins.map((event) => event.overlaps.length)).toEqual([1, 1])
    // One calendar without UIDs has two of them as well.
    const lark = [
      { ...google("1:1", ...slot), id: "l1" },
      { ...google("1:1", ...slot), id: "l2" },
    ]
    expect(plan(["lark", lark])).toHaveLength(2)
    const series = { iCalUID: "daily" }
    expect(
      plan([
        "google-calendar",
        [
          google("Daily", ...slot, series),
          google("Daily", "2026-11-29T10:00:00Z", "2026-11-29T11:00:00Z", series),
        ],
      ])
    ).toHaveLength(2)
  })

  it("knows an invitation again under the id Exchange gives it", () => {
    const slot = ["2026-11-28T10:00:00Z", "2026-11-28T11:00:00Z"] as const
    const uid = "7kukuqrfedlm2f9t0vr42q8b9c@google.com"
    const hex = Buffer.from(uid).toString("hex").toUpperCase()
    const wrapped =
      "040000008200E00074C5B7101A82E008" + "0".repeat(40) + `7643616C2D55696401000000${hex}00`
    const own = (date: string) => `040000008200E00074C5B7101A82E008${date}B0C1D2E3F4A5B6C7`
    const merged = (google_: string, outlook: string) =>
      planAgenda(
        [
          ...parseCalendarEvents("google-calendar", [google("A", ...slot, { iCalUID: google_ })]),
          ...parseCalendarEvents("outlook", [google("B", ...slot, { iCalUId: outlook })]),
        ],
        NOW,
        "UTC"
      ).length
    expect(merged(uid, wrapped)).toBe(1)
    expect(merged(own("00000000"), own("07EA0B1C"))).toBe(1)
    expect(merged("other@google.com", wrapped)).toBe(2)
  })

  it("leaves out what is already over", () => {
    const over = google("Breakfast", "2026-11-28T06:00:00Z", "2026-11-28T07:00:00Z")
    expect(planAgenda(parseCalendarEvents("lark", [over]), NOW, "UTC")).toEqual([])
  })
})

describe("overdueFrom", () => {
  it("lets a task due on a day have the whole day", () => {
    const endOfDay = Date.parse("2026-11-28T16:00:00Z")
    const zone = "Asia/Shanghai"
    expect(overdueFrom(parseMoment("2026-11-28"), zone)).toBe(endOfDay)
    expect(
      overdueFrom(parseMoment({ dateTime: "2026-11-28T00:00:00.0000000", timeZone: "UTC" }), zone)
    ).toBe(endOfDay)
    expect(overdueFrom(parseMoment("2026-11-28T09:30:00Z"), zone)).toBe(
      Date.parse("2026-11-28T09:30:00Z")
    )
  })

  // B11: a day was always 24 hours, on the device's clock.
  it("ends the day at the next midnight there, on a day that is an hour shorter or longer", () => {
    const end = (day: string) => overdueFrom(parseMoment(day), "America/New_York")
    expect(end("2026-03-08")).toBe(Date.parse("2026-03-09T04:00:00Z"))
    expect(end("2026-11-01")).toBe(Date.parse("2026-11-02T05:00:00Z"))
  })
})
