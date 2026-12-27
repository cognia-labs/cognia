/**
 * Provider Routing Engine
 *
 * Intercepts AI requests and selects the optimal provider:model pair based on
 * configured routing strategy, model mappings, and real-time health metrics.
 *
 * This is the core runtime that connects model aliases, routing strategies,
 * circuit breakers, and health metrics into a unified provider selection flow.
 */

import type {
  ModelMapping,
  ModelMappingEntry,
  ModelMappingSpecialFallbacks,
  RoutingConfig,
} from "@cognia/provider-types/model-mapping"
import type {
  RouteCandidate,
  RoutingCandidateCapabilities,
  RoutingPlan,
  RoutingReasonCode,
  RoutingRequest,
} from "@cognia/provider-types/auto-router"
import type {
  RoutingDecisionContext,
  RoutingStrategyId,
  RoutingTelemetrySnapshot,
} from "@cognia/provider-types/routing-strategy"
import type { ProviderHealthMetrics } from "@cognia/provider-types/health-metrics"
import type { CircuitBreakerStateValue } from "@cognia/provider-types/circuit-breaker"
import type {
  FilterContext,
  FilterNotes,
  FilterRequest,
} from "@cognia/provider-types/deployment-filter"
import type {
  RoutingDifficultyOutcome,
  RoutingDifficultySignals,
  RoutingDifficultyTier,
} from "@cognia/provider-types/auto-router"
import { deploymentKeyOfEntry, parseDeploymentKey } from "@cognia/provider-types/deployment"
import {
  entryMetricsOf,
  distributeEntries,
  findEnabledMapping,
  isOverPriceLimit,
  priceCeilingOf,
  meetsEntryConditions,
  spreadsRequests,
} from "./alias-resolver"
import { DEFAULT_FILTER_CHAIN, getDeploymentFilter } from "./filter-registry"
import { matchesDeploymentPin } from "./filters/affinity"
import { runFilterChain } from "./run-filter-chain"
import { getRoutingStrategy } from "./strategy-registry"
import {
  classifyRoutingTask,
  deterministicDifficulty,
  difficultyTier,
  isAmbiguousDifficulty,
  orderAutoAliases,
} from "./difficulty-router"

/** Dependencies injected into the routing engine */
export interface RoutingEngineDeps {
  /**
   * Second-opinion difficulty classifier, consulted ONLY for scores near a
   * tier boundary.
   *
   * Injected rather than imported so this package stays free of any LLM
   * dependency — the same seam `getPricing` and `getCapabilities` use. A host
   * that wires nothing keeps a purely deterministic router, and a judge that
   * throws, times out, or returns nothing leaves the deterministic tier
   * standing: the layer can only ever improve a decision it was unsure of.
   */
  judgeDifficulty?: (input: {
    promptText: string
    deterministicScore: number
    deterministicTier: RoutingDifficultyTier
    signalsOnly: RoutingDifficultySignals
  }) => Promise<{ tier: RoutingDifficultyTier; confidence?: number } | null>
  /** Get health metrics for a provider */
  getHealthMetrics: (providerId: string) => ProviderHealthMetrics | undefined
  /** Get circuit breaker state for a provider */
  getCircuitBreakerState: (providerId: string) => CircuitBreakerStateValue
  /** Whether a routed request may go to this provider now. */
  isProviderAvailable: (providerId: string) => boolean
  /** What a request to this provider signs in with. Absent, every one has a good metered key. */
  getCredential?: (providerId: string) => CredentialState
  /**
   * Whether the provider exists and is switched on, however it is signed in.
   * The one provider check a manual pick has to pass.
   */
  isProviderOffered?: (providerId: string) => boolean
  /** Blended USD per 1M tokens, for ranking and price ceilings. */
  getPricing: (providerId: string, modelId: string) => number | undefined
  /** USD cost of one call from split input and output rates. */
  estimateCost?: (
    providerId: string,
    modelId: string,
    tokens: { input: number; output: number }
  ) => number | undefined
  /**
   * Today's spend for a provider in USD (durable mirror, survives reloads).
   * Optional: when absent the budget check falls back to the in-memory health
   * metrics' session-scoped totalCost.
   */
  getTodaySpend?: (providerId: string) => number
  /**
   * Usable input context window (tokens) for a provider:model pair — the raw
   * window minus an output/reserve allowance, resolved by the caller from the
   * model catalog. Undefined when nothing declares one, unless `guess` asks
   * for the size the id usually means. Optional: when absent the
   * context-window pre-check is skipped entirely.
   */
  getContextWindow?: (
    providerId: string,
    modelId: string,
    options?: { guess?: boolean }
  ) => number | undefined
  /**
   * Trailing-minute request/token rate for a provider (reactive, post-turn).
   * Optional: when absent the RPM/TPM pre-check is skipped entirely.
   */
  getRate?: (providerId: string) => { rpm: number; tpm: number }
  /**
   * Concurrent in-flight requests per provider — the least-busy strategy's
   * signal. Optional: when absent every provider reads 0 and least-busy
   * degrades to chain order.
   */
  getInFlight?: (providerId: string) => number
  /** Injectable clock for deterministic strategy tests. */
  now?: () => number

  // ---- Deployment granularity (all optional, additive) -------------------
  // Keys are `providerId::modelId[::keyId]` — see `types/provider/deployment.ts`.

