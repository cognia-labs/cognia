// Coverage for the in-memory daily-spend mirror: hydration, following the
// ledger's commits, day rollover and the synchronous read.

import { useProviderCostMirrorStore } from "./provider-cost-mirror-store"
import { localDayString } from "@/lib/db/provider-cost-daily"

const NOON = new Date(2026, 5, 5, 12, 0, 0).getTime()
const TOMORROW_NOON = NOON + 86_400_000
const TODAY = localDayString(NOON)
const TOMORROW = localDayString(TOMORROW_NOON)

const mirror = () => useProviderCostMirrorStore.getState()

beforeEach(() => {
  mirror().reset()
})

describe("hydrate", () => {
  it("replaces totals and day wholesale", () => {
    mirror().hydrate({ openai: 1.5, anthropic: 2 }, TODAY)
    expect(mirror().day).toBe(TODAY)
    expect(mirror().getTodaySpend("openai", NOON)).toBe(1.5)
    expect(mirror().getTodaySpend("anthropic", NOON)).toBe(2)
  })
})

describe("getTodaySpend", () => {
  it("returns 0 for unknown providers", () => {
    mirror().hydrate({ openai: 1 }, TODAY)
    expect(mirror().getTodaySpend("nope", NOON)).toBe(0)
  })

  it("starts at zero after local midnight without waiting for a new commit", () => {
    mirror().hydrate({ openai: 5 }, TODAY)
    expect(mirror().getTodaySpend("openai", TOMORROW_NOON)).toBe(0)
  })

  it("reads the real clock by default", () => {
    mirror().hydrate({ openai: 5 }, localDayString())
    expect(mirror().getTodaySpend("openai")).toBe(5)
  })
})

describe("reset", () => {
  it("clears day and totals", () => {
    mirror().hydrate({ openai: 3 }, TODAY)
    mirror().reset()
    expect(mirror().day).toBe("")
    expect(mirror().getTodaySpend("openai", NOON)).toBe(0)
  })
})

describe("reconcileProvider", () => {
  it("snaps a provider to the committed total and leaves the others", () => {
    mirror().hydrate({ openai: 0.5, anthropic: 2 }, TODAY)
    mirror().reconcileProvider("openai", TODAY, 1.75)
    expect(mirror().getTodaySpend("openai", NOON)).toBe(1.75)
    expect(mirror().getTodaySpend("anthropic", NOON)).toBe(2)
  })

  it("adopts the committed day when the mirror has not hydrated yet", () => {
    mirror().reconcileProvider("openai", TODAY, 2)
    expect(mirror().day).toBe(TODAY)
    expect(mirror().getTodaySpend("openai", NOON)).toBe(2)
  })

  it("the first commit of a newer day starts that day's totals", () => {
    mirror().hydrate({ openai: 5, anthropic: 3 }, TODAY)
    mirror().reconcileProvider("openai", TOMORROW, 0.02)
    expect(mirror().day).toBe(TOMORROW)
    expect(mirror().getTodaySpend("openai", TOMORROW_NOON)).toBe(0.02)
    expect(mirror().getTodaySpend("anthropic", TOMORROW_NOON)).toBe(0)
  })

  it("ignores a commit for an older day", () => {
    mirror().hydrate({ openai: 0.02 }, TOMORROW)
    mirror().reconcileProvider("openai", TODAY, 99)
    expect(mirror().day).toBe(TOMORROW)
    expect(mirror().getTodaySpend("openai", TOMORROW_NOON)).toBe(0.02)
  })

  it("ignores invalid input", () => {
    mirror().hydrate({ openai: 1 }, TODAY)
    mirror().reconcileProvider("", TODAY, 5)
    mirror().reconcileProvider("openai", "", 5)
    mirror().reconcileProvider("openai", TODAY, -1)
    mirror().reconcileProvider("openai", TODAY, Number.NaN)
    expect(mirror().getTodaySpend("openai", NOON)).toBe(1)
  })
})
