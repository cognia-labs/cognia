/**
 * Route a chat turn as a Router + Fusion direct run (ADR-0188).
 *
 * Two steps, because the facts a route needs arrive at two points of the send
 * pipeline:
 *
 * 1. `selectChatDeployment` — at the routing block, where the legacy planner
 *    ran. The requested selection is resolved by the app's own
 *    `ProviderRoutingEngine` (health, breakers, capabilities, data policy), with
 *    none of the silent fallbacks: no candidate is an explicit refusal, never a
 *    quiet switch to another tier or provider. Auto no longer climbs the
 *    difficulty ladder; the action router picks a direct action from the rule
 *    rows the user approved (none approved → `direct_baseline`), and the engine
 *    resolves that action's tier alias to a deployment.
 *
 * 2. `sealChatRoute` — at the end of the pipeline, once the provider, model
 *    and credential are final (a plugin can still change the model late).
 *    Only a turn of Cognia's own loop on a metered key is sealed: a plan's
 *    credential means quota, not a bill, and is left to the account
 *    (`unledgered`); a Claude Code turn never reaches the seal. The
 *    RouteDecision is recomputed for the deployment that will actually be
 *    called, the run cap and per-call output bound are fixed, and the turn is
 *    stamped for the sidecar and the renderer.
 *
 * Neither step writes anything: the run is created by `beginChatRun` right
 * before dispatch.
 *
 * An Auto turn is labelled by the rules classifier, or — with the opt-in LLM
 * classifier on (D18, B5) — by one ledgered classification call, which falls
 * back to the rules on any failure (ROUTE-03). The selection carries which
 * classifier labelled the turn and why, and the seal's RouteDecision records it.
 * The classification itself is booked as its own utility run; neither step here
 * writes it.
 */

import {
  buildClassifierInput,
  CLASSIFIER_INPUT_TOKEN_CAP,
  classifyWithRules,
  extractFeatures,
  intakeSnapshot,
  resolveDataClass,
  RULES_CLASSIFIER_VERSION,
  routeAction,
  usdToMicrousd,
  type ActionRouteResult,
  type CompiledFusionConfig,
  type ClassifierInput,
  type ClassifierLabels,
  type DataClass,
  type DeploymentHealth,
  type RouteDecision,
  type RouteRequest,
  type RoutingFeatures,
  type RoutingSnapshot,
  type RuleId,
  type RulesClassifierHints,
  type RuntimeEnvironment,
} from "@cognia/router-fusion"
import type { RouterFusionSettings } from "@cognia/router-fusion/settings/settings"
import {
  effectiveSurface,
  routerFusionAvailable,
  type RouterFusionSurface,
} from "@cognia/router-fusion/settings/switches"
import type {
  AppSettings,
  RouterFusionLedgerStamp,
  RouterFusionTurnStamp,
  SendOptions,
} from "@cognia/agent-config-types"
import {
  RoutingNoCandidatesError,
  type PlanRouteRequest,
  type RoutingEngineDeps,
} from "@cognia/provider-routing"
import { resolveProviderState } from "@cognia/provider-routing/provider-state"
import type {
  ModelRoutingSelection,
  RoutingPlan,
  RoutingReasonCode,
  RoutingRequest,
} from "@cognia/provider-types/auto-router"
import type { ModelPricing } from "@cognia/provider-types/provider"

import {
  classificationReasonCodes,
  type ClassificationOutcome,
  type RouteClassifier,
} from "../routing/llm-classifier"
import type { PreparedChatRoute } from "./chat-runs"
import {
  buildFusionConfig,
  buildFusionRegistry,
  deploymentIdOf,
  listFusionActions,
  type ChatLane,
  type DeploymentFacts,
  type DeploymentRef,
} from "./fusion-config"
import { runRolePromptsFor } from "../prompts/role-prompts"
import { underlyingProviderOf, type EngineLane } from "../engine/engine-lane"

export const CHAT_CLASSIFIER_TOKEN_CAP = CLASSIFIER_INPUT_TOKEN_CAP
/** The action a pinned model (manual or alias pick) runs under: its caps and limits apply. */
export const PINNED_CHAT_ACTION_ID = "direct_baseline"

