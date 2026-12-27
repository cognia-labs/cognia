/**
 * Cost computation, shared by the GUI usage analytics (`session-analytics.ts`),
 * the CLI footer and usage panel (`cli/src/tui/format/usage.ts`), the workflow
 * run aggregator and the budgets.
 *
 * What a model costs is decided in one place, the resolver of
 * `@cognia/provider-core/providers/model-pricing`. It is re-exported here so a
 * caller that prices tokens needs one import.
 */

import {
  resolveModelPricingUsd,
  type ResolvePricingOptions,
} from "@cognia/provider-core/providers/model-pricing"
import type { ModelPricing } from "@cognia/provider-types/provider"

export {
  mergePricingLayers,
  resolveModelPricingUsd,
  type CatalogPricingLookup,
  type PricingSettings,
  type ResolvePricingOptions,
} from "@cognia/provider-core/providers/model-pricing"

/**
 * Cache multipliers relative to the base input rate (Anthropic prompt-caching:
 * a read is billed at 0.1×, a 5-minute write at 1.25×, a 1-hour write at 2×).
 * Applied ONLY when no explicit cache rate is known for the model — when the
 * catalog carries real `cachedInputPer1M`/`cacheCreationPer1M` (OpenAI,
 * DeepSeek, Anthropic, …) those win, so non-Anthropic providers are priced by
 * their own cache economics.
 */
export const DEFAULT_CACHE_READ_MULT = 0.1
export const DEFAULT_CACHE_WRITE_5M_MULT = 1.25
export const DEFAULT_CACHE_WRITE_1H_MULT = 2

/**
 * Ratio between the 1-hour and 5-minute cache-write rates (2 / 1.25). Used to
 * derive a 1-hour rate when the catalog knows only a single explicit
 * cache-creation rate and no base input rate to scale from.
 */
const CACHE_WRITE_1H_OVER_5M = DEFAULT_CACHE_WRITE_1H_MULT / DEFAULT_CACHE_WRITE_5M_MULT

/**
 * Non-token billable quantities for one turn. Zero/absent means "none".
 *
 * These exist because real charges are not all per-token: Anthropic bills web
 * search per request and code execution per container-hour, OCR providers bill
 * per page and TTS per character. Counting them only in tokens structurally
 * cannot represent that spend.
 */
export interface CostUnitQuantities {
  /**
   * Server-tool invocation counts keyed by normalized tool name, exactly as
   * `usage.server_tool_use` reports them after normalization
   * (`{ web_search: 3 }`).
   */
  requests?: Record<string, number>
  pages?: number
  characters?: number
  containerHours?: number
}

/** Token breakdown for {@link costFromTokensUsd}. All fields optional / default 0. */
export interface CostTokens {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  /**
   * Cache-creation tokens with no known TTL. Priced at the 5-minute rate, which
   * is Anthropic's default TTL. Providers that report the TTL split should use
   * the two fields below instead — this one exists for legacy rows and for
   * providers with a single cache-write rate.
   */
  cacheCreationInputTokens?: number
  /** Cache-creation tokens written with a 5-minute TTL (`ephemeral_5m`). */
  cacheCreation5mInputTokens?: number
  /** Cache-creation tokens written with a 1-hour TTL (`ephemeral_1h`). */
  cacheCreation1hInputTokens?: number
}

/**
 * A turn's complete billable footprint: token counts plus the non-token units.
 * `costFromTokensUsd` accepts this, so a caller that has server-tool counts can
 * pass them without a second costing path.
 */
export interface CostUnits extends CostTokens, CostUnitQuantities {}

/**
 * Request-level modifiers a provider prices on top of the model's rate card.
 * Anthropic publishes all three (platform.claude.com/docs/en/about-claude/pricing,
 * checked 2026-11-20): every published fast-mode price is 2× the model's
 * standard price in every token category, US-only inference (`inference_geo:
 * "us"`) is 1.1× in every category, and the Batch API is 50% of standard in
 * every category. Fast mode and data residency stack; fast mode is not offered
 * on the Batch API.
 */
export interface PricingModifiers {
  speed?: "fast" | "normal"
  inferenceGeo?: "us" | "global"
  batch?: boolean
}

/** Fast-mode premium over the standard rate card (Anthropic, all fast-mode models). */
export const FAST_MODE_RATE_MULT = 2
/** US-only inference premium over global routing (Anthropic, Claude 4.6+). */
export const US_INFERENCE_RATE_MULT = 1.1
/** Batch API discount when the rate card carries no explicit batch rate. */
export const BATCH_RATE_MULT = 0.5

