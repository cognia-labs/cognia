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

  const agenda = {
    planned: [
      { name: "Backup", at: at(20) },
      { name: "Digest", at: at(9) },
      { name: "Review", at: at(10, 23) },
    ],
    ran: [
      { name: "Yesterday", at: at(12, 21), ok: true },
      { name: "Digest", at: at(9), ok: true },
      { name: "Sync", at: at(10), ok: true },
      { name: "Sync", at: at(12), ok: false },
    ],
    waiting: ["Approve the release"],
  }
  const nothing = { planned: [], ran: [], waiting: [] }

  it("mentions in the morning what is still to come, soonest first, and what waits", () => {
    expect(greetingAgenda("morning", agenda, at(8))).toBe(
      "Today 09:00 Digest\nToday 20:00 Backup\nWaits on them: Approve the release"
    )
  })

  it("mentions in the evening how the day went, each task as it last went, and tomorrow", () => {
    expect(greetingAgenda("evening", agenda, at(18))).toBe(
      "Failed today: Sync\nDone today: Digest\nTomorrow 10:00 Review"
    )
  })

  it("is empty when there is nothing, and never a long list that hides the rest", () => {
    expect(greetingAgenda("morning", nothing, at(8))).toBe("")
    const many = Array.from({ length: 30 }, (_, index) => ({
      name: `T${index}`,
      at: at(9) + index,
    }))
    const morning = greetingAgenda(
      "morning",
      { ...nothing, planned: many, waiting: ["a", "b", "c", "d"] },
      at(8)
    ).split("\n")
    expect(morning).toHaveLength(8)
    expect(morning.slice(-3)).toEqual(["a", "b", "c"].map((name) => `Waits on them: ${name}`))
    const evening = greetingAgenda(
      "evening",
      {
        ...nothing,
        ran: many.map((run) => ({ ...run, ok: true })),
        planned: [{ name: "Review", at: at(10, 23) }],
      },
      at(18)
    ).split("\n")
    expect(evening).toHaveLength(8)
    expect(evening.at(-1)).toBe("Tomorrow 10:00 Review")
  })
})
