import { greetingAgenda, greetingSlotAt } from "./greeting"

const at = (hour: number, day = 22) => new Date(2026, 11, day, hour).getTime()

describe("greetings", () => {
  it.each([
    [4, null],
    [5, "morning"],
    [10, "morning"],
    [11, null],
    [17, "evening"],
    [22, "evening"],
    [23, null],
  ])("at %i o'clock the slot is %s", (hour, slot) => expect(greetingSlotAt(at(hour))).toBe(slot))

  const tasks = [
    { name: "Backup", nextRunAt: at(20), lastRunAt: at(1, 21) },
    { name: "Digest", nextRunAt: at(9), lastRunAt: at(2) },
    { name: "Review", nextRunAt: at(10, 23), lastRunAt: null },
    { name: "Idle", nextRunAt: null, lastRunAt: null },
  ]

  it("mentions what is still to come in the morning, soonest first", () => {
    expect(greetingAgenda("morning", tasks, at(8))).toBe("Today 09:00 Digest\nToday 20:00 Backup")
  })

  it("mentions what ran and what tomorrow holds in the evening", () => {
    expect(greetingAgenda("evening", tasks, at(18))).toBe(
      "Ran today: Digest\nTomorrow 10:00 Review"
    )
  })

  it("is empty when nothing is planned, and never a long list", () => {
    expect(greetingAgenda("morning", [], at(8))).toBe("")
    const many = Array.from({ length: 30 }, (_, index) => ({
      name: `T${index}`,
      nextRunAt: at(9) + index,
      lastRunAt: null,
    }))
    expect(greetingAgenda("morning", many, at(8)).split("\n")).toHaveLength(8)
  })
})
