/**
 * Auto Router type definitions
 * Intelligent model selection based on task complexity and requirements
 */

import type { ProviderName } from "./provider"
import type {
  ModelMappingEntry,
  ModelMappingParameterDefaults,
  ModelMappingRetryPolicy,
  ModelMappingSpecialFallbacks,
} from "./model-mapping"
import type { FilterNotes } from "./deployment-filter"

// Routing mode - how the router decides which model to use

// Routing strategy - what to optimize for
export type RoutingStrategy =
  | "reliability" // Prefer statistically healthy deployments before cost/latency
  | "quality" // Always use the best model available
  | "cost" // Minimize cost while maintaining quality
  | "speed" // Prioritize fast response times
  | "balanced" // Balance between quality, cost, and speed
  | "adaptive" // Learn from user feedback
  | "least-busy" // Route to the deployment with the fewest in-flight turns
  | "difficulty" // RouteLLM-lite: strong/weak model by scored prompt difficulty

// Model tier for routing decisions
export type ModelTier = "fast" | "balanced" | "powerful" | "reasoning"

// Task complexity levels
export type TaskComplexity = "simple" | "moderate" | "complex" | "expert"

// Task categories for specialized routing
export type TaskCategory =
  | "general"
  | "coding"
  | "analysis"
  | "creative"
  | "research"
  | "conversation"
  | "math"
  | "translation"
  | "summarization"

/** Runtime list of every task category — for selects and exhaustive checks. */
export const TASK_CATEGORIES: readonly TaskCategory[] = [
  "general",
  "coding",
  "analysis",
  "creative",
  "research",
  "conversation",
  "math",
  "translation",
  "summarization",
]

export type RoutingSurface = "chat" | "gateway" | "workflow" | "agent"

export type ModelRoutingSelection =
  | {
      kind: "manual"
      providerId: string
      modelId: string
      deploymentId?: string
    }
  /** `forAuto`: Cognia asks for the alias, not the user, so models kept out of Auto do not count. */
  | { kind: "alias"; alias: string; forAuto?: boolean }
  | { kind: "auto" }

export interface RoutingCapabilityRequirements {
  tools?: boolean
  vision?: boolean
  audio?: boolean
  video?: boolean
  reasoning?: boolean
  structuredOutput?: boolean
  streaming?: boolean
}

export interface RoutingCandidateCapabilities {
  tools?: boolean
  vision?: boolean
  audio?: boolean
  video?: boolean
  reasoning?: boolean
  structuredOutput?: boolean
  streaming?: boolean
  contextTokens?: number
}

export interface RoutingDataPolicy {
  locality: "any" | "local-only"
  allowedProviderIds?: string[]
  excludedProviderIds?: string[]
}

export interface RoutingTaskHints {
  hasCode?: boolean
  attachmentKinds?: Array<"image" | "audio" | "video" | "document">
  category?: TaskCategory
  /**
   * How many turns deep the thread is. A long thread is a different task from
   * the same words typed cold: more context to hold, more prior constraints to
   * respect.
   */
  messageCount?: number
  /**
   * Tools the turn can reach. Already computed at the call site as a hard
   * capability filter; as a SIGNAL it says something else — a turn that can
   * act on the world is more consequential than one that can only answer.
   */
  toolCount?: number
  /**
   * Effort the user asked for. Someone who chose `high` or `max` has already
   * said "this one is hard"; treating that as a floor is respecting an answer
   * we asked for rather than re-deriving it from their wording.
   */
  requestedEffort?: "low" | "medium" | "high" | "xhigh" | "max"
}

/**
 * The deterministic signals behind a difficulty score.
 *
 * Emitted on the routing trace so a threshold can be tuned from evidence.
 * Every field is a bounded NUMBER — never prompt text, in line with the
 * calibration pipeline's rule that it can read decisions but never content.
 */
export interface RoutingDifficultySignals {
  /** Contribution from prompt length. */
  length: number
  /** Contribution from fenced or inline code. */
  code: number
  /** Contribution from reasoning/complexity keywords. */
  keywords: number
  /** Contribution from sentence/question structure. */
  structure: number
  /** Contribution from attachments and modality. */
  attachments: number
  /** Contribution from thread depth. */
  threadDepth: number
  /** Contribution from tool availability. */
  tools: number
  /** Floor imposed by an explicitly requested effort level, if any. */
  effortFloor: number
}

export type RoutingDifficultyTier = "fast" | "balanced" | "powerful"

/**
 * What the router concluded about difficulty, and how.
 *
 * `deterministicTier` is kept beside `tier` on purpose: when a judge moved the
 * decision, the pair is the whole record of the disagreement, and shadow-mode
 * calibration needs both to say whether consulting the judge was worth it.
 */
export interface RoutingDifficultyOutcome {
  score: number
  tier: RoutingDifficultyTier
  deterministicTier: RoutingDifficultyTier
  signals: RoutingDifficultySignals
  judgeUsed: boolean
  judgeTier?: RoutingDifficultyTier
  judgeConfidence?: number
  judgeLatencyMs?: number
}