export interface ChatRouteHost {
  settings: RouterFusionSettings
  engineDeps: Pick<
    RoutingEngineDeps,
    | "getCapabilities"
    | "getContextWindow"
    | "isLocalProvider"
    | "getCircuitBreakerState"
    | "getDeploymentCircuitBreakerState"
    | "isProviderAvailable"
    | "isProviderOffered"
  >
  planRoute: (request: PlanRouteRequest) => Promise<RoutingPlan>
  pricingOf: (providerId: string, modelId: string) => Partial<ModelPricing> | null
  /** Whether a plan is expected to pay this provider's turns on Cognia's own loop; the seal knows. */
  subscriptionCapable: (providerId: string) => boolean
  /** Aggregators cannot prove where restricted data ends up. */
  isAggregator: (providerId: string) => boolean
  /** Settings as they are NOW, for the live check at every reservation. */
  currentSettings: () => AppSettings | undefined
  environment: RuntimeEnvironment
  now: () => number
  newId: () => string
  /**
   * The surface this host routes for, when its creator says so. Chat's send
   * path sets `chat`; the Run API's host leaves it unset, so `routeRunRequest`
   * books its classification on `gatewayRuns`. `selectChatDeployment` routes
   * chat turns only and always books on `chat`.
   */
  surface?: RouterFusionSurface
  /**
   * INV-09: the turn this host routes already runs inside a fusion run, so the
   * action router must exclude every non-direct action with `FUSION_RECURSION`
   * (B5, D3). It rides the host rather than each route input because only the
   * entry point that built the host knows whether it has a fusion ancestor;
   * chat and the Run API leave it unset, which reads as "no ancestor".
   */
  hasFusionAncestor?: boolean
  /**
   * The opt-in LLM classifier, present only while the user has it on.
   * Absent, every request is labelled by the rules classifier, as before B5.
   */
  classify?: RouteClassifier
  /**
   * The session's last run that succeeded. A new run of the session keeps its
   * deployment per alias unless another is cheaper by more than the switch
   * margin (ROUTE-07). Absent, or answering nothing, every route starts fresh.
   */
  lastSessionRun?: (sessionId: string) => Promise<SessionRunDeployments | undefined>
  /**
   * The thread engine a run's roles run on (ADR-0268 R3): set by a route
   * started from a Claude Code or Codex thread, so each role alias resolves
   * to that engine first. Absent, every role is a provider deployment.
   */
  engineLane?: EngineLane
}

/** What a session's previous run pinned: its action and each role's deployment. */
export interface SessionRunDeployments {
  actionId: string
  roleDeployments: Record<string, string>
}

/**
 * The facts a route needs that do not involve the engine's own planning. A
 * utility call has already chosen its deployment, so it builds one of these
 * and reuses the helpers below without an engine
 * (`lib/router-fusion/calls/utility-route.ts`).
 */
export type RouteFactsHost = Omit<ChatRouteHost, "planRoute">

/** Which classifier labelled a routed request, as its RouteDecision records it. */
export interface RouteClassification {
  classifierVersion: string
  /** `classifier_source:*`, `classifier_fallback:*`, … (`classificationReasonCodes`). */
  reasonCodes: string[]
}

export function routeClassificationOf(outcome: ClassificationOutcome): RouteClassification {
  return {
    classifierVersion: outcome.classifierVersion,
    reasonCodes: classificationReasonCodes(outcome),
  }
}

/** A decision with the classification's reason codes added (no-op without one). */
export function withClassification(
  decision: RouteDecision,
  classification: RouteClassification | undefined
): RouteDecision {
  if (!classification) return decision
  return {
    ...decision,
    reason_codes: [...decision.reason_codes, ...classification.reasonCodes],
  }
}

export interface ChatSelectionInput {
  selection: ModelRoutingSelection
  /** The engine request the legacy block built; its selection is replaced per alias. */
  routingRequest: RoutingRequest
  promptText: string
  estimatedInputTokens: number
  hints: RulesClassifierHints
  workspaceId: string | null
  hasImages: boolean
  /** The turn's tools need a tool-capable model. */
  needsTools: boolean
}

export type ChatSelection =
  | {
      kind: "selected"
      providerId: string
      modelId: string
      /** The engine plan for the chosen deployment, for the routing indicator and telemetry. */
      plan: RoutingPlan
      actionId: string
      ruleId: RuleId | null
      features: RoutingFeatures
      /** Deployments each tier alias resolved to, in the engine's order. */
      aliasRefs: Record<string, DeploymentRef[]>
      dataClass: DataClass
      /** Selection facts carried into the seal. */
      selectionKind: ModelRoutingSelection["kind"]
      estimatedInputTokens: number
      hasImages: boolean
      needsTools: boolean
      /** Set when the LLM classifier was asked (Auto with the classifier on). */
      classification?: RouteClassification
    }
  | ChatRouteRefusal

export interface ChatRouteRefusal {
  kind: "refused"
  code: "ROUTE_NO_SOLUTION"
  /** Why nothing was eligible: engine aliases without candidates, action exclusions. */
  reasons: string[]
  decision: RouteDecision | null
}

// ── shared pieces ─────────────────────────────────────────────────────────────

export function dataClassFor(
  settings: RouterFusionSettings,
  workspaceId: string | null
): DataClass {
  // A workspace may only raise the default, never lower it.
  return resolveDataClass(settings, workspaceId ?? undefined)
}

/**
 * Trusted features for a chat turn. The conversation itself is how a chat asks
 * for missing information, so a chat turn never pauses for input: the model
 * asks in its reply. `missing_information` is therefore empty by construction.
 */
