/**
 * What a model costs, for every reader: the pickers, the Models tab,
 * comparison, diagnostics, the router, budgets, usage, the Gateway snapshot and
 * the CLI. Everything here is in US dollars.
 *
 * Each rate comes from the first source that states it, best first:
 *   1. what the user entered for the model
 *   2. the provider's live list (this account's discovery, or OpenRouter's)
 *   3. the synced models.dev catalog
 *   4. the provider's entry in the bundled catalog, then its list prices
 *   5. LiteLLM's list (`pnpm pricing:sync`), the offline floor
 *
 * A provider that states neither side of the price is estimated from what the
 * same model costs elsewhere. A rate no source states is absent, which means
 * unknown and never free: a zero counts only where a source says so.
 */

import { CNY_PER_USD } from "@cognia/provider-types/currency"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import {
  findModelById,
  getAllProviders,
  PROVIDERS,
  type ModelPricing,
} from "@cognia/provider-types/provider"
import { isLocalEngineURL } from "./local-hostname"
import { MODEL_LIST_PRICES, PROVIDER_LIST_PRICES } from "./model-list-prices"
import liteLlmCatalog from "./model-price-catalog.generated.json"
import { getCatalogModelMetadata } from "./models-dev-sync"
import { liveProviderModels } from "./openrouter-catalog-sync"
import { parseReasoningSuffix } from "./reasoning-suffix"

type Price = Partial<ModelPricing>

/** The part of a provider's settings row that states prices. */
export interface ProviderPriceRow {
  baseURL?: string
  /** A connection to a plan, whose declared models are only a default. */
  subscription?: unknown
  discoveredModels?: readonly { id: string; pricing?: Price }[]
  customModelMetadata?: Readonly<Record<string, { pricing?: Price } | undefined>>
}

export interface PricingSettings {
  providerSettings?: Readonly<Record<string, ProviderPriceRow | undefined>>
  customProviders?: readonly (ProviderPriceRow & { id: string })[]
}

/** Looks up models.dev's price for a provider's model. */
export type CatalogPricingLookup = (providerId: string, modelId: string) => Price | undefined

export interface ResolvePricingOptions {
  settings?: PricingSettings
  /** Defaults to the synced catalog this process holds in memory. */
  catalog?: CatalogPricingLookup
}

/** The rates in money. `freeContainerHoursPerMonth` is a count of hours. */
const MONEY_RATES: ReadonlySet<string> = new Set([
  "promptPer1M",
  "completionPer1M",
  "cachedInputPer1M",
  "cacheCreationPer1M",
  "batchInputPer1M",
  "batchOutputPer1M",
  "audioInputPer1M",
  "audioOutputPer1M",
  "perPageUsd",
  "perCharUsd",
  "perContainerHourUsd",
] satisfies (keyof ModelPricing)[])

/** NaN and infinity would poison every cost. OpenRouter writes -1 for "varies". */
function isRate(value: number | undefined): value is number {
  return value !== undefined && value >= 0 && value < Infinity
}

/** Take from `layer` every rate that `price` does not have yet, in dollars. */
function fillFrom(price: Price, layer: Price): void {
  const perUsd = layer.currency === "CNY" ? CNY_PER_USD : 1
  const known = price as Record<string, number | undefined>
  const offered = layer as Record<string, number | undefined>
  // Over the fields the layer has: building a catalog merges thousands of
  // layers that hold two or three rates each.
  for (const field in offered) {
    if (!MONEY_RATES.has(field) || known[field] !== undefined) continue
    const value = offered[field]
    if (isRate(value)) known[field] = value / perUsd
  }
  const freeHours = layer.freeContainerHoursPerMonth
  if (price.freeContainerHoursPerMonth === undefined && isRate(freeHours)) {
    price.freeContainerHoursPerMonth = freeHours
  }
  if (!layer.perRequestUsd) return
  for (const [tool, value] of Object.entries(layer.perRequestUsd)) {
    if (price.perRequestUsd?.[tool] !== undefined || !isRate(value)) continue
    ;(price.perRequestUsd ??= {})[tool] = value / perUsd
  }
}

/**
 * Merge price layers rate by rate, best first, so a price for one side alone
 * still inherits the others. Null when no layer has a prompt or a completion
 * rate: cache rates alone price nothing.
 */
export function mergePricingLayers(layers: readonly (Price | undefined)[]): Price | null {
  const price: Price = { currency: "USD" }
  for (const layer of layers) if (layer) fillFrom(price, layer)
  return price.promptPer1M === undefined && price.completionPer1M === undefined ? null : price
}

type LiteLlmPrices = Record<string, Price | undefined>
const LITELLM_PROVIDERS: Record<string, LiteLlmPrices | undefined> = liteLlmCatalog.providers