  /** Deployment-granular health metrics. */
  getDeploymentHealth?: (deploymentKey: string) => ProviderHealthMetrics | undefined
  /** Deployment-granular breaker state (falls back to provider-level). */
  getDeploymentCircuitBreakerState?: (deploymentKey: string) => CircuitBreakerStateValue
  /** Deployment-granular trailing-minute rate. */
  getDeploymentRate?: (deploymentKey: string) => { rpm: number; tpm: number }
  /** Deployment-granular in-flight count. */
  getDeploymentInFlight?: (deploymentKey: string) => number
  /** Session → pinned deployment key (affinity filter). */
  getSessionDeployment?: (sessionId: string) => string | undefined
  /** Release an unhealthy affinity pin. */
  releaseSessionDeployment?: (sessionId: string) => void
  /** Every model Auto may use, best first for the tier. The last rung of Auto. */
  listCandidates?: (tier: RoutingDifficultyTier) => readonly ModelMappingEntry[]
  /** Whether Auto may pick this model on its own: offered, and not kept out of Auto. */
  isAutoCandidate?: (providerId: string, modelId: string) => boolean
  /** Whether the user turned this model off. No alias runs it then. */
  isModelTurnedOff?: (providerId: string, modelId: string) => boolean
  /** What a model is known to do. An absent flag is unknown, not "no". */
  getCapabilities?: (
    providerId: string,
    modelId: string
  ) => RoutingCandidateCapabilities | undefined
  /** Locality source for the enforceable local-only data policy. */
  isLocalProvider?: (providerId: string) => boolean
}

let decisionSequence = 0

export const DEFAULT_AUTO_ALIASES: readonly string[] = ["fast", "balanced", "powerful"]
export const DEFAULT_AUTO_THRESHOLDS = { balanced: 0.34, powerful: 0.67 }

const CAPABILITIES = [
  "tools",
  "vision",
  "audio",
  "video",
  "reasoning",
  "structuredOutput",
  "streaming",
] as const satisfies readonly (keyof RoutingCandidateCapabilities)[]

function deploymentId(entry: ModelMappingEntry): string {
  return deploymentKeyOfEntry(entry) ?? `${entry.providerId}::${entry.modelId}`
}

function countReasons(reasons: ReadonlyMap<string, RoutingReasonCode>): RoutingPlan["rejected"] {
  const counts = new Map<RoutingReasonCode, number>()
  for (const reason of reasons.values()) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  return [...counts].map(([reasonCode, count]) => ({ reasonCode, count }))
}

/** What pays a request to a provider, and whether the provider still takes it. */
export interface CredentialState {
  /** A plan the user signed up for pays, not a metered key. */
  plan: boolean
  /** The provider refused this key or sign-in, and it has not changed since. */
  refused: boolean
}

const METERED: CredentialState = { plan: false, refused: false }

/** Whether the deployment itself is down, not only unfit for this request. */
function isOutage(reason: RoutingReasonCode): boolean {
  return (
    reason === "circuit-open" ||
    reason === "credential-refused" ||
    reason === "provider-unavailable"
  )
}

/** Why candidates were turned down, with how many. */
export type RoutingRejections = RoutingPlan["rejected"]

/** Thrown when nothing the request may use can serve it. */
export class RoutingNoCandidatesError extends Error {
  /** The alias asked for, or `auto`. */
  readonly alias: string
  readonly rejected: RoutingRejections
  /** The plan the route stays on although it cannot answer: a key could, and would be billed. */
  readonly keptPlan?: { providerId: string; modelId: string }
  constructor(
    alias: string,
    rejected: RoutingRejections = [],
    passedOver?: RoutingPlan["passedOver"]
  ) {
    const reasons = rejected.map(({ reasonCode, count }) => `${reasonCode}: ${count}`).join(", ")
    const keepsPlan = rejected.some(({ reasonCode }) => reasonCode === "keeps-plan")
    super(
      `No viable provider for "${alias}"${reasons ? ` (${reasons})` : " — it has no candidates"}` +
        (keepsPlan
          ? ". The first choice is paid by a plan, and only an alias the user wrote moves on to a metered key."
          : "")
    )
    this.name = "RoutingNoCandidatesError"
    this.alias = alias
    this.rejected = rejected
    if (keepsPlan && passedOver) {
      this.keptPlan = { providerId: passedOver.providerId, modelId: passedOver.modelId }
    }
  }
}

/** One place Auto or an alias looks for a model. */
interface RoutingRung {
  entries: readonly ModelMappingEntry[]
  /** The alias this rung stands for. */
  mapping?: ModelMapping
  /** An unknown capability passes: the user named these models. */
  trustsUnknown: boolean
  reasonCode: RoutingReasonCode
  /** Every model the user's providers offer, the stand-in for a tier that came up empty. */
  isCatalog?: boolean
}

/** How a rung's entries are ranked, whatever is down at the moment. */
interface Ranking {
  strategy: RoutingStrategyId
  context: RoutingDecisionContext
  policy: RoutePolicy
  /** What the call would cost. A plan bills nothing for it. */
  estimate: (entry: ModelMappingEntry) => number | undefined
}

interface PickedRung {
  rung: RoutingRung
  candidates: ModelMappingEntry[]
  notes?: FilterNotes
  rejected: RoutingRejections
  passedOver?: RoutingPlan["passedOver"]
  /** Keys that could serve it too. The turn keeps to the plan the candidates are on. */
  billed?: ModelMappingEntry[]
}

/**
 * How strict a pass over the rungs is. Auto prefers a model known to fit over
 * one that might, and any that fits over one whose window is too small. The
 * runtime can compact a long history, so a small window is the last to rule a
 * model out.
 */
