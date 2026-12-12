import {
  conversationSnoozeOptions,
  conversationSnoozeUntil,
  SNOOZE_EVENING_HOUR,
  SNOOZE_MORNING_HOUR,
} from "./conversation-snooze"

const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).getTime()

describe("conversationSnoozeOptions", () => {
  it("offers an hour, this evening and tomorrow morning during the day", () => {
    const now = at(13, 10, 30)
    expect(conversationSnoozeOptions(now)).toEqual([
      { preset: "hour", until: now + 60 * 60 * 1000 },
      { preset: "tonight", until: at(13, SNOOZE_EVENING_HOUR) },
      { preset: "tomorrow", until: at(14, SNOOZE_MORNING_HOUR) },
    ])
  })

  it("drops tonight once the evening is an hour away or closer", () => {
    const presets = (now: number) => conversationSnoozeOptions(now).map((o) => o.preset)
    expect(presets(at(13, SNOOZE_EVENING_HOUR - 1))).toEqual(["hour", "tomorrow"])
    expect(presets(at(13, 22))).toEqual(["hour", "tomorrow"])
    expect(presets(at(13, SNOOZE_EVENING_HOUR - 2))).toEqual(["hour", "tonight", "tomorrow"])
  })

  it("rolls tomorrow over the end of the month", () => {
    const now = at(31, 23, 50)
    const tomorrow = conversationSnoozeOptions(now).find((o) => o.preset === "tomorrow")
    expect(tomorrow?.until).toBe(new Date(2027, 0, 1, SNOOZE_MORNING_HOUR).getTime())
  })

  it("ends every snooze after now", () => {
    for (const hour of [0, 6, 9, 12, 18, 19, 20, 23]) {
      const now = at(13, hour, 15)
      for (const option of conversationSnoozeOptions(now)) expect(option.until).toBeGreaterThan(now)
    }
  })
})

describe("conversationSnoozeUntil", () => {
  it("measures each preset from the moment it is picked", () => {
    const picked = at(13, 19, 40)
    expect(conversationSnoozeUntil("hour", picked)).toBe(picked + 60 * 60 * 1000)
    expect(conversationSnoozeUntil("tonight", picked)).toBe(at(13, SNOOZE_EVENING_HOUR))
    expect(conversationSnoozeUntil("tomorrow", picked)).toBe(at(14, SNOOZE_MORNING_HOUR))
  })
})
