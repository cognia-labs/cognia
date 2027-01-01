import { registerNodeExecutor } from "../registry"
import { generateTextEmbedding } from "@cognia/provider-embedding/multimodal-embedding"
// ── AI structured-output helpers (shared by ai.prompt / ai.extract) ─────────
// parseStructured / buildJsonInstruction live in ./structured so the
// ai.prompt module can share them without a circular import.
import { parseStructured } from "./structured"
import { coerceToType, nonRetryable } from "../shared/executor-support"
import { embeddingRequestUrl } from "@/lib/ai/llm-request-url"
import { budgetedEmbedding } from "@/lib/execution/run-budget-rail"
import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import { AI_KEY_SLOT, requireStepKey } from "@/lib/workflow/credentials/step-key"
import { guardWorkflowEgress } from "@/lib/workflow/runtime/egress-guard"
import { runAiPromptFusionAction } from "./fusion-action"
import { resolvePromptAsync } from "@/lib/prompts/resolve"
import { definePrompt, type PromptResolutionContext } from "@/lib/prompts/types"

// ── Shipped node instructions (ADR-0236) ──────────────────────────────────
// `ai.classify` and `ai.extract` build their system prompt from the node's
// labels / schema and its own `hint`; the wording around them is editable.
// The node's configuration stays the node's: it is rendered as values, and
// the hint is appended after the shipped text exactly as before.

/** Labels, schemas and hints are node configuration; this only guards. */
const NODE_VALUE_MAX = 200_000

export const CLASSIFY_NODE_PROMPT = definePrompt({
  id: "developer.workflow.classify.system",
  contractVersion: 1,
  kind: "feature-template",
  group: "developer",
  operation: "replace-template",
  scopes: ["account", "workspace"],
  activation: "next-operation",
  // The reply is matched against the labels to pick the branch that runs.
  risk: "protocol",
  hosts: ["app", "cli"],
  maxChars: 4_000,
  variables: [
    { name: "labels", required: true, maxChars: NODE_VALUE_MAX },
    { name: "guidance", required: false, maxChars: NODE_VALUE_MAX },
  ],
  outputContract:
    'The reply is normalized and matched strictly against the full configured labels (never by substring); an unmatched or ambiguous reply routes to `fallbackLabel` when explicitly configured, otherwise fails the step. {{labels}} is one "- label" line per label; {{guidance}} is the node\'s hint after a blank line and "Guidance:", or empty.',
  consumers: ["lib/workflow/nodes/ai/executors.ts"],
  defaultBody:
    `You are a strict text classifier. ` +
    `Return EXACTLY ONE of the following labels with no extra text:\n{{labels}}{{guidance}}`,
})

export const EXTRACT_NODE_PROMPT = definePrompt({
  id: "developer.workflow.extract.system",
  contractVersion: 1,
  kind: "feature-template",
  group: "developer",
  operation: "replace-template",
  scopes: ["account", "workspace"],
  activation: "next-operation",
  // The reply is parsed as a JSON object and coerced to the schema's hints.
  risk: "protocol",
  hosts: ["app", "cli"],
  maxChars: 4_000,
  variables: [
    { name: "fields", required: true, maxChars: NODE_VALUE_MAX },
    { name: "guidance", required: false, maxChars: NODE_VALUE_MAX },
  ],
  requiredFragments: ["JSON"],
  outputContract:
    'Parsed as one JSON object; fields are coerced to their type hints and required fields decide `valid`. {{fields}} is one `"key": hint` line per schema field; {{guidance}} is the node\'s hint after a blank line and "Guidance:", or empty.',
  consumers: ["lib/workflow/nodes/ai/executors.ts"],
  defaultBody:
    `Extract data from the user message. Reply with ONLY a JSON object ` +
    `matching this shape:\n{\n{{fields}}\n}{{guidance}}`,
})

/** A run's workspace, so its customized node wording applies. */
function nodePromptContext(ctx: { projectId?: string }): PromptResolutionContext {
  return ctx.projectId ? { workspaceId: ctx.projectId } : {}
}

// ── ai.prompt ─────────────────────────────────────────────────────────────
// Explicit mode (direct provider/model/credentials, with a clearly-marked echo
// stub when no credentials resolve) or routed mode (ADR-0043 provider-routing
// engine + fallback chains), behind the PII gate, with live output streaming
// and per-step usage/cost reporting. Full logic lives in ./ai-prompt so it's
// independently testable.
registerNodeExecutor({
  kind: "ai.prompt",
  typeVersion: 2,
  execute: async (ctx) => {
    // The action is decided before the executor's own mode
    // (`explicit` / `routed`), because a fusion run replaces the call rather
    // than changing how one call is routed.
    const fusionStep = await runAiPromptFusionAction(ctx)
    if (fusionStep) return fusionStep
    return (await import("./ai-prompt")).executeAiPrompt(ctx)
  },
})