interface ConstraintPass {
  allowUnknown: boolean
  ignoreWindow: boolean
}

/** The limits one entry is held to in a pass over its rung. */
interface EntryLimits extends ConstraintPass {
  priceCeiling?: number
  isCatalog?: boolean
  /** Judge the entry as if its provider were up and as fast as the entry asks. */
  ignoreOutage?: boolean
}

const PASSES: readonly ConstraintPass[] = [
  { allowUnknown: false, ignoreWindow: false },
  { allowUnknown: true, ignoreWindow: false },
  { allowUnknown: true, ignoreWindow: true },
]

/**
 * A window guessed from the id keeps Auto off a model of the catalog, which
 * nobody chose. A pair that an alias or the user names is ruled out only by a
 * window something declares.
 */
function windowOptions({ isCatalog }: { isCatalog?: boolean }): { guess: boolean } {
  return { guess: isCatalog === true }
}

/** No send walks a longer chain than this, so the catalog rung stops there. */
const MAX_CATALOG_CANDIDATES = 16

/** A route request from a host that knows more about a model than the engine does. */
export interface PlanRouteRequest extends RoutingRequest {
  /** Why the host may not run this model, asked last. Like every constraint, it does not bind a manual pick. */
  refuses?: (deployment: { providerId: string; modelId: string }) => RoutingReasonCode | undefined
}

/** What the user's Auto settings say about a route. None of it binds a manual pick. */
type RoutePolicy = Pick<
  RoutingRequest,
  "providerPreference" | "maxCostPerRequestUsd" | "categoryAliases"
>

/** Midpoint of a tier's band — the score a judge's verdict maps back onto. */
function scoreForTier(
  tier: RoutingDifficultyTier,
  thresholds: { balanced: number; powerful: number }
): number {
  if (tier === "fast") return Math.max(0, thresholds.balanced / 2)
  if (tier === "balanced") return (thresholds.balanced + thresholds.powerful) / 2
  return Math.min(1, (thresholds.powerful + 1) / 2)
}

export class ProviderRoutingEngine {
  constructor(
    private modelMappings: readonly ModelMapping[],
    private config: RoutingConfig,
    readonly deps: RoutingEngineDeps
  ) {}

  /**
   * Choose a model and order the ones to try after it.
   *
   * A manual pair is the user's decision and is returned as it is. An alias is
   * planned from its entries. Auto walks its rungs and takes the first one that
   * has a model for the request.
   *
   * @throws RoutingNoCandidatesError when nothing may serve the request.
   */
  async planRoute(request: PlanRouteRequest): Promise<RoutingPlan> {
    const { selection } = request
    const strategy = request.strategy ?? this.config.strategy
    const classification =
      selection.kind === "auto"
        ? classifyRoutingTask({
            text: request.promptText ?? "",
            estimatedInputTokens: request.estimatedInputTokens,
            requirements: request.requirements,
            taskHints: request.taskHints,
          })
        : undefined
    const policy: RoutePolicy = selection.kind === "manual" ? {} : request
    const tokens = {
      input: request.estimatedInputTokens ?? classification?.estimatedInputTokens ?? 0,
      output: classification?.estimatedOutputTokens ?? 1024,
    }
    const estimate = (entry: ModelMappingEntry) =>
      this.credentialOf(entry.providerId).plan ? 0 : this.estimateCallCost(entry, tokens)
    const ranking: Ranking = {
      strategy,
      policy,
      estimate,
      context: {
        estimatedInputTokens: request.estimatedInputTokens,
        classification,
        requirements: request.requirements,
        surface: request.surface,
        // Raw prompt text is reserved for the built-in deterministic selector.
        ...(strategy === "difficulty" ? { promptText: request.promptText } : {}),
      },
    }
    const reasonCodes: RoutingReasonCode[] = []

    let difficulty: RoutingDifficultyOutcome | undefined
    let picked: PickedRung
    let mayChangePayer = false
    if (selection.kind === "manual") {
      picked = await this.planManual(selection, request)
    } else if (selection.kind === "alias") {
      const rung = this.aliasRung(selection.alias, "alias-match")
      mayChangePayer = !selection.forAuto && rung?.mapping?.isDefault !== true
      picked = await this.pickRung(
        rung ? [{ ...(selection.forAuto ? this.autoOnly(rung) : rung), trustsUnknown: true }] : [],
        PASSES.slice(1),
        request,
        ranking,
        { label: selection.alias, mayChangePayer }
      )
    } else {
      const thresholds = request.thresholds ?? DEFAULT_AUTO_THRESHOLDS
      difficulty = await this.resolveDifficulty(request, thresholds)
      if (difficulty.judgeUsed) {
        reasonCodes.push(
          difficulty.judgeTier === undefined
            ? "judge-unavailable"
            : difficulty.judgeTier === difficulty.deterministicTier
              ? "judge-agreed"
              : "judge-overrode"
        )
      }
      const rungs = this.autoRungs(
        request,
        difficulty,
        thresholds,
        classification && policy.categoryAliases?.[classification.category]
      )
      picked = await this.pickRung(rungs, PASSES, request, ranking, {
        label: "auto",
        mayChangePayer,
      })
    }
    reasonCodes.push(picked.rung.reasonCode)

    const { rung, notes } = picked
    const { candidates, exceeded } = this.rank(picked.candidates, ranking)
    if (exceeded) reasonCodes.push("cost-cap-exceeded")

    const pinned =
      notes?.affinityPinned && !exceeded
        ? candidates.find((entry) => matchesDeploymentPin(entry, notes.affinityPinned!))
        : undefined
    let selected = pinned ?? candidates[0]
    if (!pinned && !exceeded && !notes?.windowFallback && !spreadsRequests(rung.mapping)) {
      const choice = await this.applyStrategy(candidates, ranking)
      selected = choice.selected
      if (choice.reasonCode) reasonCodes.push(choice.reasonCode)
      if (strategy === "reliability" && selection.kind !== "manual") {
        reasonCodes.push("reliability-first")
      }
    }
    if (policy.providerPreference?.preferred?.includes(selected.providerId)) {
      reasonCodes.push("provider-preference")
    }
    if (pinned) reasonCodes.push("affinity-pin")
    for (const error of notes?.filterErrors ?? []) {
      reasonCodes.push(error.kind === "timeout" ? "plugin-timeout" : "plugin-error")
    }

    // An alias may list one deployment twice, for its weight. It is tried once.
    const attempts = new Set<string>()
    const billed = picked.billed?.length ? this.rank(picked.billed, ranking).candidates : []
    const orderedCandidates = [selected, ...candidates, ...billed]
      .filter((entry) => {
        const id = deploymentId(entry)
        return !attempts.has(id) && attempts.add(id)
      })
      .map((entry, index) => this.toRouteCandidate(entry, index === 0 ? reasonCodes : []))
    const estimatedUsd = estimate(selected)
    const { passedOver } = picked
    const startsBilling =
      passedOver &&
      this.credentialOf(passedOver.providerId).plan &&
      !this.credentialOf(selected.providerId).plan
    return {
      decisionId: `${this.deps.now?.() ?? Date.now()}-${++decisionSequence}`,
      surface: request.surface,
      requested: selection,
      ...(rung.mapping ? { resolvedAlias: rung.mapping.alias } : {}),
      strategy,
      selected: orderedCandidates[0],
      orderedCandidates,
      reasonCodes: [...new Set(reasonCodes)],
      rejected: picked.rejected,
      ...(passedOver
        ? { passedOver: { ...passedOver, ...(startsBilling ? { startsBilling } : {}) } }
        : {}),
      ...(mayChangePayer ? { mayChangePayer } : {}),
      classification,
      parameterDefaults: rung.mapping?.parameterDefaults,
      specialFallbacks: this.filterSpecialFallbacks(
        rung.mapping?.specialFallbacks,
        request,
        policy.providerPreference?.excluded
      ),
      retryPolicy: rung.mapping?.retryPolicy,
      overBudgetWarning: notes?.overBudget?.find(
        (warning) => warning.providerId === selected.providerId
      ),
      filterNotes: notes,
      ...(difficulty ? { difficulty } : {}),
      ...(policy.maxCostPerRequestUsd !== undefined
        ? {
            costCap: {
              capUsd: policy.maxCostPerRequestUsd,
              ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
              exceeded,
            },
          }
        : {}),
      replayPolicy: "pre-commit-only",
      createdAt: this.deps.now?.() ?? Date.now(),
    }
  }