export function chatFeatures(promptText: string, hints: RulesClassifierHints): RoutingFeatures {
  const snapshot = intakeSnapshot(promptText)
  const input = buildClassifierInput(snapshot, CHAT_CLASSIFIER_TOKEN_CAP)
  return chatFeaturesFrom(snapshot, { labels: classifyWithRules(input.text, hints), input })
}

/** The same features from labels some classifier produced (the rules, or the model's). */
export function chatFeaturesFrom(
  snapshot: RoutingSnapshot,
  classified: { labels: ClassifierLabels; input: ClassifierInput }
): RoutingFeatures {
  const features = extractFeatures(snapshot, classified.labels, classified.input)
  return { ...features, missing_information: [] }
}

function healthOf(host: RouteFactsHost, ref: DeploymentRef): DeploymentHealth {
  const deps = host.engineDeps
  // An engine lane is as healthy as the provider behind it (ADR-0268 R3).
  const providerId = underlyingProviderOf(ref.providerId)
  if (!deps.isProviderAvailable(providerId)) return "unavailable"
  const deployment = deps.getDeploymentCircuitBreakerState?.(deploymentIdOf(ref))
  const provider = deps.getCircuitBreakerState(providerId)
  if (deployment === "open" || provider === "open") return "unavailable"
  if (deployment === "half-open" || provider === "half-open") return "degraded"
  return "healthy"
}

export function factsFor(
  host: RouteFactsHost,
  ref: DeploymentRef,
  billing: { subscription: boolean; lane: ChatLane },
  /** The user picked it by name, so a guessed window is not held against it. */
  named = false
): DeploymentFacts {
  const deps = host.engineDeps
  const capabilities = deps.getCapabilities?.(ref.providerId, ref.modelId)
  const local = deps.isLocalProvider?.(ref.providerId) ?? false
  return {
    ...(capabilities
      ? {
          capabilities: {
            ...(capabilities.tools !== undefined ? { tools: capabilities.tools } : {}),
            ...(capabilities.vision !== undefined ? { vision: capabilities.vision } : {}),
            ...(capabilities.structuredOutput !== undefined
              ? { structuredOutput: capabilities.structuredOutput }
              : {}),
            ...(capabilities.contextTokens !== undefined
              ? { contextTokens: capabilities.contextTokens }
              : {}),
          },
        }
      : {}),
    ...(deps.getContextWindow
      ? { contextWindow: deps.getContextWindow(ref.providerId, ref.modelId, { guess: !named }) }
      : {}),
    pricing: host.pricingOf(ref.providerId, ref.modelId),
    local,
    subscription: billing.subscription,
    lane: billing.lane,
    aggregator: host.isAggregator(ref.providerId),
  }
}

export function routeRequestFor(
  host: RouteFactsHost,
  input: {
    runId: string
    decisionId: string
    features: RoutingFeatures
    estimatedInputTokens: number
    hasImages: boolean
    dataClass: DataClass
    /** The deployments being chosen between, judged by their readiness and breakers. */
    refs: DeploymentRef[]
    /** The ones judged as if they were up. */
    assumedUp?: readonly DeploymentRef[]
    requestedActionId?: string
    solverOverride?: string
    routingPolicy?: RoutingRequest["dataPolicy"]
    /** The classifier that produced `features`; the rules classifier when unset. */
    classifierVersion?: string
  }
): RouteRequest {
  const { settings } = host
  const health: Record<string, DeploymentHealth> = {}
  for (const ref of input.refs) health[deploymentIdOf(ref)] = healthOf(host, ref)
  for (const ref of input.assumedUp ?? []) health[deploymentIdOf(ref)] = "healthy"
  return {
    runId: input.runId,
    decisionId: input.decisionId,
    createdAt: new Date(host.now()).toISOString(),
    requestedMode: input.requestedActionId ? "direct" : "auto",
    ...(input.requestedActionId ? { requestedActionId: input.requestedActionId } : {}),
    // Chat is a direct run in this release; fusion modes are chosen explicitly elsewhere.
    allowedModes: ["direct"],
    profile: "balanced",
    // A chat reply is not a delivered change; the agent's own tool edits are
    // reviewed by the permission system, not by an acceptance profile.
    deliversChange: false,
    budgetMode: settings.budgetMode,
    runAvailableMicrousd: Number.MAX_SAFE_INTEGER,
    deadlineRemainingMs: Number.MAX_SAFE_INTEGER,
    dataPolicy: {
      dataClass: input.dataClass,
      restrictedGrantProviderIds: [...settings.restrictedGrantProviderIds],
      ...(input.routingPolicy?.allowedProviderIds
        ? { allowedProviderIds: [...input.routingPolicy.allowedProviderIds] }
        : {}),
      ...(input.routingPolicy?.excludedProviderIds
        ? { excludedProviderIds: [...input.routingPolicy.excludedProviderIds] }
        : {}),
    },
    inputModalities: input.hasImages ? ["text", "image"] : ["text"],
    estimatedInputTokens: Math.max(1, input.estimatedInputTokens),
    features: input.features,
    classifierVersion: input.classifierVersion ?? RULES_CLASSIFIER_VERSION,
    approvedRuleRows: [...settings.approvedRuleRows],
    health,
    capabilities: {
      sandboxTier: null,
      acceptanceProfileAvailable: false,
      // A chat turn has no review call in this release: text_basic (schema only) is the one profile.
      verifierProfiles: ["text_basic"],
      webToolsAvailable: false,
    },
    hasFusionAncestor: host.hasFusionAncestor ?? false,
    ...(input.solverOverride ? { roleDeploymentOverrides: { solver: input.solverOverride } } : {}),
    unknownPriceCallReserveMicrousd: usdToMicrousd(settings.unknownPriceCallReserveUsd),
  }
}

