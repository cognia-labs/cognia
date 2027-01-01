/**
 * `ai.prompt` — the full executor logic, kept out of executors.ts so it's
 * independently testable.
 *
 *   - `mode: "explicit"` calls a direct provider/model with the node's own
 *     credentials; `mode: "routed"` consults the ADR-0043 provider-routing
 *     engine (alias mappings + fallback chains).
 *   - `piiGate` ("off" | "block" | "redact") runs before any text egress.
 *   - Streams deltas through `ctx.emitStream` (live output in the run UI).
 *   - Reports token/cost usage through `ctx.reportUsage` (`step_usage`).
 *
 * Structured output: when JSON mode declares an `outputSchema`, the
 * completion is validated against it with ONE bounded auto-fix retry
 * (`runStructuredTurn`), and `onSchemaViolation` decides whether a persistent
 * violation throws (`fail`, default — feeds the node's errorPolicy machinery)
 * or rides the output as `schemaValid: false` (`soft`). The free-text
 * `jsonSchema` param is a shape HINT only. `ai.classify` / `ai.extract`
 * delegate here and inherit the contract.
 *
 * Explicit mode keeps a deliberate echo-stub when no key is configured (so
 * half-configured workflows still run end-to-end), but fails when the key bound
 * to the step is not on this machine; routed mode has NO stub — a
 * missing route or missing keys is a hard, descriptive error. The stub never
 * enforces the schema (there is no model to auto-fix).
 */

import { llmRequestUrl } from "@/lib/ai/llm-request-url"
import { budgetedLlmClient } from "@/lib/execution/run-budget-rail"
import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import {
  countStepTokens,
  type HostStepUsage,
  type StepUsageTokens,
} from "@/lib/workflow/runs/step-cost"
import type {
  StepExecutionContext,
  StepExecutionResult,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { ApiFlavor } from "@cognia/provider-types/provider"
import { LOCAL_PROVIDER_NAMES } from "@cognia/provider-types/local-provider"
import type { PiiGateMode } from "./pii-gate"
import { AI_KEY_SLOT, requireStepKey, siteBoundFetch } from "@/lib/workflow/credentials/step-key"
import { guardWorkflowEgress } from "@/lib/workflow/runtime/egress-guard"
import { buildJsonInstruction, parseStructured } from "./structured"
import { runStructuredTurn, type SchemaViolationMode } from "./structured-turn"
import { validateAgainstJsonSchema } from "./schema-validate"
import type { RoutedPromptSpend } from "./ai-prompt-routed"

export interface AiPromptParams {
  mode?: "explicit" | "routed"
  /** Routed mode: the model alias resolved through the mapping registry. */
  modelAlias?: string
  /** Explicit mode: direct provider/model/credentials. */
  provider?: string
  model?: string
  apiKey?: string
  baseURL?: string
  apiFlavor?: ApiFlavor
  headers?: Record<string, string>
  systemPrompt?: string
  /**
   * Optional twin-bound character. When set and the character has a `twinId`,
   * the twin's retrieved context is injected into the system prompt (shared
   * `injectTwinContext` helper). Absent → no twin grounding, unchanged behavior.
   */
  characterId?: string
  userPrompt?: string
  temperature?: number
  responseFormat?: "text" | "json"
  /** Legacy JSON shape HINT (string) — never validated. */
  jsonSchema?: string
  /**
   * JSON object schema the JSON-mode output must satisfy. When set on a
   * real (non-stub) call, the completion is validated and auto-fixed once;
   * `schemaValid` / `schemaErrors` ride the output.
   */
  outputSchema?: Record<string, unknown>
  /** `fail` (default) throws on violation; `soft` keeps the unvalidated value. */
  onSchemaViolation?: SchemaViolationMode
  piiGate?: PiiGateMode
}

interface PromptOutcome {
  provider?: string
  model?: string
  completion: string
  usage: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    cacheReadTokens?: number
    cacheCreationTokens?: number
  }
  stub: boolean
  costUsd?: number
  attempts?: number
  routingReason?: string
}

type PromptReply = Omit<PromptOutcome, "usage" | "costUsd">

function addTokens(total: StepUsageTokens, part: StepUsageTokens) {
  total.inputTokens += part.inputTokens
  total.outputTokens += part.outputTokens
  if (part.cacheReadTokens)
    total.cacheReadTokens = (total.cacheReadTokens ?? 0) + part.cacheReadTokens
  if (part.cacheCreationTokens)
    total.cacheCreationTokens = (total.cacheCreationTokens ?? 0) + part.cacheCreationTokens
}