  // ---- Rungs ----------------------------------------------------------------

  private aliasRung(alias: string, reasonCode: RoutingReasonCode): RoutingRung | undefined {
    const mapping = findEnabledMapping(alias, this.modelMappings)
    if (!mapping) return undefined
    // A default tier is Cognia's own guess about these models, not the user's word.
    return { entries: mapping.providers, mapping, trustsUnknown: !mapping.isDefault, reasonCode }
  }

  /** The rung without the models the user keeps out of Auto. */
  private autoOnly(rung: RoutingRung): RoutingRung {
    return {
      ...rung,
      entries: rung.entries.filter(
        (entry) => this.deps.isAutoCandidate?.(entry.providerId, entry.modelId) ?? true
      ),
    }
  }

  /**
   * Where Auto looks: the alias for the task's category, the alias of the
   * difficulty tier, the other tiers, every model the user's providers offer,
   * and last the fallbacks the user configured.
   */
  private autoRungs(
    request: RoutingRequest,
    difficulty: RoutingDifficultyOutcome,
    thresholds: { balanced: number; powerful: number },
    categoryAlias: string | undefined
  ): RoutingRung[] {
    const configured = request.candidateAliases?.filter(Boolean)
    const tiers = orderAutoAliases(
      difficulty.score,
      configured?.length ? configured : DEFAULT_AUTO_ALIASES,
      thresholds
    )
    const { alias: fallbackAlias, entries: fallbackEntries = [] } = request.autoFallback ?? {}
    const { listCandidates } = this.deps
    let offered: readonly ModelMappingEntry[] | undefined
    const aliasRungs = [
      categoryAlias && this.aliasRung(categoryAlias, "auto-category-fit"),
      ...tiers.map((tier) => this.aliasRung(tier, "auto-task-fit")),
    ].filter((rung) => !!rung)
    const fallbackRungs = [
      fallbackAlias && this.aliasRung(fallbackAlias, "auto-no-candidates-fallback"),
      ...fallbackEntries.map((entry): RoutingRung => ({
        entries: [entry],
        trustsUnknown: true,
        reasonCode: "auto-no-candidates-fallback",
      })),
    ].filter((rung) => !!rung)
    return [
      ...aliasRungs.map((rung) => this.autoOnly(rung)),
      {
        // Ranks every offered model, so it runs only when no tier could serve.
        get entries() {
          return (offered ??= listCandidates?.(difficulty.tier) ?? [])
        },
        trustsUnknown: false,
        reasonCode: "auto-task-fit",
        isCatalog: true,
      },
      ...fallbackRungs,
    ]
  }