/**
 * Why actions could not serve the turn. With `focus`, only that action's
 * reasons (every other action is excluded as "not requested", which says
 * nothing); without, every action a chat could run (modes chat does not allow
 * are not a reason).
 */
export function exclusionsOf(result: ActionRouteResult, focus?: string): string[] {
  return result.decision.candidates
    .filter((candidate) => !candidate.eligible)
    .filter((candidate) =>
      focus
        ? candidate.action_id === focus
        : !candidate.exclusion_reasons.includes("MODE_NOT_ALLOWED")
    )
    .flatMap((candidate) =>
      candidate.exclusion_reasons.map((reason) => `${candidate.action_id}:${reason}`)
    )
}

function refsOfPlan(plan: RoutingPlan): DeploymentRef[] {
  const seen = new Set<string>()
  const refs: DeploymentRef[] = []
  for (const candidate of plan.orderedCandidates) {
    const ref = { providerId: candidate.providerId, modelId: candidate.modelId }
    const id = deploymentIdOf(ref)
    if (seen.has(id)) continue
    seen.add(id)
    refs.push(ref)
  }
  return refs
}

/** The plan with `ref` promoted to the selected candidate (the action router may skip an unhealthy first pick). */
function planSelecting(plan: RoutingPlan, ref: DeploymentRef): RoutingPlan {
  const index = plan.orderedCandidates.findIndex(
    (candidate) => candidate.providerId === ref.providerId && candidate.modelId === ref.modelId
  )
  const { costCap: _softCap, overBudgetWarning: _warning, ...rest } = plan
  if (index <= 0) return rest
  const selected = plan.orderedCandidates[index]
  return {
    ...rest,
    selected,
    orderedCandidates: [selected, ...plan.orderedCandidates.filter((_, i) => i !== index)],
  }
}

/**
 * The conversation's size as an estimate counts it: at most what the roomiest of
 * these models takes beside its answer, since the runtime compacts a longer one.
 */
function compactedInputTokens(
  config: CompiledFusionConfig,
  refs: readonly DeploymentRef[],
  estimatedInputTokens: number
): number {
  const answer = Math.max(
    0,
    ...Object.values(config.actions).map((action) => action.extension.role_output_tokens)
  )
  const room = refs.map((ref) => {
    const deployment = config.deploymentsById[deploymentIdOf(ref)]
    return deployment ? deployment.contextLimit - Math.min(answer, deployment.maxOutputTokens) : 0
  })
  return Math.min(estimatedInputTokens, Math.max(0, ...room))
}

/** A refusal in the routing engine's words, for the list of models Auto skipped. */
function rejectionReasonOf({ reasons }: ChatRouteRefusal): RoutingReasonCode {
  const names = (code: string) => reasons.some((reason) => reason.endsWith(`:${code}`))
  if (names("RESTRICTED_NOT_GRANTED") || names("DATA_CLASS_NOT_ALLOWED")) return "data-policy"
  if (names("CONTEXT_TOO_SMALL")) return "context-window"
  return "budget-exceeded"
}

// ── 1. selection ─────────────────────────────────────────────────────────────

/**
 * Resolve the requested selection to one deployment without any silent
 * fallback. Engine errors other than "no candidates" propagate unchanged, as
 * they do on the ordinary path.
 */
