import {
  calendarDateFromInput,
  calendarDateOf,
  calendarDateToInput,
  calendarDateToLocal,
  formatCalendarDate,
} from "./calendar-date"

const SEP_1 = Date.UTC(2026, 8, 1)

describe("calendar dates", () => {
  it("shows the stored day whatever zone the viewer is in", () => {
    expect(formatCalendarDate(SEP_1, undefined, "en-US")).toBe("Sep 1, 2026")
    // The far end of the same UTC day reads as another day in any other zone.
    const end = SEP_1 + 24 * 60 * 60 * 1000 - 1
    expect(formatCalendarDate(end, undefined, "en-US")).toBe("Sep 1, 2026")
    const format = jest.spyOn(Intl, "DateTimeFormat")
    formatCalendarDate(SEP_1, { month: "short", day: "numeric" })
    expect(format).toHaveBeenCalledWith(undefined, expect.objectContaining({ timeZone: "UTC" }))
    format.mockRestore()
  })

  it("keeps the picked day through a calendar control, either way", () => {
    const picked = new Date(2026, 8, 1, 23, 30)
    expect(calendarDateOf(picked)).toBe(SEP_1)
    const shown = calendarDateToLocal(SEP_1)
    expect([shown.getFullYear(), shown.getMonth(), shown.getDate()]).toEqual([2026, 8, 1])
  })

  it("reads and writes a date input, the epoch day included", () => {
    expect(calendarDateToInput(SEP_1)).toBe("2026-09-01")
    expect(calendarDateToInput(0)).toBe("1970-01-01")
    expect(calendarDateToInput(undefined)).toBe("")
    expect(calendarDateFromInput("2026-09-01")).toBe(SEP_1)
    expect(calendarDateFromInput("")).toBeNull()
  })
})