  /**
   * The user's own pair. Policy, the breaker and sign-in do not apply to it. A
   * provider that is switched off or gone still refuses, and a caller that
   * states requirements learns when the model is known not to meet them.
   */
  private async planManual(
    { providerId, modelId }: { providerId: string; modelId: string },
    request: RoutingRequest
  ): Promise<PickedRung> {
    const entry = { providerId, modelId }
    const rung: RoutingRung = {
      entries: [entry],
      trustsUnknown: true,
      reasonCode: "manual-override",
    }
    const refuse = (reasonCode: RoutingReasonCode) =>
      new RoutingNoCandidatesError(`${providerId}:${modelId}`, [{ reasonCode, count: 1 }])
    if (this.deps.isProviderOffered?.(providerId) === false) throw refuse("provider-unavailable")
    if (this.missesCapability(entry, request, true)) throw refuse("capability-required")
    // The filters cannot take the pair away, but their notes (over budget) count.
    const { notes } = await this.runFilters(rung, [entry], request)
    return { rung, candidates: [entry], notes, rejected: [] }
  }

  /**
   * The first rung that can serve the request, over passes of falling
   * strictness.
   *
   * What the route would start on with every provider up decides who pays. When
   * that is a plan, a route that may not change the payer uses nothing but
   * plans, whatever its failures, a refused sign-in or a limit say.
   */
  private async pickRung(
    rungs: readonly RoutingRung[],
    passes: readonly ConstraintPass[],
    request: PlanRouteRequest,
    ranking: Ranking,
    { label, mayChangePayer }: { label: string; mayChangePayer: boolean }
  ): Promise<PickedRung> {
    let rejected: RoutingRejections = []
    let passedOver: PickedRung["passedOver"]
    /** Settled by the first place that has a model for the request. */
    let keepsPlan: boolean | undefined = mayChangePayer ? false : undefined
    const { sessionId } = request
    let pinned =
      sessionId && this.filterChain.includes("affinity")
        ? this.deps.getSessionDeployment?.(sessionId)
        : undefined
    const unpin = () => {
      this.deps.releaseSessionDeployment?.(sessionId!)
      pinned = undefined
    }
    const isPlan = (entry: ModelMappingEntry) => this.credentialOf(entry.providerId).plan
    for (const pass of passes) {
      const reasons = new Map<string, RoutingReasonCode>()
      // A tier its own price limit left empty keeps that limit for the catalog,
      // which stands in for it. The other tiers and the user's fallback have
      // limits of their own or none.
      let priceCeiling = Infinity
      for (const rung of rungs) {
        let usable: ModelMappingEntry[] = []
        /** The usable ones and the ones only an outage or a slow spell takes away. */
        const suited: ModelMappingEntry[] = []
        let pricedOut = false
        const { excluded } = ranking.policy.providerPreference ?? {}
        const limits: EntryLimits = {
          allowUnknown: pass.allowUnknown || rung.trustsUnknown,
          ignoreWindow: pass.ignoreWindow,
          isCatalog: rung.isCatalog,
          priceCeiling: rung.isCatalog ? priceCeiling : Infinity,
        }
        for (const entry of rung.entries) {
          if (rung.isCatalog && usable.length >= MAX_CATALOG_CANDIDATES) break
          const reason = this.rejectionOf(entry, request, excluded, limits)
          pricedOut ||= reason === "entry-condition" && this.isOverPrice(entry)
          if (!reason) {
            if (keepsPlan && !isPlan(entry)) {
              reasons.set(deploymentId(entry), "keeps-plan")
              continue
            }
            usable.push(entry)
            suited.push(entry)
          } else {
            reasons.set(deploymentId(entry), reason)
            const whenUp = { ...limits, ignoreOutage: true }
            if (!this.rejectionOf(entry, request, excluded, whenUp)) suited.push(entry)
          }
        }
        const spreads = spreadsRequests(rung.mapping)
        const isMixed = new Set(suited.map(isPlan)).size > 1
        /** What the route starts on with every provider up. More than one when the alias spreads its requests. */
        let firsts: readonly ModelMappingEntry[] = suited
        if (spreads) {
          const isWeighted = rung.mapping?.distribution === "weighted"
          const weighed = suited.filter(({ weight }) => !isWeighted || weight !== 0)
          if (weighed.length > 0) firsts = weighed
        } else if (isMixed || suited.length > usable.length) {
          const pin = pinned
          let first = pin && suited.find((entry) => matchesDeploymentPin(entry, pin))
          if (!first || (mayChangePayer && isMixed && !isPlan(first))) {
            const choice = await this.choiceOf(suited, ranking)
            // The key only stood in for the plan, so the conversation goes back.
            if (first && isPlan(choice)) unpin()
            if (!first || isPlan(choice)) first = choice
          }
          firsts = [first]
        }
        if (firsts.length > 0) keepsPlan ??= firsts.every(isPlan)
        let billed: ModelMappingEntry[] = []
        if (keepsPlan) {
          billed = usable.filter((entry) => !isPlan(entry))
          usable = usable.filter(isPlan)
          if (usable.length === 0) {
            for (const entry of billed) reasons.set(deploymentId(entry), "keeps-plan")
          }
        }
        // The affinity filter sees only what survives, so a pin on a deployment
        // that cannot run is let go here. A route that stays on its plan comes
        // back to the pinned one.
        const pin = pinned
        const held = pin && rung.entries.find((entry) => matchesDeploymentPin(entry, pin))
        const heldBy = held && reasons.get(deploymentId(held))
        if (held && heldBy && isOutage(heldBy) && !(keepsPlan && isPlan(held))) unpin()
        const first = spreads || firsts.length !== 1 ? undefined : firsts[0]
        const passOver = ({ providerId, modelId }: ModelMappingEntry, code: RoutingReasonCode) => {
          passedOver ??= { providerId, modelId, reasonCode: code }
        }
        if (first && !usable.includes(first)) passOver(first, reasons.get(deploymentId(first))!)
        if (usable.length > 0) {
          const ordered = rung.mapping ? distributeEntries(rung.mapping, usable) : usable
          const { candidates, notes } = await this.runFilters(
            rung,
            ordered,
            request,
            ranking.context.classification
          )
          if (candidates.length > 0) {
            if (first && usable.includes(first) && !candidates.includes(first)) {
              passOver(first, `filter:${notes?.prunedBy?.at(-1)}`)
            }
            return { rung, candidates, notes, rejected: countReasons(reasons), passedOver, billed }
          }
          for (const entry of usable) reasons.set(deploymentId(entry), "provider-unavailable")
        }
        if (pricedOut) priceCeiling = Math.min(priceCeiling, priceCeilingOf(rung.entries))
      }
      rejected = countReasons(reasons)
    }
    throw new RoutingNoCandidatesError(label, rejected, passedOver)
  }