export async function selectChatDeployment(
  host: ChatRouteHost,
  input: ChatSelectionInput
): Promise<ChatSelection> {
  const dataClass = dataClassFor(host.settings, input.workspaceId)
  // The soft per-request cap is replaced by the run cap: the engine
  // must not drop or reorder candidates by it.
  const baseRequest: RoutingRequest = {
    ...input.routingRequest,
    maxCostPerRequestUsd: Number.POSITIVE_INFINITY,
  }
  // Whether the turn can use tools is a runtime fact, not a label: a prompt that
  // mentions files does not make a tool-less turn need a tool-capable model.
  const withToolFact = (labelled: RoutingFeatures): RoutingFeatures =>
    input.needsTools ? labelled : { ...labelled, tool_need: "none" }
  const selectionFacts = {
    dataClass,
    selectionKind: input.selection.kind,
    estimatedInputTokens: input.estimatedInputTokens,
    hasImages: input.hasImages,
    needsTools: input.needsTools,
  }

  if (input.selection.kind !== "auto") {
    // A pinned model or alias is not chosen by labels: the rules label it for
    // the decision record, and no classification call is spent on it.
    const common = {
      features: withToolFact(chatFeatures(input.promptText, input.hints)),
      ...selectionFacts,
    }
    let plan: RoutingPlan
    try {
      plan = await host.planRoute({ ...baseRequest, selection: input.selection })
    } catch (error) {
      if (!(error instanceof RoutingNoCandidatesError) || error.keptPlan) throw error
      const target =
        input.selection.kind === "alias"
          ? `alias:${input.selection.alias}`
          : `${input.selection.providerId}::${input.selection.modelId}`
      return {
        kind: "refused",
        code: "ROUTE_NO_SOLUTION",
        reasons: [`NO_CANDIDATES:${target}`],
        decision: null,
      }
    }
    const ref = { providerId: plan.selected.providerId, modelId: plan.selected.modelId }
    return {
      kind: "selected",
      ...ref,
      plan: planSelecting(plan, ref),
      actionId: PINNED_CHAT_ACTION_ID,
      ruleId: "R1_explicit_action",
      aliasRefs: {},
      ...common,
    }
  }

  // Resolve every tier alias a direct action can use, then let the action
  // router choose among the actions the user's approved rule rows allow.
  const directAliases = new Set<string>()
  for (const action of listFusionActions(host.settings)) {
    if (action.mode !== "direct" || action.enabled === false) continue
    for (const alias of Object.values(action.roles)) directAliases.add(alias)
  }
  const aliasPlans: Record<string, RoutingPlan> = {}
  const aliasRefs: Record<string, DeploymentRef[]> = {}
  const reasons: string[] = []
  /** Tiers that stay on a plan that cannot answer, by the plan's deployment. */
  const keptPlans = new Map<string, { alias: string; error: RoutingNoCandidatesError }>()
  for (const alias of directAliases) {
    try {
      const plan = await host.planRoute({
        ...baseRequest,
        selection: { kind: "alias", alias, forAuto: true },
      })
      aliasPlans[alias] = plan
      aliasRefs[alias] = refsOfPlan(plan)
    } catch (error) {
      if (!(error instanceof RoutingNoCandidatesError)) throw error
      reasons.push(`NO_CANDIDATES:alias:${alias}`)
      if (error.keptPlan) keptPlans.set(deploymentIdOf(error.keptPlan), { alias, error })
    }
  }
  const refs = Object.values(aliasRefs).flat()
  // Without a tier there is no action to choose. Ordinary Auto also looks past
  // the tiers, so the turn runs its first model that this run may use.
  if (refs.length === 0) {
    const picked = {
      kind: "selected" as const,
      actionId: PINNED_CHAT_ACTION_ID,
      ruleId: null,
      aliasRefs: {},
      features: withToolFact(chatFeatures(input.promptText, input.hints)),
      ...selectionFacts,
    }
    // What a provider's models have in common decides, and compiling a route is
    // what costs: of a large catalog, only the distinct prices and sizes are routed.
    const verdicts = new Map<string, ChatRouteRefusal | null>()
    // Every reason that turned a model down, once for each provider it holds for.
    const causes = new Map<string, string>()
    const refusalOf = (ref: DeploymentRef): ChatRouteRefusal | null => {
      const facts = factsFor(host, ref, { subscription: false, lane: "ai-sdk" }, true)
      const key = JSON.stringify([ref.providerId, healthOf(host, ref), facts])
      let refusal = verdicts.get(key)
      if (refusal === undefined) {
        const route = routeToDeployment(host, picked, ref)
        // On a plan's quota no run cap applies, and only the seal knows the bill.
        const onPlan =
          host.subscriptionCapable(ref.providerId) &&
          !lacksRestrictedGrant(host, ref.providerId, dataClass)
        refusal = route.selected || onPlan ? null : route.refusal
        verdicts.set(key, refusal)
        for (const reason of refusal?.reasons ?? []) {
          // The cap is the action's, so its reason does not say whose price exceeds it.
          const named = reason.replace(
            /:(BUDGET_EXCEEDS_RUN_AVAILABLE)$/,
            `:solver:${deploymentIdOf(ref)}:$1`
          )
          const cause = named.replace(deploymentIdOf(ref), ref.providerId)
          if (!causes.has(cause)) causes.set(cause, named)
        }
      }
      return refusal
    }
    try {
      const plan = await host.planRoute({
        ...baseRequest,
        selection: { kind: "auto" },
        refuses: (ref) => {
          const refusal = refusalOf(ref)
          return refusal ? rejectionReasonOf(refusal) : undefined
        },
      })
      const ref = { providerId: plan.selected.providerId, modelId: plan.selected.modelId }
      return { ...picked, ...ref, plan: planSelecting(plan, ref) }
    } catch (error) {
      const refusal = [...verdicts.values()].find((entry) => entry !== null)
      if (!refusal || !(error instanceof RoutingNoCandidatesError)) throw error
      return { ...refusal, reasons: [...reasons, ...causes.values()] }
    }
  }
  // A tier that stays on its plan takes part, so that the turn it would have
  // answered is not billed to another tier's key.
  const kept = [...keptPlans.values()].map(({ alias, error }) => ({ alias, ref: error.keptPlan! }))
  const registry = buildFusionRegistry({
    deployments: [...refs, ...kept.map(({ ref }) => ref)],
    aliases: { ...aliasRefs, ...Object.fromEntries(kept.map(({ alias, ref }) => [alias, [ref]])) },
    // Billing is provisional here: a subscription-capable provider is assumed
    // to be on quota; the seal decides from the account actually used. A
    // direct chat run is always one of Cognia's own loop.
    factsOf: (ref) =>
      factsFor(host, ref, {
        subscription: host.subscriptionCapable(ref.providerId),
        lane: "ai-sdk",
      }),
  })
  const { config, omittedActions } = buildFusionConfig(host.settings, registry, host.environment, {
    rolePrompts: await runRolePromptsFor(host.settings),
  })
  const directIds = new Set(
    listFusionActions(host.settings)
      .filter((action) => action.mode === "direct")
      .map((action) => action.id)
  )
  // Only direct actions can serve a chat turn; the others' gaps are not a reason here.
  for (const omitted of omittedActions) {
    if (directIds.has(omitted.actionId)) reasons.push(`${omitted.actionId}:${omitted.reason}`)
  }
  // The opt-in LLM classifier never throws: a failure is the rules' labels and a reason.
  const snapshot = intakeSnapshot(input.promptText)
  const outcome: ClassificationOutcome | null = host.classify
    ? await host.classify({
        snapshot,
        hints: input.hints,
        surface: "chat",
        workspaceId: input.workspaceId,
      })
    : null
  const classification = outcome ? routeClassificationOf(outcome) : undefined
  const features = withToolFact(
    outcome ? chatFeaturesFrom(snapshot, outcome) : chatFeatures(input.promptText, input.hints)
  )
  const routeAt = (estimatedInputTokens: number) =>
    routeAction(
      config,
      routeRequestFor(host, {
        runId: host.newId(),
        decisionId: host.newId(),
        features,
        estimatedInputTokens,
        hasImages: input.hasImages,
        dataClass,
        refs,
        assumedUp: kept.map(({ ref }) => ref),
        routingPolicy: input.routingRequest.dataPolicy,
        ...(classification ? { classifierVersion: classification.classifierVersion } : {}),
      })
    )
  let result = routeAt(input.estimatedInputTokens)
  if (!result.selected) {
    // No model this turn may use holds the conversation: the baseline's gets it compacted.
    const baseline = config.actions[PINNED_CHAT_ACTION_ID]?.config.roles.solver
    const compacted = compactedInputTokens(
      config,
      (baseline && aliasRefs[baseline]) || refs,
      input.estimatedInputTokens
    )
    if (compacted < input.estimatedInputTokens) result = routeAt(compacted)
  }
  const decision = withClassification(result.decision, classification)
  const solverId = result.selected?.roles.solver
  const solver = solverId ? config.deploymentsById[solverId] : undefined
  if (!result.selected || !solver) {
    return {
      kind: "refused",
      code: "ROUTE_NO_SOLUTION",
      reasons: [...reasons, ...exclusionsOf(result)],
      decision,
    }
  }
  const ref = { providerId: solver.providerId, modelId: solver.modelRevision }
  const onKeptPlan = keptPlans.get(deploymentIdOf(ref))
  if (onKeptPlan && !refs.some((one) => deploymentIdOf(one) === deploymentIdOf(ref))) {
    throw onKeptPlan.error
  }
  const solverAlias = config.actions[result.selected.actionId].config.roles.solver
  const solverPlan = solverAlias ? aliasPlans[solverAlias] : undefined
  if (!solverPlan) {
    return {
      kind: "refused",
      code: "ROUTE_NO_SOLUTION",
      reasons: [...reasons, `SOLVER_ALIAS_UNRESOLVED:${solverAlias ?? "none"}`],
      decision,
    }
  }
  return {
    kind: "selected",
    ...ref,
    plan: planSelecting(solverPlan, ref),
    actionId: result.selected.actionId,
    ruleId: result.ruleId,
    aliasRefs,
    features,
    ...selectionFacts,
    ...(classification ? { classification } : {}),
  }
}