export interface RoutingRequest {
  surface: RoutingSurface
  selection: ModelRoutingSelection
  /** Ordered low-to-high aliases used when Auto maps a local classification. */
  candidateAliases?: string[]
  promptText?: string
  estimatedInputTokens?: number
  requirements?: RoutingCapabilityRequirements
  dataPolicy?: RoutingDataPolicy
  taskHints?: RoutingTaskHints
  /**
   * Provider preference applied to `auto` and `alias` selections: `preferred`
   * providers are stable-sorted ahead of the rest before the strategy runs,
   * `excluded` providers join the hard-constraint exclusion set.
   */
  providerPreference?: { preferred?: string[]; excluded?: string[] }
  /**
   * Soft per-request cost ceiling in USD. Candidates whose estimated cost
   * exceeds the cap are dropped; if that empties the list, the original list
   * survives sorted by estimate and the plan reports `costCap.exceeded`.
   */
  maxCostPerRequestUsd?: number
  /**
   * Task-category → alias overrides for the `auto` selection: when the local
   * classifier's category has a configured, enabled alias, Auto routes through
   * it instead of the difficulty tier ladder.
   */
  categoryAliases?: Partial<Record<TaskCategory, string>>
  /** Difficulty cut points used to choose the configured Auto alias tier. */
  thresholds?: { balanced: number; powerful: number }
  sessionId?: string
  strategy?: RoutingStrategy | (string & {})
  /**
   * What an `auto` selection falls back to when neither its tiers nor any
   * offered model can serve the request: a tier alias, then these pairs in
   * order. The same constraints apply to them.
   */
  autoFallback?: { alias?: string; entries?: ModelMappingEntry[] }
  /**
   * Second-opinion layer for the ambiguous middle.
   *
   * The deterministic score ALWAYS runs; the judge is consulted only when the
   * score lands within `uncertaintyBand` of a tier boundary. That is what keeps
   * the always-on path free: an unambiguous prompt never pays for it, so the
   * median request gains 0 ms.
   */
  judge?: {
    enabled?: boolean
    /** Half-width around a threshold inside which the judge is consulted. */
    uncertaintyBand?: number
  }
}

export type RoutingReasonCode =
  | "manual-override"
  | "alias-match"
  | "auto-task-fit"
  | "affinity-pin"
  | "reliability-first"
  | "capability-required"
  | "context-window"
  /** Over the price or latency limit of its alias entry. */
  | "entry-condition"
  | "data-policy"
  | "provider-unavailable"
  | "circuit-open"
  /** The provider refused this key or sign-in, and it has not changed since. */
  | "credential-refused"
  /** Billed to a key, while the first choice is on a plan that is only held up. */
  | "keeps-plan"
  | "rate-limited"
  | "budget-exceeded"
  | "plugin-timeout"
  | "plugin-error"
  | "strategy-unavailable"
  | "cold-start"
  | "fallback-transient"
  | "fallback-context"
  | "fallback-content-policy"
  | "committed-no-replay"
  // Difficulty judge (ADR-0043). `agreed` when it confirmed the
  // deterministic tier, `overrode` when it moved it, `unavailable` when it was
  // consulted and returned nothing (timeout, PII gate, malformed output) — in
  // which case the deterministic tier stands, unchanged.
  | "judge-agreed"
  | "judge-overrode"
  | "judge-unavailable"
  // Auto policy (ADR-0043): a configured task-category alias beat the
  // difficulty tier ladder; a configured provider preference ordered the
  // candidates; the per-request cost cap could not be satisfied so the plan
  // proceeded over-cap rather than dead-ending the send.
  | "auto-category-fit"
  | "provider-preference"
  | "cost-cap-exceeded"
  | "auto-no-candidates-fallback"
  | `plugin:${string}:${string}`
  | `filter:${string}`

export interface RouteCandidate extends ModelMappingEntry {
  deploymentId: string
  reasonCodes: RoutingReasonCode[]
}

export interface RoutingPlan {
  decisionId: string
  surface: RoutingSurface
  /** What was asked for, never rewritten to what was found. */
  requested: ModelRoutingSelection
  /** The alias whose entries were used, when an alias served the request. */
  resolvedAlias?: string
  strategy: RoutingStrategy | (string & {})
  selected: RouteCandidate
  /** Primary is always index 0; remaining entries are attempted in order. */
  orderedCandidates: RouteCandidate[]
  reasonCodes: RoutingReasonCode[]
  rejected: Array<{ reasonCode: RoutingReasonCode; count: number }>
  /** The first choice, when nothing but an outage or a refused credential kept the request from it. */
  passedOver?: {
    providerId: string
    modelId: string
    reasonCode: RoutingReasonCode
    /** A plan would have paid for it, and a metered key pays for the one used instead. */
    startsBilling?: true
  }
  /**
   * The user wrote this list of models and asked for it by name, so the turn may
   * move from a plan to a metered key. Auto and Cognia's own tiers never do.
   */
  mayChangePayer?: true
  classification?: TaskClassification
  parameterDefaults?: ModelMappingParameterDefaults
  specialFallbacks?: ModelMappingSpecialFallbacks
  retryPolicy?: ModelMappingRetryPolicy
  overBudgetWarning?: { providerId: string; spend: number; budget: number }
  filterNotes?: FilterNotes
  /** Present for `auto` selections; absent when the caller pinned a model. */
  difficulty?: RoutingDifficultyOutcome
  /**
   * Per-request cost cap outcome. Present only when a cap was configured;
   * `estimatedUsd` is the selected candidate's estimate, absent when pricing
   * is unknown. `exceeded` means every candidate was over cap and the plan
   * proceeded anyway (the cap is advisory, never a dead end).
   */
  costCap?: { capUsd: number; estimatedUsd?: number; exceeded: boolean }
  replayPolicy: "pre-commit-only"
  createdAt: number
}

