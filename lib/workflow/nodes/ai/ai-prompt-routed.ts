/**
 * Routed execution path for `ai.prompt` (`mode: "routed"`).
 *
 * Instead of a hardcoded provider+model+apiKey, the node asks the ADR-0043
 * provider-routing engine for its candidates and lets the shared attempt runner
 * (`lib/ai/routing/run-attempts.ts`) walk them: the same switch, retry rules,
 * data policy and provider telemetry as every other routed surface.
 *
 * All collaborators are injectable for tests; `defaultRoutedPromptDeps()`
 * wires the production ones lazily.
 *
 * Every attempt is ledgered (ADR-0188): the production `makeClient` wraps
 * each candidate's client with `ledgerUtilityCalls`, so each attempt — the
 * primary and every fallback — is its own reservation, sent with no hidden SDK
 * retries and settled from its own usage. The caller names the surface (e.g.
 * `agentsWorkflows` for a workflow node or Agent feature). Off — the default —
 * the client is returned as it was built. A candidate the ledger refuses for
 * itself (its data class, its price) is passed over like one with no key; a
 * spent budget ends the prompt.
 */

import { countStepTokens, type StepUsageTokens } from "@/lib/workflow/runs/step-cost"
import type { LlmClient, LlmConfig } from "@/lib/twin/distill/llm"
import type { CostTokens } from "@/lib/usage/pricing"
import { RoutingNoCandidatesError } from "@cognia/provider-routing/provider-routing-engine"
import type { RoutingAttemptPolicy } from "@cognia/provider-routing/routing-attempt-controller"
import type {
  RouteCandidate,
  RoutingPlan,
  RoutingSurface,
} from "@cognia/provider-types/auto-router"
import type { RouterFusionSurface } from "@cognia/router-fusion/settings/switches"
import type { UtilityRunOrigin } from "@/lib/router-fusion/gate/utility-ledger"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import { runRoutedAttempts } from "@/lib/ai/routing/run-attempts"
import { budgetedLlmClient } from "@/lib/execution/run-budget-rail"

type Deployment = Pick<RouteCandidate, "providerId" | "modelId">

export type RoutingSelection = RoutingPlan

export interface RoutedPromptDeps {
  /** Pick primary + fallback chain for the alias/prompt. Null = no route. */
  selectRoute: (input: {
    modelAlias?: string
    promptText: string
    estimatedInputTokens?: number
  }) => Promise<RoutingSelection | null>
  /** Null when the provider has no key here, or only the sidecar speaks its protocol. */
  resolveConfig: (deployment: Deployment) => LlmConfig | null
  /**
   * Build the client for one attempt. `deployment` is the app's own provider
   * id and model, which is what the ledger prices and polices.
   */
  makeClient: (config: LlmConfig, deployment: Deployment) => LlmClient
  /** `undefined` when the model has no known price. */
  estimateCostUsd: (deployment: Deployment, usage: CostTokens) => number | undefined
  policy: (plan: RoutingPlan) => RoutingAttemptPolicy
}

export interface RoutedPromptInput {
  modelAlias?: string
  userPrompt: string
  systemPrompt?: string
  temperature?: number
  /** Live token deltas (A3 streaming); forwarded when the client can stream. */
  onDelta?: (delta: string) => void
  /**
   * Aborts the call in flight and ends the fallback chain: a stopped caller
   * wants no answer from the next provider either, and an abort is not a
   * provider failure the health metrics should learn from.
   */
  signal?: AbortSignal
  log: (level: "info" | "warn", message: string) => void
  /** What an attempt spent without answering: its reply broke off midway. */
  onUnanswered?: (spent: RoutedPromptSpend) => void
}

/** What one attempt spent, and on which model. */
export interface RoutedPromptSpend {
  provider: string
  model: string
  usage: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
  }
  costUsd?: number
  /**
   * The part of `usage` Router + Fusion booked as its own rows (ledgered
   * attempts). A caller writing its own usage row books only the rest.
   */
  ledgerBookedUsage?: StepUsageTokens
}

export interface RoutedPromptOutput extends RoutedPromptSpend {
  completion: string
  /** Providers attempted (in order) before one succeeded. */
  attempts: number
  routingReason: string
}

/** Who a routed prompt's ledgered attempts belong to (ADR-0188). */
export interface RoutedPromptLedger {
  surface: Extract<RouterFusionSurface, "utilityLedger" | "agentsWorkflows">
  origin: UtilityRunOrigin
  /** Stable id of the feature, e.g. `workflow:<stepId>` or `agent-team-auto:single-send`. */
  featureId: string
  /** Workspace whose data the prompt carries, for the data-class policy. */
  workspaceId: string | null
}

/**
 * The ledger binding every workflow AI node uses: its calls are Agent/workflow
 * work (`agentsWorkflows`), booked per step, in the workflow's own workspace —
 * the same binding `ai.prompt`'s explicit mode gives its client.
 */
