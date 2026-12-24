import { ledgerAfterAttempt, ledgerAfterPush, ledgerToday, localDayKey } from "./ledger"

const EMPTY = { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null }
const monday = new Date(2026, 11, 21, 9).getTime()
const tuesday = new Date(2026, 11, 22, 0, 1).getTime()

describe("the push ledger", () => {
  it("names the person's own calendar day", () => {
    expect(localDayKey(monday)).toBe("2026-12-21")
    expect(localDayKey(tuesday)).toBe("2026-12-22")
  })

  it("counts within a day, and starts over with the next", () => {
    let ledger = ledgerAfterPush(EMPTY, { kind: "greeting", slot: "morning" }, monday)
    ledger = ledgerAfterPush(ledger, { kind: "greeting", slot: "morning" }, monday)
    ledger = ledgerAfterPush(ledger, { kind: "brief" }, monday + 1)
    ledger = ledgerAfterPush(ledger, { kind: "offer" }, monday + 2)
    expect(ledger).toEqual({
      day: "2026-12-21",
      briefs: 1,
      greeted: ["morning"],
      lastPushAt: monday + 2,
      lastOfferAt: monday + 2,
    })
    expect(ledgerToday(ledger, monday + 3)).toBe(ledger)
    expect(ledgerToday(ledger, tuesday)).toMatchObject({
      day: "2026-12-22",
      briefs: 0,
      greeted: [],
      lastOfferAt: monday + 2,
    })
  })

  it("spends nothing on an attempt, and leaves today alone for an answer to yesterday", () => {
    expect(ledgerAfterAttempt(EMPTY, monday)).toEqual({
      ...EMPTY,
      day: "2026-12-21",
      lastPushAt: monday,
    })
    const today = ledgerAfterPush(EMPTY, { kind: "brief" }, tuesday)
    expect(ledgerAfterPush(today, { kind: "brief" }, monday)).toBe(today)
  })
})