// ── 2. seal ──────────────────────────────────────────────────────────────────

export interface ChatSealInput {
  selection: Extract<ChatSelection, { kind: "selected" }>
  /** The provider and model the send will actually use (a late plugin patch included). */
  providerId: string
  modelId: string
  /** The credential the request will carry: who pays depends on nothing else. */
  credentials: SendOptions["providerCredentials"]
  sessionId: string
  /** The send's own output bound, when the user configured one. */
  maxOutputTokens: number | undefined
}

export type ChatSeal =
  | {
      kind: "stamped"
      stamp: RouterFusionTurnStamp
      ledger: RouterFusionLedgerStamp
      prepared: PreparedChatRoute
      /** The output bound every call of the turn is reserved for; pinned onto the send when unset. */
      maxOutputTokens: number
      decision: RouteDecision
    }
  /** A plan's quota: the account keeps its own retries and nothing is booked. */
  | { kind: "unledgered" }
  | ChatRouteRefusal

/** The route of a selection when its solver is `ref`, or why that is not feasible. */
function routeToDeployment(
  host: ChatRouteHost,
  selection: Omit<Extract<ChatSelection, { kind: "selected" }>, "providerId" | "modelId" | "plan">,
  ref: DeploymentRef
) {
  const deploymentId = deploymentIdOf(ref)
  const actions = listFusionActions(host.settings)
  const action = actions.find((candidate) => candidate.id === selection.actionId)
  const solverAlias = action?.roles.solver
  // The chosen action's solver tier resolves to this deployment for the run;
  // other tiers keep what the engine resolved so the snapshot stays complete.
  const aliases: Record<string, DeploymentRef[]> = { ...selection.aliasRefs }
  if (solverAlias) aliases[solverAlias] = [ref]
  const registry = buildFusionRegistry({
    deployments: [ref],
    aliases,
    // A model no tier named, picked by the user or found by ordinary Auto, is
    // taken at its word for what it did not declare.
    ...(Object.keys(selection.aliasRefs).length > 0 ? {} : { pinned: ref }),
    factsOf: (candidate, named) =>
      factsFor(
        host,
        candidate,
        {
          subscription:
            deploymentIdOf(candidate) === deploymentId
              ? false
              : host.subscriptionCapable(candidate.providerId),
          lane: "ai-sdk",
        },
        named
      ),
  })
  const { config, omittedActions } = buildFusionConfig(host.settings, registry, host.environment)
  const runId = host.newId()
  const result = routeAction(
    config,
    routeRequestFor(host, {
      runId,
      decisionId: host.newId(),
      features: selection.features,
      estimatedInputTokens: compactedInputTokens(config, [ref], selection.estimatedInputTokens),
      hasImages: selection.hasImages,
      dataClass: selection.dataClass,
      refs: [ref, ...Object.values(selection.aliasRefs).flat()],
      requestedActionId: selection.actionId,
      solverOverride: deploymentId,
      ...(selection.classification
        ? { classifierVersion: selection.classification.classifierVersion }
        : {}),
    })
  )
  const compiled = config.actions[selection.actionId]
  if (!result.selected || !compiled || result.selected.estimate === null) {
    return {
      selected: false as const,
      refusal: {
        kind: "refused",
        code: "ROUTE_NO_SOLUTION",
        reasons: [
          ...omittedActions
            .filter((omitted) => omitted.actionId === selection.actionId)
            .map((omitted) => `${omitted.actionId}:${omitted.reason}`),
          ...exclusionsOf(result, selection.actionId),
        ],
        decision: withClassification(result.decision, selection.classification),
      } satisfies ChatRouteRefusal,
    }
  }
  return {
    selected: true as const,
    runId,
    config,
    result,
    extension: compiled.extension,
    estimate: result.selected.estimate,
  }
}