export function workflowNodeLedger(
  ctx: Pick<StepExecutionContext, "stepId" | "projectId">
): RoutedPromptLedger & { origin: "workflow" } {
  return {
    surface: "agentsWorkflows",
    origin: "workflow",
    featureId: `workflow:${ctx.stepId}`,
    workspaceId: ctx.projectId ?? null,
  }
}

export interface DefaultRoutedPromptDepsOptions {
  /** The ADR-0043 routing surface the plans are made for. Defaults to `workflow`. */
  routingSurface?: RoutingSurface
  ledger: RoutedPromptLedger
  /** The run whose tree budget each attempt reserves from (ADR-0243). */
  executionRunId?: string
}

/** Build the production deps. Imported lazily so tests never touch stores. */
export async function defaultRoutedPromptDeps(
  options: DefaultRoutedPromptDepsOptions
): Promise<RoutedPromptDeps> {
  const surface = options.routingSurface ?? "workflow"
  const [{ getSettings }, { buildRoutingEngine }, { createLlmClient }, { ledgerUtilityCalls }] =
    await Promise.all([
      import("@/lib/db/settings"),
      import("@cognia/provider-routing/build-preview-engine"),
      import("@/lib/twin/distill/llm"),
      import("@/lib/router-fusion/gate/utility-ledger"),
    ])
  const settings = await getSettings()
  const { credentialState } = await import("@/lib/ai/routing/provider-credential")
  // This node calls its models itself, with a key, and never through Claude Code.
  const engine = buildRoutingEngine(settings, {
    overrides: { getCredential: (id) => credentialState(settings, id, { engine: "ai-sdk" }) },
  })
  const { resolveDeploymentLlmConfig } = await import("@/lib/ai/renderer-llm-client")
  const { costFromTokensUsd, resolveModelPricingUsd } = await import("@/lib/usage/pricing")
  const { routingAttemptPolicy } = await import("@/lib/ai/routing/attempt-policy")
  const { routingPolicy } = await import("@/lib/ai/routing/routing-policy")

  return {
    selectRoute: async ({ modelAlias, promptText, estimatedInputTokens }) => {
      let result
      try {
        result = await engine.planRoute({
          surface,
          selection: modelAlias ? { kind: "alias", alias: modelAlias } : { kind: "auto" },
          promptText,
          estimatedInputTokens,
          taskHints: {
            // A routed prompt node is a single-turn, tool-less completion —
            // 0/1 are honest signals here, not omissions.
            hasCode: /```/.test(promptText ?? ""),
            toolCount: 0,
            messageCount: 1,
          },
          ...routingPolicy(settings),
        })
      } catch (error) {
        // Nothing may serve it now, and the error says why.
        if (error instanceof RoutingNoCandidatesError) {
          throw nonRetryable(`ai.prompt (routed): ${error.message}`)
        }
        return null
      }
      if (!result) return null
      return result
    },
    resolveConfig: ({ providerId, modelId }) =>
      resolveDeploymentLlmConfig(settings, providerId, modelId, "workflow-ai-prompt"),
    // One ledgered client per attempt: each attempt is its own reservation.
    // `settings` is the row this function just read, on either host.
    makeClient: (config, deployment) => {
      // The run-tree hold sits inside, so a refused call never reserves.
      const client = createLlmClient(config)
      return ledgerUtilityCalls(
        options.executionRunId
          ? budgetedLlmClient(client, options.executionRunId, deployment)
          : client,
        {
          binding: {
            ...options.ledger,
            providerId: deployment.providerId,
            modelId: deployment.modelId,
          },
          settings,
        }
      )
    },
    estimateCostUsd: ({ providerId, modelId }, usage) => {
      const pricing = resolveModelPricingUsd(providerId, modelId, { settings })
      return pricing ? costFromTokensUsd(usage, pricing) : undefined
    },
    policy: (plan) => routingAttemptPolicy({ settings, plan, engine: "ai-sdk" }),
  }
}

/**
 * Execute one routed prompt. Throws (with a provider-by-provider summary)
 * only when every resolvable entry in the chain failed — there is no stub
 * fallback on this path.
 */
export async function runRoutedPrompt(
  input: RoutedPromptInput,
  deps: RoutedPromptDeps
): Promise<RoutedPromptOutput> {
  const { estimateCJKTokenCount } = await import("@cognia/rag/cjk-tokenizer")
  const promptText = input.userPrompt
  const route = await deps.selectRoute({
    modelAlias: input.modelAlias,
    promptText,
    estimatedInputTokens: promptText ? estimateCJKTokenCount(promptText) : undefined,
  })
  if (!route) {
    throw nonRetryable(
      `ai.prompt (routed): no provider route found` +
        (input.modelAlias
          ? ` for model alias "${input.modelAlias}". Define a model mapping for it in Settings → Routing.`
          : `. Set a model alias on the node or configure a default routing mapping.`)
    )
  }

  const skipped: string[] = []
  const errors: string[] = []
  let attempts = 0
  const reportSkipped = () => {
    if (skipped.length > 0) {
      input.log("warn", `ai.prompt (routed): skipped ${skipped.join(", ")}`)
    }
  }

  /** What the attempt's own client measured, priced where a price is known. */
  const spentBy = (client: LlmClient, { providerId, modelId }: Deployment) => {
    const usage = client.getUsageSnapshot?.() ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    }
    const cost: CostTokens = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadTokens ?? 0,
      cacheCreationInputTokens: usage.cacheCreationTokens ?? 0,
    }
    let costUsd: number | undefined
    try {
      costUsd = deps.estimateCostUsd({ providerId, modelId }, cost)
    } catch {
      // The provider has been paid. Local pricing cannot undo that.
      console.warn("ai.prompt: pricing unavailable for the request")
    }
    const booked = client.getLedgerBookedUsage?.()
    const spend: RoutedPromptSpend = {
      provider: providerId,
      model: modelId,
      usage,
      costUsd,
      ...(booked &&
      booked.totalTokens + (booked.cacheReadTokens ?? 0) + (booked.cacheCreationTokens ?? 0) > 0
        ? { ledgerBookedUsage: booked }
        : {}),
    }
    return { spend, cost }
  }

  let answered: { completion: string; spend: RoutedPromptSpend; cost: CostTokens }
  try {
    answered = await runRoutedAttempts({
      plan: route,
      policy: deps.policy(route),
      signal: input.signal,
      record: {
        surface: "workflow",
        attemptKey: `ai-prompt:${globalThis.crypto.randomUUID()}`,
        usageOf: ({ cost }) => cost,
      },
      onFailure: ({ providerId, modelId }, failure) => {
        if (failure.kind === "provider") {
          attempts += 1
          errors.push(`${providerId}:${modelId} → ${failure.message}`)
          input.log("warn", `ai.prompt (routed): ${providerId} failed: ${failure.message}`)
        } else if (failure.kind === "unsent") {
          skipped.push(`${providerId} (${failure.message})`)
        }
      },
      attempt: async ({ providerId, modelId }, { commit, signsInWith }) => {
        input.signal?.throwIfAborted()
        const deployment = { providerId, modelId }
        const config = deps.resolveConfig(deployment)
        if (!config) {
          throw new ProviderResolutionError({
            providerId,
            code: "missing_credential",
            nextAction: "add_api_key",
            reason: "no usable credentials",
          })
        }
        signsInWith({ key: config.apiKey })
        const client = deps.makeClient(
          {
            ...config,
            defaultTemperature: input.temperature ?? route.parameterDefaults?.temperature,
            defaultMaxTokens: route.parameterDefaults?.maxTokens,
          },
          deployment
        )
        try {
          const completion = await complete(client, input, () => commit("text-delta"))
          return { completion, ...spentBy(client, deployment) }
        } catch (error) {
          const { spend } = spentBy(client, deployment)
          if (countStepTokens(spend.usage) > 0) input.onUnanswered?.(spend)
          throw error
        }
      },
    })
  } catch (error) {
    if (input.signal?.aborted) throw input.signal.reason ?? error
    reportSkipped()
    if (errors.length > 0) {
      throw new Error(`ai.prompt (routed): all providers failed.\n${errors.join("\n")}`, {
        cause: error,
      })
    }
    // Nothing was sent. Asking again gets the same answer.
    if (!(error instanceof ProviderResolutionError)) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        retryable: false,
      })
    }
    throw nonRetryable(
      `ai.prompt (routed): no usable provider in the chain ` +
        `[${route.orderedCandidates.map((candidate) => candidate.providerId).join(" → ")}]. ` +
        `Configure API keys in Settings → Providers.`
    )
  }

  // The provider has answered. Local diagnostics cannot undo that.
  try {
    reportSkipped()
  } catch {
    console.warn("ai.prompt: failed to report the completed request")
  }
  return {
    ...answered.spend,
    completion: answered.completion,
    attempts: attempts + 1,
    routingReason: route.reasonCodes.join(", "),
  }
}

/** Stream when both sides support it; fall back to one-shot complete(). */
async function complete(
  client: LlmClient,
  input: RoutedPromptInput,
  onCommit: () => void
): Promise<string> {
  const options = {
    system: input.systemPrompt,
    temperature: input.temperature,
    ...(input.signal ? { abortSignal: input.signal } : {}),
  }
  if (input.onDelta && client.stream) {
    let full = ""
    for await (const delta of client.stream(input.userPrompt, options)) {
      input.signal?.throwIfAborted()
      onCommit()
      full += delta
      input.onDelta(delta)
    }
    return full
  }
  return client.complete(input.userPrompt, options)
}

function nonRetryable(message: string): Error {
  const err = new Error(message)
  ;(err as Error & { retryable: boolean }).retryable = false
  return err
}
