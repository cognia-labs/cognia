/**
 * Placeholder-model resolution for Auto routing (ADR-0043).
 *
 * `"auto"` and enabled `modelMappings` aliases are ROUTING REQUESTS, not model
 * ids. The send path resolves them through `planRoute`; background calls build
 * a concrete `provider:model` pair without the engine and come here instead
 * (`lib/ai/background-model.ts`).
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { RoutingDifficultyTier } from "@cognia/provider-types/auto-router"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"
import {
  entryMetricsOf,
  findEnabledMapping,
  isOverPriceLimit,
  meetsEntryConditions,
  priceCeilingOf,
} from "@cognia/provider-routing/alias-resolver"
import { buildRoutingEngineDeps } from "@cognia/provider-routing/build-preview-engine"
import { orderAutoAliases } from "@cognia/provider-routing/difficulty-router"
import {
  DEFAULT_AUTO_ALIASES,
  DEFAULT_AUTO_THRESHOLDS,
} from "@cognia/provider-routing/provider-routing-engine"
import { isAutoCandidate, isModelTurnedOff } from "@cognia/provider-routing/provider-model-catalog"
import { deploymentKeyOfEntry } from "@cognia/provider-types/deployment"
import { withRemoteHostKeyedProviders } from "@/lib/host-secrets/remote-host-keys"
import { mayCogniaPickProvider } from "./data-policy"
import { routingPolicy } from "./routing-policy"

/** A provider and the model to run on it. */
export interface ModelPair {
  providerId: string
  modelId: string
}

/** The settings an alias is resolved from. */
export type AliasSettings = Pick<
  AppSettings,
  | "modelMappings"
  | "providerSettings"
  | "customProviders"
  | "defaultProvider"
  | "autoRouting"
  | "routingConfig"
>

/**
 * The first entry that could run now: its provider can sign in here and is
 * allowed by the data policy, its model is not turned off, its breaker lets a
 * request through and its own price and latency limits hold.
 */
function usableEntries(appSettings: AliasSettings) {
  const deps = buildRoutingEngineDeps(appSettings)
  const costOf = (entry: ModelMappingEntry) => entryMetricsOf(entry, deps).costPer1M
  /** What the entry itself says, whoever serves it. */
  const modelRuns = (entry: ModelMappingEntry) => {
    const deployment = deploymentKeyOfEntry(entry)
    return (
      !isModelTurnedOff(entry.providerId, entry.modelId, appSettings) &&
      !(deployment && deps.getDeploymentCircuitBreakerState?.(deployment) === "open") &&
      meetsEntryConditions(entry, entryMetricsOf(entry, deps))
    )
  }
  const usable = (entry: ModelMappingEntry) =>
    deps.isProviderAvailable(entry.providerId) &&
    mayCogniaPickProvider(entry.providerId, appSettings) &&
    modelRuns(entry)
  const firstOf = (entries: readonly ModelMappingEntry[] | undefined): ModelPair | undefined => {
    const entry = entries?.find(usable)
    return entry && { providerId: entry.providerId, modelId: entry.modelId }
  }
  const entriesOf = (alias: string) =>
    findEnabledMapping(alias, appSettings.modelMappings)?.providers
  /** A tier's entries, without the models the user keeps out of Auto. */
  const tierEntries = (alias: string) =>
    (entriesOf(alias) ?? []).filter((entry) => isAutoCandidate(entry, appSettings))
  return {
    ofAlias: (alias: string) => firstOf(entriesOf(alias)),
    ofEntries: firstOf,
    /** The tier's model for a provider that is settled already. */
    ofTierAt: (alias: string, providerId: string) =>
      tierEntries(alias).find((entry) => entry.providerId === providerId && modelRuns(entry))
        ?.modelId,
    /**
     * The first tier that has a usable model, then the live catalog. A tier its
     * own price limit left empty keeps that limit for the catalog, as in the
     * routing engine.
     */
    ofTiers: (aliases: readonly string[], catalogTier: RoutingDifficultyTier) => {
      let priceCeiling = Infinity
      for (const entries of aliases.map(tierEntries)) {
        const pair = firstOf(entries)
        if (pair) return pair
        if (entries.some((entry) => isOverPriceLimit(entry, costOf(entry)))) {
          priceCeiling = Math.min(priceCeiling, priceCeilingOf(entries))
        }
      }
      return firstOf(
        deps
          .listCandidates?.(catalogTier)
          ?.filter((entry) => !((costOf(entry) ?? 0) > priceCeiling))
      )
    },
  }
}

/**
 * The model an alias somebody named stands for outside the routing engine: its
 * first entry that could run now.
 */
export function resolveAliasModel(
  alias: string,
  appSettings: AliasSettings | null | undefined
): ModelPair | undefined {
  return appSettings ? usableEntries(appSettings).ofAlias(alias) : undefined
}

/**
 * What a conversation on an alias starts with, for whoever shows or prices it.
 * A paired Host's own key counts, because the Host sends the turn.
 */
export function aliasStartModel(
  alias: string,
  settings: AliasSettings | null | undefined
): ModelPair | undefined {
  if (!settings) return undefined
  const providerSettings = withRemoteHostKeyedProviders(settings.providerSettings)
  return resolveAliasModel(alias, { ...settings, providerSettings })
}

/** Auto's tiers for a difficulty score, the matching one first. */
function tiersFor(score: number, { autoRouting }: AppSettings): string[] {
  return orderAutoAliases(
    score,
    autoRouting?.candidateAliases?.length ? autoRouting.candidateAliases : DEFAULT_AUTO_ALIASES,
    DEFAULT_AUTO_THRESHOLDS
  )
}

/** The model the cheapest tier names for one provider, among those Auto could run now. */
export function cheapestTierModelOf(
  providerId: string,
  appSettings: AppSettings
): string | undefined {
  const [cheapest] = tiersFor(0, appSettings)
  return cheapest ? usableEntries(appSettings).ofTierAt(cheapest, providerId) : undefined
}

/** Where each agent role sits on the difficulty scale Auto's tiers are cut from. */
const ROLES = {
  utility: { score: 0, tier: "fast" },
  execute: { score: 0.5, tier: "balanced" },
  plan: { score: 1, tier: "powerful" },
} as const satisfies Record<string, { score: number; tier: RoutingDifficultyTier }>

/**
 * The model of the tier an agent role works on: `plan` the strongest, `utility`
 * the cheapest, `execute` the middle, falling back over the other tiers and then
 * the live catalog the way Auto does. Only a model Auto itself could run now
 * counts, because the caller sends to it without the routing engine.
 */
export function resolveRoleTierModel(input: {
  role: keyof typeof ROLES
  appSettings: AppSettings | null | undefined
}): ModelPair | undefined {
  const { appSettings } = input
  if (!appSettings) return undefined
  const { score, tier } = ROLES[input.role]
  return usableEntries(appSettings).ofTiers(tiersFor(score, appSettings), tier)
}

/** The configured fallback Auto ends on when no tier and no offered model can run. */
export function resolveAutoFallbackModel(appSettings: AppSettings): ModelPair | undefined {
  const { alias, entries } = routingPolicy(appSettings).autoFallback ?? {}
  const usable = usableEntries(appSettings)
  return (alias && usable.ofAlias(alias)) || usable.ofEntries(entries)
}