/**
 * Canonicalize a classifier label or model completion for strict full-label
 * matching. Strips outer bullet markers, optional single-line `Label:` /
 * `Category:` prefixes, wrapping quotes/markdown emphasis, and trailing
 * sentence punctuation without ever performing substring matching.
 */
export function normalizeClassifyLabel(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return ""
  return trimmed
    .replace(/^[-*•]\s+/, "")
    .replace(/^["'`*_]+|["'`*_]+$/g, "")
    .trim()
    .replace(/^(?:[*_`'"]*)?(?:label|category)(?:[*_`'"]*)?\s*:\s*(?:[*_`'"]*)?/i, "")
    .trim()
    .replace(/^["'`*_]+|["'`*_]+$/g, "")
    .replace(/[.!?;:,]+$/, "")
    .replace(/^["'`*_]+|["'`*_]+$/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
}

// ── ai.classify ───────────────────────────────────────────────────────────
// Reuses the `ai.prompt` executor under the hood with a constrained system
// prompt. The output is matched strictly against the configured labels so
// downstream edges only follow a verified branch decision.
registerNodeExecutor({
  kind: "ai.classify",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      provider?: string
      model?: string
      apiKey?: string
      baseURL?: string
      apiFlavor?: import("@cognia/provider-types/provider").ApiFlavor
      headers?: Record<string, string>
      input?: string
      labels?: string[]
      labelsRaw?: string
      fallbackLabel?: string
      hint?: string
      mode?: "explicit" | "routed"
      modelAlias?: string
      piiGate?: "off" | "block" | "redact"
    }
    const rawLabels =
      Array.isArray(params.labels) && params.labels.length > 0
        ? params.labels
        : typeof params.labelsRaw === "string"
          ? params.labelsRaw.split(",")
          : []
    const labels = rawLabels.map((l) => l.trim()).filter(Boolean)
    if (labels.length === 0) {
      throw nonRetryable("ai.classify requires at least one entry in 'labels'")
    }
    const labelByNormalized = new Map<string, string>()
    for (const label of labels) {
      const normalized = normalizeClassifyLabel(label)
      if (!normalized) {
        throw nonRetryable(
          `ai.classify label ${JSON.stringify(label)} is invalid after normalization`
        )
      }
      const existing = labelByNormalized.get(normalized)
      if (existing) {
        throw nonRetryable(
          `ai.classify has duplicate labels after normalization: ${JSON.stringify(existing)} and ${JSON.stringify(label)}`
        )
      }
      labelByNormalized.set(normalized, label)
    }
    let canonicalFallback: string | undefined
    if (typeof params.fallbackLabel === "string" && params.fallbackLabel.trim().length > 0) {
      const normalizedFallback = normalizeClassifyLabel(params.fallbackLabel)
      canonicalFallback = normalizedFallback ? labelByNormalized.get(normalizedFallback) : undefined
      if (!canonicalFallback) {
        throw nonRetryable(
          `ai.classify fallbackLabel ${JSON.stringify(params.fallbackLabel)} must match one of the configured labels`
        )
      }
    }
    const input = params.input ?? ""
    if (!input) throw nonRetryable("ai.classify requires non-empty 'input'")
    const labelList = labels.map((l) => `- ${l}`).join("\n")
    const systemPrompt = (
      await resolvePromptAsync(CLASSIFY_NODE_PROMPT, {
        context: nodePromptContext(ctx),
        values: {
          labels: labelList,
          guidance: params.hint ? `\n\nGuidance: ${params.hint}` : "",
        },
      })
    ).text
    ctx.signal?.throwIfAborted()
    const aiPrompt = (await import("../registry")).getExecutor("ai.prompt", 2)
    if (!aiPrompt) throw new Error("ai.classify: ai.prompt executor unavailable")
    const inner = await aiPrompt.execute({
      ...ctx,
      params: {
        provider: params.provider,
        model: params.model,
        apiKey: params.apiKey,
        baseURL: params.baseURL,
        apiFlavor: params.apiFlavor,
        headers: params.headers,
        systemPrompt,
        userPrompt: input,
        temperature: 0,
        mode: params.mode,
        modelAlias: params.modelAlias,
        piiGate: params.piiGate,
      } as Record<string, unknown>,
    })
    const innerOut = inner.output as { completion?: string; stub?: boolean } | undefined
    if (innerOut?.stub === true) {
      throw nonRetryable(
        "ai.classify requires a configured model provider; stub completions cannot route workflow branches"
      )
    }
    const completion = String(innerOut?.completion ?? "").trim()
    const normalizedCompletion = normalizeClassifyLabel(completion)
    const matched = normalizedCompletion ? labelByNormalized.get(normalizedCompletion) : undefined
    if (!matched) {
      if (canonicalFallback) {
        return {
          output: {
            label: canonicalFallback,
            completion,
            confident: false,
            usedFallback: true,
          },
          decision: canonicalFallback,
        }
      }
      throw nonRetryable(
        `ai.classify: model completion ${JSON.stringify(completion.slice(0, 80))} did not match any configured label (${labels.join(", ")})`
      )
    }
    return {
      output: {
        label: matched,
        completion,
        confident: true,
      },
      // Route like a Question Classifier: the orchestrator follows only the
      // outgoing edge whose label / sourceHandle matches the chosen category;
      // other category branches are skipped. Edges are labeled with the
      // category names in the editor.
      decision: matched,
    }
  },
})

// ── ai.extract ────────────────────────────────────────────────────────────
// Structured JSON extraction. The executor instructs the LLM to emit JSON
// matching the `schema` object's shape, then attempts to parse it.
registerNodeExecutor({
  kind: "ai.extract",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      provider?: string
      model?: string
      apiKey?: string
      baseURL?: string
      apiFlavor?: import("@cognia/provider-types/provider").ApiFlavor
      headers?: Record<string, string>
      input?: string
      schema?: Record<string, string>
      /** Field names that must be present + non-null for `valid` to be true. */
      required?: string[]
      hint?: string
      mode?: "explicit" | "routed"
      modelAlias?: string
      piiGate?: "off" | "block" | "redact"
    }
    const input = params.input ?? ""
    if (!input) throw nonRetryable("ai.extract requires non-empty 'input'")
    const schema = params.schema ?? {}
    const fieldList = Object.entries(schema)
      .map(([k, v]) => `  "${k}": ${v}`)
      .join(",\n")
    const systemPrompt = (
      await resolvePromptAsync(EXTRACT_NODE_PROMPT, {
        context: nodePromptContext(ctx),
        values: {
          fields: fieldList,
          guidance: params.hint ? `\n\nGuidance: ${params.hint}` : "",
        },
      })
    ).text
    ctx.signal?.throwIfAborted()
    // Lift the REQUIRED field names into a presence-only JSON object schema so
    // the inner v2 turn validates the completion and auto-fixes ONCE when a
    // required field is missing. Deliberately presence-only: this node
    // coerces type hints AFTER parsing (`coerceToType`), so a model returning
    // `"42"` for a number hint is fine — a type-strict schema would burn the
    // retry on completions the coercion already handles. `soft` mode on
    // purpose: this node's own `valid` / `missing` output is the caller-facing
    // contract, so a persistent violation degrades to the legacy best-effort
    // parse instead of failing the step.
    const required = Array.isArray(params.required) ? params.required : []
    const innerOutputSchema =
      required.length > 0
        ? {
            type: "object",
            properties: Object.fromEntries(Object.keys(schema).map((k) => [k, {}])),
            required,
          }
        : undefined
    // Delegate to ai.prompt v2 (see ai.classify above for the rationale).
    const aiPrompt = (await import("../registry")).getExecutor("ai.prompt", 2)
    if (!aiPrompt) throw new Error("ai.extract: ai.prompt executor unavailable")
    const inner = await aiPrompt.execute({
      ...ctx,
      params: {
        provider: params.provider,
        model: params.model,
        apiKey: params.apiKey,
        baseURL: params.baseURL,
        apiFlavor: params.apiFlavor,
        headers: params.headers,
        systemPrompt,
        userPrompt: input,
        temperature: 0,
        mode: params.mode,
        modelAlias: params.modelAlias,
        piiGate: params.piiGate,
        ...(innerOutputSchema
          ? {
              responseFormat: "json",
              outputSchema: innerOutputSchema,
              onSchemaViolation: "soft",
            }
          : {}),
      } as Record<string, unknown>,
    })
    const completion = String(
      (inner.output as { completion?: string } | undefined)?.completion ?? ""
    )
    // Robust parse (handles fenced blocks + surrounding prose) into a typed
    // parameter struct — this is the "Parameter Extractor" behavior.
    const parsed = parseStructured(completion)
    let extracted: unknown = parsed.value
    const parseError = parsed.error

    // Coerce declared fields to their type hints (best-effort) so downstream
    // nodes get numbers/booleans rather than stringified values.
    if (extracted && typeof extracted === "object" && !Array.isArray(extracted)) {
      const obj = extracted as Record<string, unknown>
      for (const [key, typeHint] of Object.entries(schema)) {
        if (key in obj) obj[key] = coerceToType(obj[key], String(typeHint))
      }
      extracted = obj
    }

    const present =
      extracted && typeof extracted === "object" && !Array.isArray(extracted)
        ? (extracted as Record<string, unknown>)
        : {}
    const missing = required.filter((k) => present[k] === undefined || present[k] === null)
    const valid = !parseError && missing.length === 0

    return {
      output: {
        extracted,
        missing,
        valid,
        parseError,
        completion,
      },
    }
  },
})

// ── ai.embed ──────────────────────────────────────────────────────────────
// Real semantic embeddings run when `provider` + `model` are configured, gated
// by `guardWorkflowEgress` for remote providers and failing explicitly on
// provider errors (never silently mixing deterministic hash vectors into a
// semantic vector space). When neither provider nor model is set, the local
// deterministic hash embedder runs without any outbound network call.
registerNodeExecutor({
  kind: "ai.embed",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      input?: string
      dimension?: number
      provider?: string
      model?: string
      apiKey?: string
      piiGate?: "off" | "block" | "redact"
    }
    const text = params.input ?? ""
    if (!text) throw nonRetryable("ai.embed requires non-empty 'input'")
    const dimension =
      typeof params.dimension === "number" && params.dimension > 0
        ? Math.floor(params.dimension)
        : 384

    const provider = params.provider?.trim() || undefined
    const model = params.model?.trim() || undefined

    if (Boolean(provider) !== Boolean(model)) {
      throw nonRetryable(
        "ai.embed requires both 'provider' and 'model' for semantic embeddings (leave both empty for deterministic hash)"
      )
    }

    if (provider && model) {
      const isInProcessLocal = provider === "transformersjs"
      const guarded = guardWorkflowEgress({
        securityContext: ctx.securityContext,
        sink: isInProcessLocal ? "local-tool" : "model",
        requestedMode: params.piiGate,
        value: text,
      })
      let apiKey = params.apiKey || ""
      let baseURL: string | undefined
      if (!apiKey && ctx.credentialRefs?.[AI_KEY_SLOT]) {
        baseURL = embeddingRequestUrl(provider)
        apiKey = await requireStepKey(ctx, AI_KEY_SLOT, baseURL)
      }
      const { generateEmbedding } = await import("@cognia/vector/embedding")
      const embed = (signal: AbortSignal | undefined) =>
        generateEmbedding(
          guarded.value,
          {
            provider,
            model,
            dimensions: dimension,
            abortSignal: signal,
            ...(baseURL ? { baseURL } : {}),
          } as Parameters<typeof generateEmbedding>[1],
          apiKey
        )
      // A server on this machine charges nothing, so there is nothing to hold.
      const isLocalServer = isLocalProviderName(provider)
      const result =
        isInProcessLocal || isLocalServer
          ? await embed(ctx.signal)
          : await budgetedEmbedding(
              workflowExecutionRunId(ctx.runId),
              { providerId: provider, modelId: model },
              guarded.value,
              ctx.signal,
              embed
            )
      if (!isInProcessLocal) {
        const tokens = result.usage?.tokens
        ctx.reportUsage?.({
          inputTokens: tokens ?? 0,
          outputTokens: 0,
          totalTokens: tokens ?? 0,
          providerId: provider,
          modelId: model,
          ...(isLocalServer ? { costUsd: 0 } : tokens === undefined ? { costKnown: false } : {}),
        })
      }
      return {
        output: {
          vector: result.embedding,
          dimension: result.embedding.length,
          provider: result.provider,
          model: result.model,
          kind: "semantic",
          ...(guarded.redacted ? { piiRedacted: true } : {}),
        },
      }
    }

    const vector = generateTextEmbedding(text, { dimension })
    return {
      output: {
        vector,
        dimension: vector.length,
        // Hash-based embedder is deterministic but NOT semantic. Surface
        // that fact so downstream consumers don't accidentally trust it
        // for similarity search outside test scenarios.
        kind: "deterministic-hash",
      },
    }
  },
})