/** Every model's price at the first seller that charges for it, by bare id. */
function indexById(sellers: Iterable<Iterable<readonly [string, Price | undefined]>>) {
  const index = new Map<string, Price>()
  for (const models of sellers) {
    for (const [id, price] of models) {
      if (price && (price.promptPer1M || price.completionPer1M) && !index.has(id)) {
        index.set(id, price)
      }
    }
  }
  return index
}

let elsewhere: { bundled: Map<string, Price>; liteLlm: Map<string, Price> } | undefined

/** What other sellers list for a model of this id, the model's maker first. */
function pricesElsewhere(modelId: string): (Price | undefined)[] {
  elsewhere ??= {
    bundled: indexById(
      Object.values(PROVIDERS).map(({ models }) =>
        models.map(({ id, pricing }) => [id, pricing] as const)
      )
    ),
    liteLlm: indexById(
      Object.values(LITELLM_PROVIDERS).map((models) => Object.entries(models ?? {}))
    ),
  }
  return [
    elsewhere.bundled.get(modelId),
    MODEL_LIST_PRICES[modelId],
    elsewhere.liteLlm.get(modelId),
  ]
}

const syncedCatalog: CatalogPricingLookup = (providerId, modelId) =>
  getCatalogModelMetadata(providerId, modelId)?.pricing

function priceAt(
  providerId: string | undefined,
  modelId: string,
  row: ProviderPriceRow | undefined,
  catalog: CatalogPricingLookup
): Price | null {
  const own: (Price | undefined)[] = []
  if (providerId) {
    const declared = row?.customModelMetadata?.[modelId]?.pricing
    const live = findModelById(liveProviderModels(providerId, row), modelId)?.pricing
    if (row?.subscription) own.push(live, declared)
    else own.push(declared, live)
    own.push(
      catalog(providerId, modelId),
      findModelById(getAllProviders()[providerId]?.models, modelId)?.pricing,
      PROVIDER_LIST_PRICES[providerId]?.[modelId],
      LITELLM_PROVIDERS[providerId]?.[modelId]
    )
    const price = mergePricingLayers(own)
    // Another seller's cache or batch rate does not go with this one's base
    // rates, and a hosted price says nothing about an engine the user runs.
    const ownEngine =
      isLocalProviderName(providerId) ||
      (!getAllProviders()[providerId] && isLocalEngineURL(row?.baseURL))
    if (ownEngine) return price
    if (price?.promptPer1M !== undefined && price.completionPer1M !== undefined) return price
  }
  return mergePricingLayers([...own, ...pricesElsewhere(modelId)])
}

/**
 * {@link resolveModelPricingUsd} for a caller that already has the provider's
 * settings row.
 */
export function resolveRowModelPricingUsd(
  providerId: string | undefined,
  modelId: string,
  row: ProviderPriceRow | undefined,
  catalog: CatalogPricingLookup = syncedCatalog
): Price | null {
  const price = priceAt(providerId, modelId, row, catalog)
  if (price) return price
  // A reasoning-effort id (`<base>-<effort>`) costs what its base model does.
  const base = parseReasoningSuffix(modelId)?.baseModel
  return base ? priceAt(providerId, base, row, catalog) : null
}

/**
 * What a provider's model costs, or null when nothing is known. Without a
 * provider the answer is the model's list price.
 */
export function resolveModelPricingUsd(
  providerId: string | undefined,
  modelId: string | undefined,
  { settings, catalog }: ResolvePricingOptions = {}
): Price | null {
  if (!modelId) return null
  const row = providerId
    ? (settings?.customProviders?.find(({ id }) => id === providerId) ??
      settings?.providerSettings?.[providerId])
    : undefined
  return resolveRowModelPricingUsd(providerId, modelId, row, catalog)
}

/**
 * One figure to rank prices by: the mean of both sides, or the side that is
 * known. Undefined when neither is.
 */
export function blendedPriceUsdPer1M(price: Price | null | undefined): number | undefined {
  const { promptPer1M: input, completionPer1M: output } = price ?? {}
  return input !== undefined && output !== undefined ? (input + output) / 2 : (input ?? output)
}

/**
 * What one call costs from its split token counts, cache tokens left out.
 * Undefined when neither rate is known. A side without a rate counts as zero,
 * so a half-known price gives a lower bound.
 */
export function estimateCallCostUsd(input: {
  providerId: string
  modelId: string
  inputTokens: number
  outputTokens: number
  settings?: PricingSettings
}): number | undefined {
  const price = resolveModelPricingUsd(input.providerId, input.modelId, {
    settings: input.settings,
  })
  if (!price) return undefined
  return (
    (Math.max(0, input.inputTokens) * (price.promptPer1M ?? 0) +
      Math.max(0, input.outputTokens) * (price.completionPer1M ?? 0)) /
    1_000_000
  )
}
