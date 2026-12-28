import {
  DEFAULT_OUTBOUND_TUNING,
  outboundTuningSchema,
  sanitizeOutboundTuning,
} from "./outbound-tuning"

describe("outboundTuningSchema", () => {
  it.each([
    ["room for less than one message", { rateCapacity: 0.5 }],
    ["part of a message", { rateCapacity: 2.7 }],
    ["a bucket that never fills again", { rateRefillPerSec: 0 }],
    ["a share above all of them", { breakerFailureThresholdPct: 250 }],
    ["something that is no number", { breakerWindowMs: Number.NaN }],
    ["a setting nobody knows", { burst: 3 }],
  ])("refuses %s", (_name, tuning) => {
    expect(outboundTuningSchema.safeParse(tuning).success).toBe(false)
  })

  it("takes a slow pace, stated as how fast the bucket fills", () => {
    const slow = { rateCapacity: 1, rateRefillPerSec: 0.01 }
    expect(outboundTuningSchema.parse(slow)).toEqual(slow)
  })
})

describe("sanitizeOutboundTuning", () => {
  it("runs on the defaults when nothing is set", () => {
    expect(sanitizeOutboundTuning(undefined)).toEqual(DEFAULT_OUTBOUND_TUNING)
    expect(sanitizeOutboundTuning({})).toEqual(DEFAULT_OUTBOUND_TUNING)
  })

  it("keeps the good values of a block that also has bad ones", () => {
    expect(
      sanitizeOutboundTuning({
        rateCapacity: 0.5,
        rateRefillPerSec: -1,
        breakerWindowMs: Number.NaN,
        breakerFailureThresholdPct: 250,
        breakerMinEvents: 2,
        breakerCooldownMs: 5_000,
      })
    ).toEqual({ ...DEFAULT_OUTBOUND_TUNING, breakerMinEvents: 2, breakerCooldownMs: 5_000 })
  })
})
