/**
 * Orders the models a user's providers offer for one routing tier.
 *
 * No catalog states how capable a model is, and this file names none. The
 * signals are the ones every provider entry has: the vendor's own default
 * model, prices relative to it, and version numbers.
 *
 *  - The vendor's default is its middle step. A dearer current model is a step
 *    up, a cheaper one a step down. The nearest step up leads `powerful`, so
 *    Auto never opens with the vendor's most expensive model.
 *  - A model whose line has a newer version comes after every current one, and
 *    so does one of a generation before the vendor's default.
 *  - A model only the live list knows comes after curated and user-named ones.
 *    An aggregator lists hundreds, and the cheapest of them is not "fast".
 */

import { findModelById, getAllProviders } from "@cognia/provider-types/provider"
import {
  findCustomProvider,
  listProviderModels,
  type ProviderModel,
  type ProviderModelSources,
} from "./provider-model-catalog"

export type RoutingTier = "fast" | "balanced" | "powerful" | "reasoning" | "coding"

export const ROUTING_TIERS: readonly RoutingTier[] = [
  "fast",
  "balanced",
  "powerful",
  "reasoning",
  "coding",
]

export type PriceOf = (providerId: string, modelId: string) => number | undefined

export interface TierRankingInput {
  sources: ProviderModelSources
  /** Providers to draw from, in order of preference. */
  providerIds: Iterable<string>
  /** Those whose sign-in has no answer. All their models come after the others'. */
  unconfirmed?: ReadonlySet<string>
  /** Blended USD per 1M tokens. */
  priceOf: PriceOf
}

interface ModelVersion {
  /** The id without version, date and release-channel marks. */
  line: string
  /** First word of the line: versions compare within it. */
  lineage: string
  version: readonly number[]
}

/** `us.anthropic.` in front of the model's own name, as Bedrock writes it. */
const VENDOR_PREFIX = /^(?:[a-z-]+\.)+/
const RELEASE_MARKS = /(?:[-_@](?:\d{8}|\d{4}-\d{2}-\d{2}|latest|preview|exp|experimental))+$/i
/**
 * `-4.5`, `-v4`, `-r1`, `-4o`. A letter in front names a family and stays in
 * the line. One behind it does not, except `b`, `k` and `m`: those are sizes.
 */
const VERSION = /(^|[-_])(?:v|([a-z]))?(\d{1,2})(?:[.-](\d{1,2}))?[ac-jln-z]?(?=$|[-_:])/i

export function parseModelVersion(modelId: string): ModelVersion {
  const name = modelId
    .slice(modelId.lastIndexOf("/") + 1)
    .toLowerCase()
    .replace(VENDOR_PREFIX, "")
    .replace(RELEASE_MARKS, "")
  const match = VERSION.exec(name)
  const line = match
    ? name.replace(VERSION, (_, mark, family = "") => family && mark + family)
    : name
  return {
    line,
    lineage: /^[a-z]+/.exec(line)?.[0] ?? line,
    version: match ? [Number(match[3]), Number(match[4] ?? 0)] : [],
  }
}

function isOlder(left: readonly number[], right: readonly number[]): boolean {
  return left[0] < right[0] || (left[0] === right[0] && left[1] < right[1])
}

interface RankedModel {
  model: ProviderModel
  price: number | undefined
  /** 0 = curated or named by the user, 1 = only in the live list. */
  origin: number
  /** 0 = current, 1 = an older version of a line or an older generation. */
  age: number
  isAnchor: boolean
}