/**
 * The multiplier the request-level modifiers put on every token category
 * except the batch discount, which {@link costFromTokensUsd} takes from the
 * rate card's explicit batch rates when it has them. 1 when none apply.
 */
export function pricingModifierMultiplier(modifiers: PricingModifiers | undefined): number {
  let multiplier = 1
  if (modifiers?.speed === "fast" && modifiers.batch !== true) multiplier *= FAST_MODE_RATE_MULT
  if (modifiers?.inferenceGeo === "us") multiplier *= US_INFERENCE_RATE_MULT
  return multiplier
}

/** Costing knobs that depend on state the pricing module deliberately lacks. */
export interface CostOptions {
  /**
   * Container-hours still inside this month's included allowance. Only hours
   * beyond it are charged. Omitted ⇒ the model's full
   * `freeContainerHoursPerMonth` is assumed unused, which under-charges rather
   * than over-charges a user whose consumption is not being tracked yet.
   */
  freeContainerHoursRemaining?: number
  /** Fast mode, data residency and batch pricing for this request. */
  modifiers?: PricingModifiers
}

/**
 * The billed non-token units of a turn that `pricing` has no rate for, by
 * unit name (`web_search`, `pages`, …). A turn with any of these has a cost
 * that is only a lower bound: the units were charged, at a price nobody here
 * knows.
 */
export function unpricedUnits(
  units: CostUnitQuantities,
  pricing: Partial<ModelPricing> | null
): string[] {
  const missing: string[] = []
  const billed = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0
  for (const [tool, count] of Object.entries(units.requests ?? {})) {
    if (billed(count) && typeof pricing?.perRequestUsd?.[tool] !== "number") missing.push(tool)
  }
  if (billed(units.pages) && typeof pricing?.perPageUsd !== "number") missing.push("pages")
  if (billed(units.characters) && typeof pricing?.perCharUsd !== "number")
    missing.push("characters")
  if (billed(units.containerHours) && typeof pricing?.perContainerHourUsd !== "number")
    missing.push("containerHours")
  return missing
}

/**
 * The token fields {@link costFromTokensUsd} prices for a cache-creation total
 * that may also carry its TTL split.
 *
 * A stored usage row keeps `cacheCreationTokens` as the WHOLE cache write and
 * the 5-minute / 1-hour split beside it as parts of that whole. The costing
 * input instead wants the parts and the remainder whose TTL is unknown, so
 * passing the row's total next to its split billed every split token twice.
 */
export function cacheCreationCostTokens(
  total: number | undefined,
  ephemeral5m: number | undefined,
  ephemeral1h: number | undefined
): Pick<
  CostTokens,
  "cacheCreationInputTokens" | "cacheCreation5mInputTokens" | "cacheCreation1hInputTokens"
> {
  const finite = (n: number | undefined) =>
    typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0
  const split5m = finite(ephemeral5m)
  const split1h = finite(ephemeral1h)
  return {
    cacheCreationInputTokens: Math.max(0, finite(total) - split5m - split1h),
    cacheCreation5mInputTokens: split5m,
    cacheCreation1hInputTokens: split1h,
  }
}

/** Sum the USD charge for the non-token units of a turn. */
function unitCostUsd(
  units: CostUnitQuantities,
  pricing: Partial<ModelPricing>,
  opts: CostOptions
): number {
  let total = 0

  for (const [tool, count] of Object.entries(units.requests ?? {})) {
    if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) continue
    const rate = pricing.perRequestUsd?.[tool]
    // An unpriced server tool contributes 0 rather than guessing a rate; the
    // `known` flag on `priceTokensForModel` is what tells the caller the figure
    // is incomplete.
    if (typeof rate === "number") total += count * rate
  }

  if (units.pages && pricing.perPageUsd) total += units.pages * pricing.perPageUsd
  if (units.characters && pricing.perCharUsd) total += units.characters * pricing.perCharUsd

  if (units.containerHours && pricing.perContainerHourUsd) {
    const allowance = Math.max(
      0,
      opts.freeContainerHoursRemaining ?? pricing.freeContainerHoursPerMonth ?? 0
    )
    const billable = Math.max(0, units.containerHours - allowance)
    total += billable * pricing.perContainerHourUsd
  }

  return total
}

/**
 * Cost of one turn (or session total) in USD from a token breakdown and a
 * resolved pricing record. Explicit cache rates are used when the pricing
 * carries them; otherwise cache reads/writes fall back to the input rate scaled
 * by the Anthropic multipliers. Returns 0 when pricing is null or all-zero.
 *
 * The two cache-write TTLs are billed differently (1.25× vs 2× base input), so
 * they are priced separately. When only an explicit single `cacheCreationPer1M`
 * is known, the 1-hour rate is derived from it by the same ratio the published
 * multipliers use, since no catalog currently publishes a distinct 1-hour rate.
 *
 * Accepts {@link CostUnits}, so non-token charges (server-tool invocations, OCR
 * pages, TTS characters, container-hours) are summed by the SAME call. There is
 * deliberately no second costing entry point for them — a parallel path is how
 * the repo ended up with four disagreeing pricing implementations.
 */