/** Legacy strong/weak difficulty policy normalized into the unified router. */
export interface DifficultyRoutingSettings {
  enabled: boolean
  weakModel?: { providerId: string; modelId: string }
  strongModel?: { providerId: string; modelId: string }
  threshold: number
}

export const DEFAULT_DIFFICULTY_ROUTING: DifficultyRoutingSettings = {
  enabled: false,
  threshold: 0.5,
}

// Task classification result
export interface TaskClassification {
  /** Bounded local heuristic score used for transparent workload calibration. */
  difficultyScore?: number
  complexity: TaskComplexity
  category: TaskCategory
  requiresReasoning: boolean
  requiresTools: boolean
  requiresVision: boolean
  requiresCreativity: boolean
  requiresCoding: boolean
  requiresLongContext: boolean
  estimatedInputTokens: number
  estimatedOutputTokens: number
  confidence: number // 0-1, how confident the classifier is
}

// Router model configuration for LLM-based routing
export interface RouterModelConfig {
  provider: ProviderName
  model: string
  priority: number // Lower = higher priority
}

// Auto router settings stored in settings store
export interface AutoRouterSettings {
  // Enable/disable auto routing
  enabled: boolean

  // Routing strategy
  strategy: RoutingStrategy

  // Show routing decisions in UI
  showRoutingIndicator: boolean

  // Preferred providers (priority order)
  preferredProviders: ProviderName[]

  // Excluded providers (never use)
  excludedProviders: ProviderName[]

  // Cost limit per request (in USD cents)
  maxCostPerRequest?: number

  // Router model for LLM-based routing
  routerModel?: RouterModelConfig

  // Cache routing decisions
  enableCache: boolean
  cacheTTL: number // seconds

  /**
   * Optional alias retried once when Auto finds no viable candidate. Absent
   * (the default) means no tier retry: Auto falls straight to
   * `fallbackProvider`, then the app default. The field was dormant until
   * Phase 12, and a tier retry only runs after the ladder already failed, so
   * an implied ladder alias adds nothing by default.
   */
  fallbackTier?: ModelTier
  fallbackProvider?: ProviderName

  /** Selection used for sessions without an explicit provider/model. */
  defaultSelection: "manual" | "auto"
  /** Enforceable provider locality and allow/deny policy. */
  dataPolicy: RoutingDataPolicy
  /** Alias tiers used by the local classifier, ordered low to high. */
  candidateAliases: string[]
  /**
   * When the local classifier's category has a configured, enabled alias,
   * Auto routes through it instead of the difficulty tier ladder.
   */
  categoryAliases?: Partial<Record<TaskCategory, string>>
  /** Difficulty cut points for the alias tiers. */
  thresholds: { balanced: number; powerful: number }
  /**
   * Second-opinion difficulty judge (ADR-0043).
   *
   * An opt-in INSIDE an already-opted-in feature: `enabled` here does nothing
   * unless `autoRouting.enabled` is also on, so turning routing on never
   * silently starts spending model calls on classification. Default off.
   */
  judge?: {
    enabled: boolean
    /** Half-width around a tier cut point inside which the judge is consulted. */
    uncertaintyBand?: number
    /** Hard ceiling on the judge's round trip; the deterministic tier stands on expiry. */
    timeoutMs?: number
  }
}

/** Settings-store spelling retained as an alias to the canonical type. */
export type AutoRoutingSettings = AutoRouterSettings

// Default auto router settings
export const DEFAULT_AUTO_ROUTER_SETTINGS: AutoRouterSettings = {
  enabled: false,
  strategy: "reliability",
  showRoutingIndicator: true,
  preferredProviders: [],
  excludedProviders: [],
  maxCostPerRequest: undefined,
  routerModel: undefined,
  enableCache: true,
  cacheTTL: 300, // 5 minutes
  fallbackTier: undefined,
  fallbackProvider: undefined,
  defaultSelection: "manual",
  dataPolicy: { locality: "any" },
  candidateAliases: ["fast", "balanced", "powerful"],
  categoryAliases: {},
  thresholds: { balanced: 0.34, powerful: 0.67 },
  // Off by default: turning Auto on never starts spending model calls on
  // classification by itself.
  judge: { enabled: false, uncertaintyBand: 0.08, timeoutMs: 400 },
}

export const DEFAULT_AUTO_ROUTING = DEFAULT_AUTO_ROUTER_SETTINGS
