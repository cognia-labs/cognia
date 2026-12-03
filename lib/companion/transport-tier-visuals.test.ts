import type { TransportTier } from "@/lib/tauri/transport-companion"

import en from "@/i18n/messages/en.json"
import zhCN from "@/i18n/messages/zh-CN.json"

import {
  TRANSPORT_TIER_LABEL_KEYS,
  TRANSPORT_TIER_ORDER,
  TRANSPORT_TIER_TONES,
  transportTierLabelKey,
  transportTierTone,
} from "./transport-tier-visuals"

const TIERS: TransportTier[] = [
  "rtc-direct",
  "rtc-relay",
  "ws-lan",
  "ws-tunnel",
  "relay",
  "offline",
]

describe("transport tier visuals", () => {
  it("covers every tier with all three shapes", () => {
    for (const tier of TIERS) {
      const tone = TRANSPORT_TIER_TONES[tier]
      expect(tone.text).toMatch(/^text-/)
      expect(tone.dot).toMatch(/^fill-/)
      expect(tone.chip).toMatch(/^border-/)
    }
    expect(TRANSPORT_TIER_ORDER).toHaveLength(TIERS.length)
    expect([...TRANSPORT_TIER_ORDER].sort()).toEqual([...TIERS].sort())
  })

  /**
   * The drift this module ends: the `/me` row painted a TURN relay emerald
   * while the pill and the diagnostics sheet painted it amber. A relay is a
   * working-but-degraded path and must read as one everywhere.
   */
  it("reads a relay as degraded, not as the best case", () => {
    expect(TRANSPORT_TIER_TONES["rtc-relay"].dot).not.toBe(TRANSPORT_TIER_TONES["rtc-direct"].dot)
    expect(TRANSPORT_TIER_TONES["rtc-relay"].text).toContain("amber")
  })

  it("falls back to the offline tone for an unknown tier", () => {
    expect(transportTierTone("nonsense" as TransportTier)).toBe(TRANSPORT_TIER_TONES.offline)
  })

  it("names every tier with a label and a description in both locales", () => {
    for (const bundle of [en, zhCN]) {
      const labels = bundle.mobile.transportTier as Record<string, string>
      for (const tier of TIERS) {
        const key = TRANSPORT_TIER_LABEL_KEYS[tier]
        expect(labels[key]).toEqual(expect.any(String))
        expect(labels[`${key}Description`]).toEqual(expect.any(String))
      }
    }
    expect(transportTierLabelKey("nonsense" as TransportTier)).toBe("offline")
  })
})