/**
 * Fix the route for the deployment the send will call, with definitive billing,
 * and stamp the turn. A route that is not feasible for that deployment (its
 * reserve exceeds the run cap, its data class is not allowed, strict budget and
 * no audited price) is an explicit refusal.
 */
export function sealChatRoute(host: ChatRouteHost, input: ChatSealInput): ChatSeal {
  const { selection } = input
  const ref: DeploymentRef = { providerId: input.providerId, modelId: input.modelId }
  if (input.credentials?.plan) {
    // A plan has no price to check, but the data goes to the same place.
    if (!lacksRestrictedGrant(host, ref.providerId, selection.dataClass)) {
      return { kind: "unledgered" }
    }
    return {
      kind: "refused",
      code: "ROUTE_NO_SOLUTION",
      reasons: [`${selection.actionId}:solver:${deploymentIdOf(ref)}:RESTRICTED_NOT_GRANTED`],
      decision: null,
    }
  }
  const route = routeToDeployment(host, selection, ref)
  if (!route.selected) return route.refusal
  const { runId, config, result, extension, estimate } = route
  const deploymentId = deploymentIdOf(ref)
  const deployment = config.deploymentsById[deploymentId]
  const capMicrousd = extension.run_cap_microusd
  const maxOutputTokens =
    input.maxOutputTokens ?? Math.min(extension.role_output_tokens, deployment.maxOutputTokens)
  // The seal pins the action, so its own rule is always "explicit action"; the
  // rule that made the choice is the selection's (e.g. R6_baseline for Auto).
  const ruleId = selection.ruleId
  const decision: RouteDecision = {
    ...result.decision,
    reason_codes: [
      ...result.decision.reason_codes,
      `selection:${selection.selectionKind}`,
      ...(ruleId ? [`selected_by:${ruleId}`] : []),
      "billing:metered",
      ...(selection.classification?.reasonCodes ?? []),
    ],
  }
  const stamp: RouterFusionTurnStamp = {
    runId,
    decisionId: decision.decision_id,
    actionId: selection.actionId,
    mode: "direct",
    ruleId,
    deploymentId,
    providerId: ref.providerId,
    modelId: ref.modelId,
    budgetMode: host.settings.budgetMode,
    capMicrousd,
    reserveEstimateMicrousd: estimate.reserveMicrousd,
    priceKnown: estimate.priceKnown,
    acceptanceProfile: result.acceptanceProfile ?? "text_basic",
  }
  const ledger: RouterFusionLedgerStamp = {
    runId,
    transportAttempts: extension.limits.transport_attempts_per_call,
    deploymentId,
  }
  const dataClass = selection.dataClass
  const prepared: PreparedChatRoute = {
    stamp,
    ledger,
    decision,
    config,
    sessionId: input.sessionId,
    dataClass,
    maxModelCalls: extension.limits.max_model_calls,
    deadlineMs: extension.limits.deadline_ms,
    unknownPriceCallReserveMicrousd: usdToMicrousd(host.settings.unknownPriceCallReserveUsd),
    liveRefusal: (calledDeploymentId) => liveRefusalFor(host, calledDeploymentId, dataClass),
  }
  return { kind: "stamped", stamp, ledger, prepared, maxOutputTokens, decision }
}

