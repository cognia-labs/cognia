/**
 * Placeholder-model resolution for Auto routing (ADR-0043).
 *
 * `"auto"` and enabled `modelMappings` aliases are ROUTING REQUESTS, not model
 * ids. The send path resolves them through `planRoute`; background calls build
 * a concrete `provider:model` pair without the engine and come here instead
 * (`lib/ai/background-model.ts`).
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { RoutingDifficultyTier, RoutingRequest } from "@cognia/provider-types/auto-router"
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

/** What an alias stands for now. */
export interface AliasPick {
  pair: ModelPair
  /** The plan that would have paid, when a metered key stands in for it. */
  leftPlan?: string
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
 * The entries that could run now: the provider can sign in here and is allowed
 * by the data policy, the model is not turned off, its own price and latency
 * limits hold, and neither an open breaker nor a refused credential stands in
 * the way.
 */
function usableEntries(appSettings: AliasSettings) {
  const deps = buildRoutingEngineDeps(appSettings)
  const costOf = (entry: ModelMappingEntry) => entryMetricsOf(entry, deps).costPer1M
  const isOpen = (entry: ModelMappingEntry) => {
    const deployment = deploymentKeyOfEntry(entry)
    return deployment && deps.getDeploymentCircuitBreakerState?.(deployment) === "open"
  }
  /** What the entry itself says, whoever serves it. */
  const modelSuits = (entry: ModelMappingEntry) =>
    !isModelTurnedOff(entry.providerId, entry.modelId, appSettings) &&
    meetsEntryConditions(entry, entryMetricsOf(entry, deps))
  /**
   * Walks lists of entries for one call. Like the routing engine, it lets what
   * it starts on decide who pays: only a list the user wrote goes from a plan
   * that cannot answer to a metered key.
   */
  const walk = (mayChangePayer: boolean) => {
    let first: { providerId: string; plan: boolean } | undefined
    const next = (entries: readonly ModelMappingEntry[] = []): AliasPick | undefined => {
      for (const entry of entries) {
        const { providerId, modelId } = entry
        if (
          !deps.isProviderAvailable(providerId) ||
          !mayCogniaPickProvider(providerId, appSettings) ||
          !modelSuits(entry)
        ) {
          continue
        }
        const { plan, refused } = deps.getCredential!(providerId)
        first ??= { providerId, plan }
        const leftPlan = first.plan && !plan ? first.providerId : undefined
        if (refused || isOpen(entry) || (leftPlan && !mayChangePayer)) continue
        return { pair: { providerId, modelId }, ...(leftPlan ? { leftPlan } : {}) }
      }
      return undefined
    }
    return next
  }
  const entriesOf = (alias: string) =>
    findEnabledMapping(alias, appSettings.modelMappings)?.providers
  /** A tier's entries, without the models the user keeps out of Auto. */
  const tierEntries = (alias: string) =>
    (entriesOf(alias) ?? []).filter((entry) => isAutoCandidate(entry, appSettings))
  return {
    ofAlias: (alias: string) =>
      walk(findEnabledMapping(alias, appSettings.modelMappings)?.isDefault !== true)(
        entriesOf(alias)
      ),
    /** The tier's model for a provider that is settled already. */
    ofTierAt: (alias: string, providerId: string) =>
      tierEntries(alias).find(
        (entry) => entry.providerId === providerId && modelSuits(entry) && !isOpen(entry)
      )?.modelId,
    /**
     * The first tier that has a usable model, then the live catalog, then the
     * fallback. A tier its own price limit left empty keeps that limit for the
     * catalog, as in the routing engine.
     */
    ofAuto: (
      aliases: readonly string[],
      catalogTier: RoutingDifficultyTier,
      fallback: RoutingRequest["autoFallback"] = {}
    ) => {
      const next = walk(false)
      const firstOf = (entries?: readonly ModelMappingEntry[]) => next(entries)?.pair
      let priceCeiling = Infinity
      for (const entries of aliases.map(tierEntries)) {
        const pair = firstOf(entries)
        if (pair) return pair
        if (entries.some((entry) => isOverPriceLimit(entry, costOf(entry)))) {
          priceCeiling = Math.min(priceCeiling, priceCeilingOf(entries))
        }
      }
      return (
        firstOf(
          deps
            .listCandidates?.(catalogTier)
            ?.filter((entry) => !((costOf(entry) ?? 0) > priceCeiling))
        ) ??
        firstOf(fallback.alias ? entriesOf(fallback.alias) : []) ??
        firstOf(fallback.entries)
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
  return pickAliasModel(alias, appSettings)?.pair
}

/** {@link resolveAliasModel}, with whether a key now pays instead of a plan. */
export function pickAliasModel(
  alias: string,
  appSettings: AliasSettings | null | undefined
): AliasPick | undefined {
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

interface RoleRequest {
  role: keyof typeof ROLES
  appSettings: AppSettings | null | undefined
}

/**
 * The model of the tier an agent role works on: `plan` the strongest, `utility`
 * the cheapest, `execute` the middle, falling back over the other tiers and then
 * the live catalog the way Auto does. Only a model Auto itself could run now
 * counts, because the caller sends to it without the routing engine.
 */
export function resolveRoleTierModel({ role, appSettings }: RoleRequest): ModelPair | undefined {
  if (!appSettings) return undefined
  const { score, tier } = ROLES[role]
  return usableEntries(appSettings).ofAuto(tiersFor(score, appSettings), tier)
}

/** {@link resolveRoleTierModel}, then the fallback the user configured for Auto. */
export function resolveAutoModel({ role, appSettings }: RoleRequest): ModelPair | undefined {
  if (!appSettings) return undefined
  const { score, tier } = ROLES[role]
  return usableEntries(appSettings).ofAuto(
    tiersFor(score, appSettings),
    tier,
    routingPolicy(appSettings).autoFallback
  )
}
