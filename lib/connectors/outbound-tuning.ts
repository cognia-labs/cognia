/**
 * A connection's delivery throttle and circuit breaker
 * (`AdapterInstanceRow.outboundTuning`): what applies when nothing is set, what a
 * setting may be, and what the runner makes of a stored one.
 */

import { z } from "zod"
import type { OutboundTuningConfig } from "@/lib/db/connector-types"

export const DEFAULT_OUTBOUND_TUNING: Required<OutboundTuningConfig> = {
  rateCapacity: 20,
  rateRefillPerSec: 5,
  breakerWindowMs: 30_000,
  breakerMinEvents: 5,
  breakerFailureThresholdPct: 50,
  breakerCooldownMs: 30_000,
}

const positive = z.number().finite().positive()
/** Whole messages. A slower pace than one at a time is what the refill rate is for. */
const count = z.number().int().min(1)

/** Every value that lets messages through; one that never could is refused, not stored. */
export const outboundTuningSchema: z.ZodType<OutboundTuningConfig> = z.strictObject({
  rateCapacity: count.optional(),
  rateRefillPerSec: positive.optional(),
  breakerWindowMs: positive.optional(),
  breakerMinEvents: count.optional(),
  breakerFailureThresholdPct: positive.max(100).optional(),
  breakerCooldownMs: positive.optional(),
})

/** The fields that only take whole numbers. */
export const WHOLE_TUNING_KEYS: ReadonlySet<keyof OutboundTuningConfig> = new Set([
  "rateCapacity",
  "breakerMinEvents",
])

/**
 * The values a connection runs on. A stored value that could never send is
 * replaced by its default on its own, so one bad field does not discard the rest.
 */
export function sanitizeOutboundTuning(
  tuning: OutboundTuningConfig | undefined
): Required<OutboundTuningConfig> {
  const effective = { ...DEFAULT_OUTBOUND_TUNING }
  for (const key of Object.keys(effective) as (keyof OutboundTuningConfig)[]) {
    const value = tuning?.[key]
    if (value !== undefined && outboundTuningSchema.safeParse({ [key]: value }).success)
      effective[key] = value
  }
  return effective
}