/** Whether the user has this provider switched off, or removed it. */
export function isProviderOff(
  host: Pick<RouteFactsHost, "currentSettings">,
  providerId: string
): boolean {
  const state = resolveProviderState(providerId, host.currentSettings() ?? {}, () => "unknown")
  return state === "disabled" || state === "missing"
}

/**
 * Whether that happened after `host` was built. A provider that was off or not
 * saved yet when it was chosen (a connection test) is still what the user wants.
 */
export function wasProviderWithdrawn(host: RouteFactsHost, providerId: string): boolean {
  return host.engineDeps.isProviderOffered?.(providerId) === true && isProviderOff(host, providerId)
}

/** Whether restricted data may not go to this provider: it is not local and the user never granted it. */
function lacksRestrictedGrant(
  host: RouteFactsHost,
  providerId: string,
  dataClass: DataClass
): boolean {
  return (
    dataClass === "restricted" &&
    !(host.engineDeps.isLocalProvider?.(providerId) ?? false) &&
    !(host.currentSettings()?.routerFusion?.restrictedGrantProviderIds ?? []).includes(providerId)
  )
}

/**
 * What the settings of this moment withdraw from a call that was routed before:
 * Router + Fusion itself (or, for ordinary traffic, the surface), or a
 * restricted-data grant.
 */
export function withdrawnRefusalFor(
  host: RouteFactsHost,
  providerId: string,
  dataClass: DataClass,
  surface: RouterFusionSurface,
  explicit = false
): string | null {
  const settings = host.currentSettings()
  const switchedOn = explicit
    ? routerFusionAvailable(settings?.routerFusion)
    : effectiveSurface(settings?.routerFusion, surface)
  if (!settings || !switchedOn) return "ROUTER_FUSION_DISABLED"
  return lacksRestrictedGrant(host, providerId, dataClass) ? "RESTRICTED_NOT_GRANTED" : null
}

/**
 * AUTH-07, evaluated against the settings of this moment: what
 * {@link withdrawnRefusalFor} covers, and a provider that was switched off,
 * was removed or lost its sign-in since the route was made. A deployment id outside the app's
 * `provider::model` shape (never produced here) is refused as unknown.
 */
export function liveRefusalFor(
  host: RouteFactsHost,
  deploymentId: string,
  dataClass: DataClass,
  surface: RouterFusionSurface = "chat",
  /**
   * Explicit work a person asked for by name (a Cascade or Panel, an Agent or
   * workflow fusion action) needs Router + Fusion on, not the surface switch
   * that governs that surface's ordinary traffic.
   */
  explicit = false
): string | null {
  const separator = deploymentId.indexOf("::")
  if (separator <= 0) return "DEPLOYMENT_UNKNOWN"
  // An engine lane's content reaches the provider behind it: grants and
  // availability are that provider's (ADR-0268 R3).
  const providerId = underlyingProviderOf(deploymentId.slice(0, separator))
  const withdrawn = withdrawnRefusalFor(host, providerId, dataClass, surface, explicit)
  if (withdrawn) return withdrawn
  return host.engineDeps.isProviderAvailable(providerId) && !wasProviderWithdrawn(host, providerId)
    ? null
    : "PROVIDER_UNAVAILABLE"
}