  // ---- Constraints ----------------------------------------------------------

  /** Whether the entry's own price limit is what keeps it from running. */
  private isOverPrice(entry: ModelMappingEntry): boolean {
    return isOverPriceLimit(entry, this.deps.getPricing(entry.providerId, entry.modelId))
  }

  private missesCapability(
    { providerId, modelId }: ModelMappingEntry,
    { requirements }: RoutingRequest,
    allowUnknown: boolean
  ): boolean {
    const required = CAPABILITIES.filter((capability) => requirements?.[capability] === true)
    if (required.length === 0) return false
    const known = this.deps.getCapabilities?.(providerId, modelId)
    return required.some((capability) => (known?.[capability] ?? allowUnknown) === false)
  }

  private credentialOf(providerId: string): CredentialState {
    return this.deps.getCredential?.(providerId) ?? METERED
  }

  /** What keeps every request from the deployment for now. */
  private outageOf(entry: ModelMappingEntry): RoutingReasonCode | undefined {
    if (this.credentialOf(entry.providerId).refused) return "credential-refused"
    return this.breakerState(entry) === "open" ? "circuit-open" : undefined
  }

  /** Why an entry cannot serve the request, or undefined when it can. */
  private rejectionOf(
    entry: ModelMappingEntry,
    request: PlanRouteRequest,
    excludedProviders: readonly string[] | undefined,
    pass: EntryLimits
  ): RoutingReasonCode | undefined {
    const { providerId, modelId } = entry
    if (
      !isProviderAllowedByDataPolicy(
        providerId,
        request.dataPolicy,
        excludedProviders,
        this.deps.isLocalProvider
      )
    ) {
      return "data-policy"
    }
    if (
      !this.deps.isProviderAvailable(providerId) ||
      this.deps.isModelTurnedOff?.(providerId, modelId)
    ) {
      return "provider-unavailable"
    }
    const outage = pass.ignoreOutage ? undefined : this.outageOf(entry)
    if (outage) return outage

    const metrics = entryMetricsOf(entry, this.deps)
    if (pass.ignoreOutage) metrics.latencyMs = undefined
    if (
      !meetsEntryConditions(entry, metrics) ||
      (metrics.costPer1M !== undefined && metrics.costPer1M > (pass.priceCeiling ?? Infinity))
    ) {
      return "entry-condition"
    }

    if (this.missesCapability(entry, request, pass.allowUnknown)) return "capability-required"

    const requiredContext = request.estimatedInputTokens ?? 0
    if (requiredContext > 0 && !pass.ignoreWindow) {
      const window =
        this.deps.getContextWindow?.(providerId, modelId, windowOptions(pass)) ??
        this.deps.getCapabilities?.(providerId, modelId)?.contextTokens
      if (window !== undefined && window < requiredContext) return "context-window"
    }
    return request.refuses?.({ providerId, modelId })
  }

  private filterSpecialFallbacks(
    specialFallbacks: ModelMappingSpecialFallbacks | undefined,
    request: PlanRouteRequest,
    excludedProviders: readonly string[] | undefined
  ): ModelMappingSpecialFallbacks | undefined {
    const surviving = (entries: ModelMappingEntry[] | undefined) =>
      (entries ?? []).filter(
        (entry) => !this.rejectionOf(entry, request, excludedProviders, PASSES[1])
      )
    const contextWindowExceeded = surviving(specialFallbacks?.contextWindowExceeded)
    const contentPolicy = surviving(specialFallbacks?.contentPolicy)
    if (contextWindowExceeded.length === 0 && contentPolicy.length === 0) return undefined
    return {
      ...(contextWindowExceeded.length > 0 ? { contextWindowExceeded } : {}),
      ...(contentPolicy.length > 0 ? { contentPolicy } : {}),
    }
  }

  private get filterChain(): readonly string[] {
    return this.config.filterChain ?? DEFAULT_FILTER_CHAIN
  }