function rankProvider(providerId: string, input: TierRankingInput): RankedModel[] {
  const { sources, priceOf } = input
  const catalog = getAllProviders()[providerId]
  const custom = findCustomProvider(providerId, sources)
  const models = listProviderModels(providerId, sources).filter((model) => model.selectable)

  const newestOfLine = new Map<string, readonly number[]>()
  const newestMajor = new Map<string, number>()
  const versions = models.map((model) => {
    const parsed = parseModelVersion(model.modelId)
    if (parsed.version.length > 0) {
      const newest = newestOfLine.get(parsed.line)
      if (!newest || isOlder(newest, parsed.version)) {
        newestOfLine.set(parsed.line, parsed.version)
      }
      newestMajor.set(
        parsed.lineage,
        Math.max(newestMajor.get(parsed.lineage) ?? 0, parsed.version[0])
      )
    }
    return parsed
  })

  const configuredDefault = (custom ?? sources.providerSettings?.[providerId])?.defaultModel
  const anchor = [catalog?.defaultModel, configuredDefault]
    .map((id) => models.findIndex((model) => model.modelId === id))
    .find((index) => index >= 0)
  // One early model of the next generation does not retire the one the vendor
  // still leads with.
  if (anchor !== undefined && versions[anchor].version.length > 0) {
    newestMajor.set(versions[anchor].lineage, versions[anchor].version[0])
  }

  return models.map((model, index) => {
    const { line, lineage, version } = versions[index]
    return {
      model,
      price: priceOf(providerId, model.modelId),
      origin: custom || model.pinned || findModelById(catalog?.models, model.modelId) ? 0 : 1,
      age:
        version.length > 0 &&
        (isOlder(version, newestOfLine.get(line)!) || version[0] < newestMajor.get(lineage)!)
          ? 1
          : 0,
      isAnchor: index === (anchor ?? 0),
    }
  })
}

function compareKeys(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

/** Whether the tier's own capability is known to be there. */
function capabilityRank(tier: RoutingTier, { metadata }: ProviderModel): number {
  if (tier === "coding") return metadata.supportsTools === false ? 1 : 0
  if (tier === "powerful" || tier === "reasoning") return metadata.supportsReasoning ? 0 : 1
  return 0
}

/** Sort key of one model inside its provider. */
function sortKey(tier: RoutingTier, entry: RankedModel, anchorPrice: number | undefined): number[] {
  const { model, origin, age, price, isAnchor } = entry
  // A capability does not make up for a step down where strength is asked for.
  const isStepDown =
    tier === "powerful" && price !== undefined && anchorPrice !== undefined && price < anchorPrice
  const lead = [origin, age, isStepDown ? 1 : 0, capabilityRank(tier, model)]
  if (tier === "fast") return [...lead, price ?? Number.MAX_VALUE, 0]
  const stepUp = tier === "powerful" || tier === "reasoning" ? 0 : 2
  if (isAnchor) return [...lead, 1, 0]
  if (price === undefined || anchorPrice === undefined) return [...lead, 4, 0]
  return price > anchorPrice ? [...lead, stepUp, price] : [...lead, 3, -price]
}

/**
 * The offered models of `providerIds`, best first for `tier`.
 *
 * `fast` compares prices across providers. In every other tier a price says
 * nothing across vendors, so providers take turns in the given order and each
 * offers its best remaining model.
 */
export function rankModelsForTier(tier: RoutingTier, input: TierRankingInput): ProviderModel[] {
  const providerIds = [...input.providerIds]
  const isUnconfirmed = (providerId: string) => input.unconfirmed?.has(providerId) === true
  return [
    ...rankAcross(
      tier,
      input,
      providerIds.filter((id) => !isUnconfirmed(id))
    ),
    ...rankAcross(tier, input, providerIds.filter(isUnconfirmed)),
  ]
}

function rankAcross(
  tier: RoutingTier,
  input: TierRankingInput,
  providerIds: readonly string[]
): ProviderModel[] {
  const perProvider = providerIds.map((providerId) => {
    const ranked = rankProvider(providerId, input)
    const anchorPrice = ranked.find((entry) => entry.isAnchor)?.price
    return ranked
      .map((entry) => ({ model: entry.model, key: sortKey(tier, entry, anchorPrice) }))
      .sort((left, right) => compareKeys(left.key, right.key))
  })
  if (tier === "fast") {
    return perProvider
      .flat()
      .sort((left, right) => compareKeys(left.key, right.key))
      .map((entry) => entry.model)
  }
  const out: ProviderModel[] = []
  const longest = Math.max(0, ...perProvider.map((models) => models.length))
  for (let turn = 0; turn < longest; turn += 1) {
    for (const models of perProvider) if (models[turn]) out.push(models[turn].model)
  }
  return out
}
