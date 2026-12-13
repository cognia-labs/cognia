import { hostStateActionHasPendingWork } from "./host-state-actions"

const settled = {
  dispatchState: "completed",
  broadcastState: "completed",
  summaryState: "completed",
} as const

describe("hostStateActionHasPendingWork", () => {
  it("treats a row with every obligation settled as done", () => {
    expect(hostStateActionHasPendingWork(settled)).toBe(false)
    expect(
      hostStateActionHasPendingWork({
        ...settled,
        dispatchState: "not-required",
        summaryState: "not-required",
      })
    ).toBe(false)
    // An abandoned dispatch will never be attempted again.
    expect(hostStateActionHasPendingWork({ ...settled, dispatchState: "abandoned" })).toBe(false)
    expect(
      hostStateActionHasPendingWork({
        ...settled,
        asideContextRetirement: { clearedAt: 1, asideIds: [] },
      })
    ).toBe(false)
  })

  it("keeps a row whose dispatch is pending or due for a retry", () => {
    expect(hostStateActionHasPendingWork({ ...settled, dispatchState: "pending" })).toBe(true)
    expect(hostStateActionHasPendingWork({ ...settled, dispatchState: "failed" })).toBe(true)
  })

  it("keeps a row whose broadcast or session summary is still owed", () => {
    expect(hostStateActionHasPendingWork({ ...settled, broadcastState: "pending" })).toBe(true)
    expect(hostStateActionHasPendingWork({ ...settled, summaryState: "pending" })).toBe(true)
  })

  it("keeps a row with asides still to retire", () => {
    expect(
      hostStateActionHasPendingWork({
        ...settled,
        asideContextRetirement: { clearedAt: 1, asideIds: ["aside-1"] },
      })
    ).toBe(true)
  })
})