  /** Run the configured pre-call filters over one rung's survivors. */
  private async runFilters(
    rung: RoutingRung,
    candidates: readonly ModelMappingEntry[],
    request: RoutingRequest,
    classification?: RoutingPlan["classification"]
  ): Promise<{ candidates: ModelMappingEntry[]; notes?: FilterNotes }> {
    const chain = this.filterChain
      .map((id) => getDeploymentFilter(id))
      .filter((filter) => filter !== undefined)
    const filterRequest: FilterRequest = {
      alias: rung.mapping?.alias,
      estimatedInputTokens: request.estimatedInputTokens,
      sessionId: request.sessionId,
      classification,
      requirements: request.requirements,
      surface: request.surface,
    }
    return runFilterChain(
      chain,
      candidates,
      filterRequest,
      this.filterContext(rung),
      this.config.pluginTimeoutMs ?? 250
    )
  }

  // ---- Cost and preference ----------------------------------------------------

  private estimateCallCost(
    { providerId, modelId }: ModelMappingEntry,
    tokens: { input: number; output: number }
  ): number | undefined {
    if (this.deps.estimateCost) return this.deps.estimateCost(providerId, modelId, tokens)
    const price = this.deps.getPricing(providerId, modelId)
    return price === undefined ? undefined : (price * (tokens.input + tokens.output)) / 1e6
  }

  /**
   * The order the strategy picks from: preferred providers first, without what
   * is known to cost more than the cap. An unknown price stays. When every price
   * is known to be over, the cheapest leads, whatever the strategy or the
   * preferred providers say, and the plan tells so: a cap is no reason to fail
   * the send.
   */
  private rank(
    candidates: ModelMappingEntry[],
    { policy, estimate }: Ranking
  ): { candidates: ModelMappingEntry[]; exceeded: boolean } {
    const { maxCostPerRequestUsd: capUsd, providerPreference } = policy
    const under =
      capUsd === undefined
        ? candidates
        : candidates.filter((entry) => (estimate(entry) ?? 0) <= capUsd)
    if (under.length === 0) {
      return {
        candidates: [...candidates].sort((left, right) => estimate(left)! - estimate(right)!),
        exceeded: true,
      }
    }
    return {
      candidates: this.sortByPreference(under, providerPreference?.preferred),
      exceeded: false,
    }
  }

  /**
   * What the strategy picks with every provider up. The failures of a plan do
   * not count: they would let an outage move its requests to a key by degrees.
   */
  private async choiceOf(
    entries: ModelMappingEntry[],
    ranking: Ranking
  ): Promise<ModelMappingEntry> {
    const { candidates, exceeded } = this.rank(entries, ranking)
    if (exceeded) return candidates[0]
    const telemetry = this.telemetrySnapshot()
    const forgiven = (providerId: string, metrics: ProviderHealthMetrics | undefined) =>
      metrics && this.credentialOf(providerId).plan
        ? { ...metrics, successRate: 1, lastErrorAt: null }
        : metrics
    const { getHealthMetrics, getDeploymentHealth } = telemetry
    const { selected } = await this.applyStrategy(candidates, ranking, {
      ...telemetry,
      getHealthMetrics: (providerId) => forgiven(providerId, getHealthMetrics(providerId)),
      ...(getDeploymentHealth && {
        getDeploymentHealth: (key) =>
          forgiven(parseDeploymentKey(key)?.providerId ?? "", getDeploymentHealth(key)),
      }),
    })
    return selected
  }

  /** Preferred providers lead in their listed order; the rest keep theirs. */
  private sortByPreference(
    candidates: ModelMappingEntry[],
    preferred: readonly string[] | undefined
  ): ModelMappingEntry[] {
    if (!preferred?.length) return candidates
    const rank = (entry: ModelMappingEntry) => {
      const index = preferred.indexOf(entry.providerId)
      return index < 0 ? preferred.length : index
    }
    return [...candidates].sort((left, right) => rank(left) - rank(right))
  }

  // ---- Difficulty -------------------------------------------------------------

  /**
   * Deterministic score first, judge only in the ambiguous band.
   *
   * The ordering is the design. The deterministic pass ALWAYS runs and always
   * produces a usable tier, so the judge is never load-bearing: it is asked
   * only when the score sits within `uncertaintyBand` of a cut point, and any
   * failure — timeout, refusal, malformed answer — leaves the deterministic
   * tier exactly where it was. An unambiguous prompt pays nothing, which is
   * why the median request gains 0 ms from this layer existing.
   */
  private async resolveDifficulty(
    request: RoutingRequest,
    thresholds: { balanced: number; powerful: number }
  ): Promise<RoutingDifficultyOutcome> {
    const promptText = request.promptText ?? ""
    const { score, signals } = deterministicDifficulty({
      text: promptText,
      ...(request.taskHints ? { taskHints: request.taskHints } : {}),
      ...(request.requirements ? { requirements: request.requirements } : {}),
    })
    const deterministicTier = difficultyTier(score, thresholds)
    const base: RoutingDifficultyOutcome = {
      score,
      tier: deterministicTier,
      deterministicTier,
      signals,
      judgeUsed: false,
    }

    const judge = this.deps.judgeDifficulty
    if (!judge || request.judge?.enabled !== true) return base
    const band = request.judge.uncertaintyBand ?? 0.08
    if (!isAmbiguousDifficulty(score, thresholds, band)) return base

    const startedAt = this.deps.now?.() ?? Date.now()
    let verdict: { tier: RoutingDifficultyTier; confidence?: number } | null = null
    try {
      verdict = await judge({
        promptText,
        deterministicScore: score,
        deterministicTier,
        signalsOnly: signals satisfies RoutingDifficultySignals,
      })
    } catch {
      verdict = null
    }
    const judgeLatencyMs = (this.deps.now?.() ?? Date.now()) - startedAt

    return {
      ...base,
      judgeUsed: true,
      judgeLatencyMs,
      ...(verdict
        ? {
            tier: verdict.tier,
            judgeTier: verdict.tier,
            ...(verdict.confidence !== undefined ? { judgeConfidence: verdict.confidence } : {}),
            // The alias ladder is chosen from the SCORE, so a judge that moves
            // the tier has to move the score with it — otherwise the verdict
            // would be recorded and then ignored, which is worse than not
            // asking. Snapped to the midpoint of the chosen band.
            score: scoreForTier(verdict.tier, thresholds),
          }
        : {}),
    }
  }