export async function executeAiPrompt(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  ctx.signal.throwIfAborted()
  const params = ctx.params as AiPromptParams
  const jsonMode = params.responseFormat === "json"
  const outputSchema = params.outputSchema
  const enforceSchema = jsonMode && !!outputSchema && Object.keys(outputSchema).length > 0
  // A declared output schema doubles as the JSON shape hint; otherwise the
  // free-text `jsonSchema` hint applies.
  const schemaHint = enforceSchema ? JSON.stringify(outputSchema, null, 2) : params.jsonSchema
  const baseSystem = jsonMode
    ? [params.systemPrompt, buildJsonInstruction(schemaHint)].filter(Boolean).join("\n\n")
    : params.systemPrompt

  let outboundSystem = baseSystem
  const outboundUser = params.userPrompt ?? ""

  // Twin grounding: when the node targets a twin-bound character, wrap the
  // system prompt with retrieved context via the shared injector. The final
  // assembled prompt is gated below, so locally-derived twin material cannot
  // bypass the workflow egress boundary.
  if (typeof params.characterId === "string" && params.characterId.trim()) {
    const { injectTwinContext } = await import("../shared/twin-injector")
    const injected = await injectTwinContext({
      characterId: params.characterId,
      userPrompt: outboundUser,
      baseSystemPrompt: outboundSystem,
      source: "workflow:ai.prompt",
    })
    // MERGE, don't replace: the injector's returned prompt is the twin's own
    // assembly (built from `character.systemPrompt`) and does NOT carry the
    // node's `systemPrompt` or the JSON-mode instruction baked into `baseSystem`.
    // Keep the twin context first and the node base last so the JSON instruction
    // retains its emphasis-last position.
    if (injected.applied) {
      outboundSystem = [injected.systemPrompt, outboundSystem].filter(Boolean).join("\n\n")
    }
  }

  // Gate the complete model payload after every local enrichment. "block"
  // throws a non-retryable error; "redact" swaps prompts in place.
  const guarded = guardWorkflowEgress({
    securityContext: ctx.securityContext,
    sink: "model",
    requestedMode: params.piiGate,
    value: { system: outboundSystem, user: outboundUser },
  })
  const gated = { ...guarded.value, redacted: guarded.redacted }

  // Shared tail: attach `structured` / `parseError` in JSON mode, plus the
  // soft `schemaValid` / `schemaErrors` stamp when a schema is enforced, so
  // explicit and routed outputs share one shape for downstream expressions.
  const finalize = (out: PromptOutcome): StepExecutionResult => {
    const withPii = gated.redacted ? { ...out, piiRedacted: true } : out
    if (!jsonMode) return { output: withPii }
    const parsed = parseStructured(out.completion)
    const schemaFields =
      enforceSchema && !parsed.error
        ? (() => {
            const v = validateAgainstJsonSchema(outputSchema!, parsed.value)
            return v.ok ? { schemaValid: true } : { schemaValid: false, schemaErrors: v.errors }
          })()
        : enforceSchema
          ? { schemaValid: false }
          : {}
    return {
      output: {
        ...withPii,
        structured: parsed.value,
        ...(parsed.error ? { parseError: parsed.error } : {}),
        ...schemaFields,
      },
    }
  }

  const model = params.model?.trim() || undefined
  const requestModel = model ?? params.modelAlias
  const { startSpan, endSpan } = await import("@cognia/agent-trace/emitter")
  const span = startSpan({
    operationName: "chat",
    providerName: "cognia.workflow",
    surface: "workflow",
    sessionId: ctx.runId,
    ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
    ...(requestModel ? { requestModel } : {}),
  })
  const finishSpan = (out: PromptOutcome) => {
    endSpan(span.spanId, {
      usage: {
        inputTokens: out.usage.inputTokens,
        outputTokens: out.usage.outputTokens,
        cacheReadTokens: out.usage.cacheReadTokens ?? 0,
        cacheCreationTokens: out.usage.cacheCreationTokens ?? 0,
      },
      ...(out.model ? { responseModel: out.model } : {}),
      outputPreview: out.completion.slice(0, 200),
    })
  }
  const failSpan = (err: unknown) => {
    endSpan(span.spanId, {
      errorType: err instanceof Error ? err.name : "Error",
      errorMessage: err instanceof Error ? err.message : String(err),
    })
  }

  // Keep the transport streaming, but publish schema-bound output only when
  // the turn has accepted a single JSON value. A rejected draft is private.
  const onDelta =
    ctx.emitStream &&
    ((delta: string) => {
      if (!enforceSchema) ctx.emitStream?.(delta)
    })

  // Each routed attempt has its own client. Explicit calls share a cumulative
  // client. Read either aggregate once, whether or not a call answered: a reply
  // that broke off midway was paid for too.
  const runTurn = async (
    callOnce: (user: string) => Promise<PromptReply>,
    snapshot: () => {
      provider?: string
      model?: string
      usage: PromptOutcome["usage"]
      costUsd?: number
      costKnown?: boolean
      bookedElsewhere?: StepUsageTokens
    }
  ): Promise<StepExecutionResult> => {
    let last: PromptReply | undefined
    let attempts = 0
    const invoke = async (fix?: string) => {
      ctx.signal.throwIfAborted()
      let user = gated.user
      if (fix) {
        // Validation paths can include original schema keys. Gate the composed retry.
        const retry = guardWorkflowEgress({
          securityContext: ctx.securityContext,
          sink: "model",
          requestedMode: params.piiGate,
          value: `${user}\n\n${fix}`,
        })
        user = retry.value
        gated.redacted ||= retry.redacted
      }
      last = await callOnce(user)
      attempts += last.attempts ?? 1
      ctx.signal.throwIfAborted()
      return last
    }
    // Both paths complete at least one invoke on success.
    let out: PromptOutcome
    try {
      if (enforceSchema) {
        const turn = await runStructuredTurn({
          outputSchema,
          onSchemaViolation: params.onSchemaViolation,
          runOnce: async (fix) => {
            const reply = await invoke(fix)
            const parsed = parseStructured(reply.completion)
            return { object: parsed.value, parseError: parsed.error }
          },
        })
        ctx.signal.throwIfAborted()
        if (turn.schemaValid) {
          const completion = JSON.stringify(turn.object)
          last!.completion = completion
          ctx.emitStream?.(completion)
        }
      } else {
        await invoke()
      }
    } catch (err) {
      failSpan(err)
      throw err
    } finally {
      const { provider, model, usage, costUsd, costKnown, bookedElsewhere } = snapshot()
      if (last) out = { ...last, usage, costUsd, attempts }
      if (last || countStepTokens(usage) > 0) {
        const report: HostStepUsage = {
          ...usage,
          providerId: last?.provider ?? provider,
          modelId: last?.model ?? model,
          costUsd,
          ...(costKnown === false ? { costKnown } : {}),
          ...(bookedElsewhere ? { bookedElsewhere } : {}),
        }
        ctx.reportUsage?.(report)
      }
    }
    finishSpan(out!)
    return finalize(out!)
  }

  if (params.mode === "routed") {
    const { runRoutedPrompt, defaultRoutedPromptDeps, workflowNodeLedger } =
      await import("./ai-prompt-routed")
    // Every candidate and fallback attempt is its own `agentsWorkflows`
    // reservation (ADR-0188); off, the clients are exactly as built.
    const deps = await defaultRoutedPromptDeps({
      ledger: workflowNodeLedger(ctx),
      executionRunId: workflowExecutionRunId(ctx.runId),
    })
    // Sum usage/cost across the auto-fix retry and the attempts that broke off,
    // so `step_usage` reflects what the node actually spent.
    const totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    // What Router + Fusion booked of it as its own rows.
    let booked: StepUsageTokens | undefined
    let totalCostUsd: number | undefined = 0
    let paid: { provider: string; model: string } | undefined
    const book = (spent: RoutedPromptSpend) => {
      paid = { provider: spent.provider, model: spent.model }
      addTokens(totals, spent.usage)
      totals.totalTokens += spent.usage.totalTokens
      if (spent.ledgerBookedUsage) {
        booked ??= { inputTokens: 0, outputTokens: 0 }
        addTokens(booked, spent.ledgerBookedUsage)
      }
      totalCostUsd =
        totalCostUsd !== undefined && spent.costUsd !== undefined
          ? totalCostUsd + spent.costUsd
          : undefined
    }
    const callOnce = async (user: string): Promise<PromptReply> => {
      const result = await runRoutedPrompt(
        {
          modelAlias: params.modelAlias,
          userPrompt: user,
          systemPrompt: gated.system,
          temperature: params.temperature,
          signal: ctx.signal,
          onDelta,
          log: (level, message) => ctx.log(level, message),
          onUnanswered: book,
        },
        deps
      )
      book(result)
      return {
        provider: result.provider,
        model: result.model,
        completion: result.completion,
        stub: false,
        attempts: result.attempts,
        routingReason: result.routingReason,
      }
    }
    return runTurn(callOnce, () => ({
      ...paid,
      usage: totals,
      costUsd: totalCostUsd,
      costKnown: totalCostUsd !== undefined,
      bookedElsewhere: booked,
    }))
  }

  // ── explicit mode (direct credentials + streaming + usage reporting) ─────
  const provider = params.provider?.trim() || undefined
  let baseURL = params.baseURL || undefined
  let apiKey = params.apiKey || undefined
  let keyFetch: typeof globalThis.fetch | undefined
  // A step that is bound to a key never falls back to the stub: the run would
  // succeed with made-up text on every machine that lacks the key.
  if (!apiKey && provider && model && ctx.credentialRefs?.[AI_KEY_SLOT]) {
    const url = llmRequestUrl({ provider, model, baseURL })
    apiKey = await requireStepKey(ctx, AI_KEY_SLOT, url)
    if (url) {
      baseURL = url
      keyFetch = siteBoundFetch(url)
    }
  }
  // A node's provider is free text: a local server answers without a key.
  const keylessLocal = Boolean(
    provider && (LOCAL_PROVIDER_NAMES as readonly string[]).includes(provider.toLowerCase())
  )

  if (!provider || !model || (!apiKey && !keylessLocal)) {
    ctx.log(
      "warn",
      "ai.prompt: provider / model / apiKey missing — using stub echo. " +
        "Configure them on the node (or switch to routed mode) for a real LLM call."
    )
    return finalize({
      provider,
      model,
      completion: jsonMode ? "{}" : `[ai.prompt stub] ${gated.user}`,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      stub: true,
    })
  }

  const [
    { createLlmClient },
    { ledgerUtilityCalls },
    { currentRouterFusionGateSettings },
    { workflowNodeLedger },
    { estimateCallCostUsd },
  ] = await Promise.all([
    import("@/lib/twin/distill/llm"),
    import("@/lib/router-fusion/gate/utility-ledger"),
    import("@/lib/router-fusion/gate/current-settings"),
    import("./ai-prompt-routed"),
    import("@cognia/provider-core/providers/model-pricing"),
  ])
  const built = createLlmClient({
    provider: provider as Parameters<typeof createLlmClient>[0]["provider"],
    model,
    ...(apiKey ? { apiKey } : {}),
    baseURL,
    apiFlavor: params.apiFlavor,
    headers: params.headers,
    defaultTemperature: params.temperature,
    ...(keyFetch ? { fetch: keyFetch } : {}),
  })
  // Router + Fusion reserves and settles each call — the auto-fix retry
  // included — when the `agentsWorkflows` switch is on (ADR-0188). Off, the default, `ledgerUtilityCalls` returns `built` itself.
  // The settings read works on the headless Node backend too, which never loads the
  // settings store.
  // The run-tree hold sits inside, so a call the utility ledger refuses never
  // reserves from the tree.
  const modelIdentity = { providerId: provider, modelId: model }
  const client = ledgerUtilityCalls(
    budgetedLlmClient(built, workflowExecutionRunId(ctx.runId), modelIdentity),
    {
      binding: {
        ...workflowNodeLedger(ctx),
        ...modelIdentity,
      },
      settings: await currentRouterFusionGateSettings(),
    }
  )

  const callOnce = async (user: string): Promise<PromptReply> => {
    const options = {
      system: gated.system,
      temperature: params.temperature,
      abortSignal: ctx.signal,
    }
    let completion: string
    if (onDelta && client.stream) {
      completion = ""
      for await (const delta of client.stream(user, options)) {
        ctx.signal.throwIfAborted()
        completion += delta
        onDelta(delta)
      }
    } else {
      completion = await client.complete(user, options)
    }
    return { provider, model, completion, stub: false }
  }

  return runTurn(callOnce, () => {
    const usage = client.getUsageSnapshot?.() ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    }
    let costUsd: number | undefined
    try {
      costUsd = estimateCallCostUsd({
        ...modelIdentity,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      })
    } catch {
      // Preserve the completed turn (or its original schema failure) and
      // report known tokens even when local price lookup is unavailable.
      console.warn("ai.prompt: pricing unavailable for the completed request")
    }
    const booked = client.getLedgerBookedUsage?.()
    return {
      provider,
      model,
      usage,
      costUsd,
      ...(booked &&
      booked.totalTokens + (booked.cacheReadTokens ?? 0) + (booked.cacheCreationTokens ?? 0) > 0
        ? { bookedElsewhere: booked }
        : {}),
    }
  })
}
