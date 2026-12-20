import type { LimitsMeter } from "@cognia/plugin-contract/types/subscription/index"

import { LIMITS_READING_STALE_MS, limitsExhaustion } from "./exhaustion"

const NOW = 1_800_000_000_000
const HOUR = 60 * 60_000

function meter(
  status: LimitsMeter["status"],
  resetAt?: number | null,
  id: string = status
): LimitsMeter {
  return { id, kind: "window", usedPct: status === "exceeded" ? 101 : 40, status, resetAt }
}

function reading(meters: LimitsMeter[], extra: { fetchedAt?: number; error?: string } = {}) {
  return { meters, fetchedAt: extra.fetchedAt ?? NOW - 60_000, error: extra.error }
}

describe("limitsExhaustion", () => {
  it("is out of quota on a fresh reading with an exceeded window, until it resets", () => {
    expect(limitsExhaustion(reading([meter("ok"), meter("exceeded", NOW + HOUR)]), NOW)).toEqual({
      resetAt: NOW + HOUR,
    })
  })

  it("waits for every exceeded window to reopen", () => {
    const r = reading([
      meter("exceeded", NOW + HOUR, "5h"),
      meter("exceeded", NOW + 5 * HOUR, "7d"),
    ])
    expect(limitsExhaustion(r, NOW)).toEqual({ resetAt: NOW + 5 * HOUR })
  })

  it("has no reset time when an exceeded window does not say", () => {
    const r = reading([meter("exceeded", NOW + HOUR, "5h"), meter("exceeded", null, "balance")])
    expect(limitsExhaustion(r, NOW)).toEqual({ resetAt: null })
  })

  it("is not out of quota once the exceeded window's reset time has passed", () => {
    expect(limitsExhaustion(reading([meter("exceeded", NOW - 1)]), NOW)).toBeNull()
    expect(limitsExhaustion(reading([meter("exceeded", NOW)]), NOW)).toBeNull()
  })

  it("cannot say from a stale reading, an errored one, or none", () => {
    const exceeded = [meter("exceeded", NOW + HOUR)]
    expect(
      limitsExhaustion(reading(exceeded, { fetchedAt: NOW - LIMITS_READING_STALE_MS - 1 }), NOW)
    ).toBeNull()
    expect(
      limitsExhaustion(reading(exceeded, { fetchedAt: NOW - LIMITS_READING_STALE_MS }), NOW)
    ).toEqual({ resetAt: NOW + HOUR })
    expect(limitsExhaustion(reading(exceeded, { error: "401" }), NOW)).toBeNull()
    expect(limitsExhaustion(null, NOW)).toBeNull()
    expect(limitsExhaustion(undefined, NOW)).toBeNull()
  })

  it("is not out of quota at warn or crit", () => {
    expect(limitsExhaustion(reading([meter("warn"), meter("crit")]), NOW)).toBeNull()
  })

  it("keeps three automatic query intervals as the freshness window", () => {
    expect(LIMITS_READING_STALE_MS).toBe(15 * 60_000)
  })
})