export function costFromTokensUsd(
  tokens: CostUnits,
  pricing: Partial<ModelPricing> | null,
  opts: CostOptions = {}
): number {
  if (!pricing) return 0
  const standardIn = pricing.promptPer1M || 0
  const standardOut = pricing.completionPer1M || 0
  const batch = opts.modifiers?.batch === true
  // A batch request takes the rate card's own batch rates when it publishes
  // them, else the published flat discount. Cache tiers follow the input rate
  // they are multiples of, so they carry the discount through `scale`.
  const batchIn = batch ? (pricing.batchInputPer1M ?? standardIn * BATCH_RATE_MULT) : standardIn
  const batchOut = batch ? (pricing.batchOutputPer1M ?? standardOut * BATCH_RATE_MULT) : standardOut
  const cacheScale = batch ? BATCH_RATE_MULT : 1
  const scale = pricingModifierMultiplier(opts.modifiers)
  const inRate = batchIn * scale
  const outRate = batchOut * scale
  const readRate =
    (pricing.cachedInputPer1M ?? standardIn * DEFAULT_CACHE_READ_MULT) * cacheScale * scale
  const write5mRate =
    (pricing.cacheCreationPer1M ?? standardIn * DEFAULT_CACHE_WRITE_5M_MULT) * cacheScale * scale
  const write1hRate =
    standardIn > 0
      ? standardIn * DEFAULT_CACHE_WRITE_1H_MULT * cacheScale * scale
      : write5mRate * CACHE_WRITE_1H_OVER_5M
  const units = unitCostUsd(tokens, pricing, opts)
  // An all-zero token rate table still bills its non-token units: a $0-token
  // model that charges $10/1k searches is real, and returning 0 here would hide
  // that spend entirely.
  if (inRate === 0 && outRate === 0 && readRate === 0 && write5mRate === 0) return units
  return (
    ((tokens.inputTokens ?? 0) * inRate +
      (tokens.outputTokens ?? 0) * outRate +
      (tokens.cacheReadInputTokens ?? 0) * readRate +
      ((tokens.cacheCreationInputTokens ?? 0) + (tokens.cacheCreation5mInputTokens ?? 0)) *
        write5mRate +
      (tokens.cacheCreation1hInputTokens ?? 0) * write1hRate) /
      1_000_000 +
    units
  )
}

/**
 * Convenience: resolve pricing for a (provider, model) and price a turn's full
 * billable footprint in one call. Returns `{ cost, known }` so callers can
 * distinguish a genuine $0 (free model) from "no pricing data" (`known: false`).
 */
export function priceTokensForModel(
  providerId: string | undefined,
  modelId: string | undefined,
  tokens: CostUnits,
  opts?: ResolvePricingOptions & CostOptions
): { cost: number; known: boolean } {
  const pricing = resolveModelPricingUsd(providerId, modelId, opts)
  return {
    cost: costFromTokensUsd(tokens, pricing, {
      freeContainerHoursRemaining: opts?.freeContainerHoursRemaining,
      ...(opts?.modifiers ? { modifiers: opts.modifiers } : {}),
    }),
    // A billed unit with no rate leaves the figure a lower bound, not a price.
    known: pricing !== null && unpricedUnits(tokens, pricing).length === 0,
  }
}

/**
 * How many tokens `remainingUsd` buys at the model's most expensive token
 * rate, or `undefined` when the model has no known price. Used as the gateway
 * ticket ceiling, so it rounds down and never exceeds the allowance.
 */
export function tokenAllowanceForUsd(
  remainingUsd: number,
  model: { providerId?: string; modelId: string },
  opts: ResolvePricingOptions = {}
): number | undefined {
  const pricing = resolveModelPricingUsd(model.providerId, model.modelId, opts)
  if (!pricing) return undefined
  const rates = [
    pricing.promptPer1M,
    pricing.completionPer1M,
    pricing.cacheCreationPer1M,
    pricing.cachedInputPer1M,
  ].filter((rate): rate is number => typeof rate === "number" && Number.isFinite(rate))
  const highest = Math.max(0, ...rates)
  // A free model: the ceiling is not a token question.
  if (highest === 0) return Number.MAX_SAFE_INTEGER
  return Math.max(0, Math.floor((remainingUsd * 1_000_000) / highest))
}
