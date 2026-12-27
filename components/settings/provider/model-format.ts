/** Prices and selection keys shared by the model table, the comparison and the catalog. */

import type { ModelPricing } from "@cognia/provider-types/provider"

/** Every per-token rate, in display order. `label` is a `providers.comparison.*` key. */
export const MODEL_RATES = [
  { field: "promptPer1M", label: "inputPrice" },
  { field: "completionPer1M", label: "outputPrice" },
  { field: "cachedInputPer1M", label: "cacheReadPrice" },
  { field: "cacheCreationPer1M", label: "cacheWritePrice" },
  { field: "batchInputPer1M", label: "batchInputPrice" },
  { field: "batchOutputPer1M", label: "batchOutputPrice" },
  { field: "audioInputPer1M", label: "audioInputPrice" },
  { field: "audioOutputPer1M", label: "audioOutputPrice" },
] as const satisfies readonly { field: keyof ModelPricing; label: string }[]

/** A usable rate, or undefined. Catalogs mark a varying price with a negative one. */
export const knownRate = (rate: number | undefined): number | undefined =>
  rate !== undefined && Number.isFinite(rate) && rate >= 0 ? rate : undefined

const usdRate = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
  useGrouping: false,
})

/**
 * USD per million tokens: 3 → "$3.00", 0.075 → "$0.075", 0 → "$0". Rates below
 * a cent are real, so up to four decimals stay instead of rounding to "$0.00".
 */
export function formatUsdPerMillion(price: number): string {
  if (!Number.isFinite(price)) return "—"
  if (price === 0) return "$0"
  return `$${usdRate.format(price)}`
}

/** Stable comparison-selection key. Model ids collide across providers. */
export function comparisonModelKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`
}

/**
 * The pair behind a selection key. Both halves may hold a colon ("plugin:relay",
 * "llama3:8b"), so the longest provider id that exists wins. A key whose
 * provider is gone splits at the first colon.
 */
export function parseComparisonModelKey(
  key: string,
  isProvider: (id: string) => boolean
): { providerId: string; modelId: string } {
  let at = key.lastIndexOf(":")
  while (at > 0 && !isProvider(key.slice(0, at))) at = key.lastIndexOf(":", at - 1)
  if (at <= 0) at = key.indexOf(":")
  return { providerId: key.slice(0, Math.max(at, 0)), modelId: key.slice(at + 1) }
}

/** Upper bound on the comparison selection. Shared so every surface agrees. */
export const COMPARISON_MAX_MODELS = 4
