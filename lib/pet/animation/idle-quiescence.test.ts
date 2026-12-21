import {
  ATTENTION_QUIESCE_MS,
  ATTENTION_QUIESCE_MS_LOW_POWER,
  QUIESCE_MS,
  QUIESCE_MS_LOW_POWER,
  quiescenceDelay,
  quiescenceDelayFor,
  shouldQuiesce,
} from "./idle-quiescence"

describe("quiescenceDelay", () => {
  it("is shorter under low power", () => {
    expect(quiescenceDelay(false)).toBe(QUIESCE_MS)
    expect(quiescenceDelay(true)).toBe(QUIESCE_MS_LOW_POWER)
    expect(QUIESCE_MS_LOW_POWER).toBeLessThan(QUIESCE_MS)
  })
})

describe("shouldQuiesce", () => {
  it("quiesces a long-idle pet with no one-shot", () => {
    expect(shouldQuiesce("idle", null, QUIESCE_MS + 1, { lowPower: false })).toBe(true)
  })

  it("does not quiesce before the delay", () => {
    expect(shouldQuiesce("idle", null, QUIESCE_MS - 1, { lowPower: false })).toBe(false)
  })

  it("never quiesces a state that ends on its own", () => {
    for (const state of ["thinking", "sleeping", "happy", "greeting", "interacting"] as const) {
      expect(shouldQuiesce(state, null, 999_999, { lowPower: false })).toBe(false)
    }
  })

  it("holds a state that waits on the person still after the longer dwell", () => {
    for (const state of ["waiting", "review", "error"] as const) {
      expect(shouldQuiesce(state, null, QUIESCE_MS + 1, { lowPower: false })).toBe(false)
      expect(shouldQuiesce(state, null, ATTENTION_QUIESCE_MS + 1, { lowPower: false })).toBe(true)
      expect(
        shouldQuiesce(state, null, ATTENTION_QUIESCE_MS_LOW_POWER + 1, { lowPower: true })
      ).toBe(true)
      expect(shouldQuiesce(state, "wave", ATTENTION_QUIESCE_MS + 1, { lowPower: false })).toBe(
        false
      )
    }
  })

  it("never quiesces while a one-shot is playing", () => {
    expect(shouldQuiesce("idle", "wave", 999_999, { lowPower: false })).toBe(false)
  })

  it("respects the low-power delay", () => {
    expect(shouldQuiesce("idle", null, QUIESCE_MS_LOW_POWER + 1, { lowPower: true })).toBe(true)
    expect(shouldQuiesce("idle", null, QUIESCE_MS_LOW_POWER + 1, { lowPower: false })).toBe(false)
  })
})

describe("quiescenceDelayFor", () => {
  it("gives idle the short delay, waiting states the longer one, the rest none", () => {
    expect(quiescenceDelayFor("idle", false)).toBe(QUIESCE_MS)
    expect(quiescenceDelayFor("idle", true)).toBe(QUIESCE_MS_LOW_POWER)
    expect(quiescenceDelayFor("waiting", false)).toBe(ATTENTION_QUIESCE_MS)
    expect(quiescenceDelayFor("error", true)).toBe(ATTENTION_QUIESCE_MS_LOW_POWER)
    expect(ATTENTION_QUIESCE_MS).toBeGreaterThan(QUIESCE_MS)
    expect(ATTENTION_QUIESCE_MS_LOW_POWER).toBeLessThan(ATTENTION_QUIESCE_MS)
    expect(quiescenceDelayFor("thinking", false)).toBeNull()
  })
})