  /** Deployment-level breaker when wired; provider-level otherwise. */
  private breakerState(entry: ModelMappingEntry): CircuitBreakerStateValue {
    const key = deploymentKeyOfEntry(entry)
    return key && this.deps.getDeploymentCircuitBreakerState
      ? this.deps.getDeploymentCircuitBreakerState(key)
      : this.deps.getCircuitBreakerState(entry.providerId)
  }

  /** The read-only environment every pre-call filter runs against. */
  private filterContext(rung: RoutingRung): FilterContext {
    const deps = this.deps
    return {
      telemetry: this.telemetrySnapshot(),
      getCircuitBreakerState: (entry) => this.breakerState(entry),
      isAvailable: (e) => deps.isProviderAvailable(e.providerId),
      getContextWindow:
        deps.getContextWindow &&
        ((providerId, modelId) => deps.getContextWindow!(providerId, modelId, windowOptions(rung))),
      getRate: deps.getRate,
      getDeploymentRate: deps.getDeploymentRate,
      getTodaySpend: deps.getTodaySpend,
      constraints: this.config.providerConstraints,
      getSessionDeployment: deps.getSessionDeployment,
      releaseSessionDeployment: deps.releaseSessionDeployment,
      now: deps.now ?? (() => Date.now()),
    }
  }

  /**
   * Let the configured strategy pick. An unknown, throwing, slow or invalid
   * selector falls back to the first entry, so a broken plugin strategy can
   * never stop a send.
   */
  private async applyStrategy(
    entries: ModelMappingEntry[],
    { strategy, context }: Ranking,
    telemetry = this.telemetrySnapshot()
  ): Promise<{
    selected: ModelMappingEntry
    reasonCode?: RoutingReasonCode
  }> {
    if (entries.length === 1) return { selected: entries[0] }
    const selector = getRoutingStrategy(strategy)
    if (!selector) return { selected: entries[0], reasonCode: "strategy-unavailable" }

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const selected = await Promise.race([
        Promise.resolve(
          selector.selectAsync
            ? selector.selectAsync(entries, telemetry, context)
            : selector.select(entries, telemetry, context)
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("routing-plugin-timeout")),
            this.config.pluginTimeoutMs ?? 250
          )
        }),
      ])
      const match =
        selected &&
        entries.find(
          (entry) => entry.providerId === selected.providerId && entry.modelId === selected.modelId
        )
      return match ? { selected: match } : { selected: entries[0], reasonCode: "plugin-error" }
    } catch (error) {
      return {
        selected: entries[0],
        reasonCode:
          error instanceof Error && error.message === "routing-plugin-timeout"
            ? "plugin-timeout"
            : "plugin-error",
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private toRouteCandidate(
    entry: ModelMappingEntry,
    reasonCodes: RoutingReasonCode[]
  ): RouteCandidate {
    return {
      ...entry,
      deploymentId: deploymentId(entry),
      reasonCodes: [...new Set(reasonCodes)],
    }
  }

  /** The read-only telemetry surface selectors score candidates with. */
  private telemetrySnapshot(): RoutingTelemetrySnapshot {
    return {
      getHealthMetrics: this.deps.getHealthMetrics,
      getPricing: this.deps.getPricing,
      getInFlight: this.deps.getInFlight ?? (() => 0),
      now: this.deps.now ?? (() => Date.now()),
      ...(this.deps.getDeploymentHealth
        ? { getDeploymentHealth: this.deps.getDeploymentHealth }
        : {}),
      ...(this.deps.getDeploymentInFlight
        ? { getDeploymentInFlight: this.deps.getDeploymentInFlight }
        : {}),
    }
  }
}

/**
 * Single hard data-policy check shared by primary routing, special fallback
 * chains, Auto no-candidate fallbacks, and auxiliary routing calls (e.g.
 * difficulty judge).
 */
export function isProviderAllowedByDataPolicy(
  providerId: string,
  dataPolicy?: RoutingRequest["dataPolicy"],
  policyExcludedProviders?: readonly string[],
  isLocalProvider?: (providerId: string) => boolean
): boolean {
  const allowed = dataPolicy?.allowedProviderIds
  if (allowed && !allowed.includes(providerId)) return false
  if (dataPolicy?.excludedProviderIds?.includes(providerId)) return false
  if (policyExcludedProviders?.includes(providerId)) return false
  if (dataPolicy?.locality === "local-only" && !isLocalProvider?.(providerId)) return false
  return true
}
