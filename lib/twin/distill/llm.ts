/**
 * LLM client abstraction for the distill sub-agents.
 *
 * Each sub-agent (Style / Playbook / Knowledge / Synthesizer / Evaluator)
 * needs to ask Claude (or compatible) for structured JSON output. This
 * module wraps that into a single `LlmClient` interface so:
 *
 *   1. Tests inject deterministic mocks without touching the network.
 *   2. The orchestrator never sees provider-specific SDK calls.
 *   3. Future swap-in of `generateObject` from `ai` is one file's worth of
 *      change — current callers keep their contract.
 *
 * Phase 5 only ships the contract + a JSON-mode helper. Wiring it to a
 * real provider lives behind a default factory so the workbench can pass
 * its own configured client.
 */

import type { LanguageModel } from "ai"
import type { ApiFlavor, ProviderName } from "@cognia/provider-types/provider"
import { getBuiltInProviderDefaultBaseURL } from "@cognia/provider-types/built-in-provider-catalog"
import {
  anthropicSdkBaseURL,
  normalizeProtocol,
  resolveProviderProtocol,
  decideOpenAiEndpointFlavor,
} from "@cognia/provider-types/provider-protocol"
import { keylessSdkCredential } from "@cognia/provider-types/keyless-credentials"
import {
  resolvePerplexityEndpoint,
  withPerplexityAgentFetch,
} from "@cognia/provider-types/perplexity-agent"
import { createTextStreamTerminal, TextStreamFinishError } from "@/lib/ai/text-stream-terminal"
import { webviewSafeTelemetry } from "../../ai/webview-safe-telemetry"
import { platformStreamingFetch } from "@/lib/network/platform-streaming-fetch"
import {
  readUsageDelta,
  type LlmClient,
  type LlmClientCallOptions,
  type LlmUsageSnapshot,
} from "@/lib/ai/llm-client-contract"

export {
  readUsageDelta,
  type LlmClient,
  type LlmClientCallOptions,
  type LlmUsageSnapshot,
  type UsageDelta,
} from "@/lib/ai/llm-client-contract"

/**
 * Configuration for any provider-aware LLM client. The `provider` field
 * picks which AI SDK family is loaded; built-ins are anthropic, openai,
 * google, mistral, cohere. Custom OpenAI-compatible endpoints set
 * `provider: "openai"` and pass `baseURL`.
 */
export interface LlmConfig {
  /**
   * The provider identity. A built-in id (`commandcode`, `deepseek`, `ollama`,
   * …) keeps the per-provider decisions the main chat client makes (protocol
   * by model family, Responses-vs-Chat, catalog base URL). Older call sites
   * pass a bare protocol family here, which still works.
   */
  provider: ProviderName | "openai" | "google" | "mistral" | "cohere" | (string & {})
  /**
   * Wire protocol the resolver chose. Required for custom provider ids, whose
   * protocol cannot be inferred from the id; omitted, it is derived from
   * `provider` (and the model, for providers that route by model family).
   */
  protocol?: string
  model: string
  /** Absent for a keyless endpoint (local engine, unauthenticated gateway). */
  apiKey?: string
  baseURL?: string
  /** Extra provider headers, e.g. Codex ChatGPT-login account/originator headers. */
  headers?: Record<string, string>
  /** OpenAI endpoint family override. Omitted/"auto" falls back to shared host/id heuristic. */
  apiFlavor?: ApiFlavor
  defaultMaxTokens?: number
  defaultTemperature?: number
}

function buildProviderSettings(
  config: LlmConfig,
  sdk: string,
  // Catalog `defaultBaseURL`s are OpenAI-compat endpoints (e.g. Cohere's
  // `/compatibility/v1`); they must never reach a native @ai-sdk/* client,
  // so only the OpenAI-family branches opt into the catalog fallback.
  opts?: {
    catalogBaseURLFallback?: boolean
    /** Rewrite the base URL into the form the SDK expects (Anthropic `/v1`). */
    normalizeBaseURL?: (baseURL: string | undefined) => string | undefined
    fetch?: typeof globalThis.fetch
  }
): {
  apiKey?: string
  baseURL?: string
  headers?: Record<string, string>
  fetch: typeof globalThis.fetch
} {
  const configured =
    config.baseURL ??
    (opts?.catalogBaseURLFallback
      ? getBuiltInProviderDefaultBaseURL(config.provider as string)
      : undefined)
  const baseURL = opts?.normalizeBaseURL ? opts.normalizeBaseURL(configured) : configured
  // Same keyless rule as the main chat clients: a key-less endpoint gets a
  // stripped placeholder rather than the SDK's ambient `*_API_KEY` fallback.
  const credential = keylessSdkCredential({
    sdk,
    apiKey: config.apiKey,
    baseURL,
    fetch: opts?.fetch ?? platformStreamingFetch,
  })
  return {
    ...(credential.apiKey !== undefined ? { apiKey: credential.apiKey } : {}),
    fetch: credential.fetch ?? opts?.fetch ?? platformStreamingFetch,
    ...(baseURL ? { baseURL } : {}),
    ...(config.headers ? { headers: config.headers } : {}),
  }
}

/** Protocol for a config: explicit, then by provider (and model), then the id itself. */
function protocolOfConfig(config: LlmConfig): string {
  const providerId = config.provider as string
  // CommandCode serves Claude models on the Anthropic wire and the rest on
  // OpenAI; the model decides, whatever a caller passed as `protocol`.
  if (providerId === "commandcode") {
    return normalizeProtocol(resolveProviderProtocol(providerId, config.model) ?? "openai")
  }
  return normalizeProtocol(
    config.protocol ?? resolveProviderProtocol(providerId, config.model) ?? providerId
  )
}

function selectOpenAiFamilyModel(
  client: unknown,
  config: LlmConfig,
  providerId: string
): LanguageModel {
  // @ai-sdk/openai v3's bare `client(model)` is the Responses API. Use the
  // shared sidecar/renderer decision so compatible gateways stay on Chat while
  // genuine OpenAI, Codex, and explicit opt-ins use Responses.
  const handle = client as {
    chat?: (model: string) => LanguageModel
    responses?: (model: string) => LanguageModel
  }
  const flavor = decideOpenAiEndpointFlavor({
    apiFlavor: config.apiFlavor,
    baseURL: config.baseURL ?? getBuiltInProviderDefaultBaseURL(providerId),
    providerId,
  })
  if (flavor === "responses" && typeof handle.responses === "function") {
    return handle.responses(config.model)
  }
  if (typeof handle.chat === "function") return handle.chat(config.model)
  throw new Error(`createLlmClient: OpenAI client for "${providerId}" has no model entrypoint`)
}

async function buildLanguageModel(config: LlmConfig): Promise<LanguageModel> {
  const providerId = config.provider as string
  const protocol = protocolOfConfig(config)

  switch (protocol) {
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic")
      // Settings carry a relay ROOT (Claude Code's ANTHROPIC_BASE_URL form);
      // the SDK wants the versioned base, exactly as the main chat applies.
      const client = createAnthropic(
        buildProviderSettings(config, "anthropic", {
          catalogBaseURLFallback: providerId === "commandcode",
          normalizeBaseURL: anthropicSdkBaseURL,
        })
      )
      return client(config.model)
    }
    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai")
      if (providerId === "perplexity") {
        const endpoint = resolvePerplexityEndpoint({
          model: config.model,
          baseURL: config.baseURL,
          apiFlavor: config.apiFlavor,
        })
        const client = createOpenAI({
          ...buildProviderSettings(
            { ...config, baseURL: endpoint.baseURL },
            "perplexity",
            endpoint.flavor === "responses"
              ? { fetch: withPerplexityAgentFetch(platformStreamingFetch) }
              : undefined
          ),
          baseURL: endpoint.baseURL,
        })
        return endpoint.flavor === "responses"
          ? client.responses(config.model)
          : client.chat(config.model)
      }
      const client = createOpenAI(
        buildProviderSettings(config, "openai", { catalogBaseURLFallback: true })
      )
      return selectOpenAiFamilyModel(client, config, providerId)
    }
    case "azure": {
      const { createAzure } = await import("@ai-sdk/azure")
      const client = createAzure(buildProviderSettings(config, "azure"))
      return selectOpenAiFamilyModel(client, config, "azure")
    }
    case "google": {
      const { createGoogle } = await import("@ai-sdk/google")
      const client = createGoogle(buildProviderSettings(config, "google"))
      return client(config.model)
    }
    case "mistral": {
      const { createMistral } = await import("@ai-sdk/mistral")
      const client = createMistral(buildProviderSettings(config, "mistral"))
      return client(config.model)
    }
    case "cohere": {
      const { createCohere } = await import("@ai-sdk/cohere")
      const client = createCohere(buildProviderSettings(config, "cohere"))
      return client(config.model)
    }
    default:
      throw new Error(
        `createLlmClient: unsupported provider "${config.provider}" — supported: anthropic, openai (+ OpenAI-compatible gateways), azure, google, mistral, cohere`
      )
  }
}

/**
 * Build an `LlmClient` that talks to the configured provider via the `ai`
 * SDK. Each provider's underlying client is loaded lazily so the twin
 * worker doesn't pay the cost for SDKs it never uses.
 */
/**
 * Build a raw ai-sdk `LanguageModel` handle from the twin's distill LLM config.
 * Exposes the same `buildLanguageModel` that `createLlmClient` uses internally,
 * for the `@cognia/rag` query-expansion stages (HyDE / step-back) which take an
 * ai-sdk `LanguageModel` directly rather than the `LlmClient` façade.
 */
export function createTwinLanguageModel(config: LlmConfig): Promise<LanguageModel> {
  return buildLanguageModel(config)
}

export function createLlmClient(config: LlmConfig): LlmClient {
  // The model handle is built on first use so import failures surface at
  // `complete()` time (where the workbench can show a meaningful error)
  // rather than at module load.
  let modelPromise: Promise<LanguageModel> | null = null
  const getModel = () => {
    if (!modelPromise) modelPromise = buildLanguageModel(config)
    return modelPromise
  }

  // Cumulative usage snapshot; updated after every `complete()` call.
  // Provider responses sometimes omit usage (rare on Anthropic, more common
  // on locally-hosted OpenAI-compatible endpoints) — we coalesce missing
  // values to 0 rather than NaN-poisoning the running total.
  const usage: LlmUsageSnapshot = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  }

  const addUsage = (
    u: Record<string, unknown> | undefined,
    providerMetadata: Record<string, unknown> | undefined,
    options: LlmClientCallOptions | undefined
  ) => {
    const d = readUsageDelta(u, providerMetadata)
    usage.inputTokens += d.inputTokens
    usage.outputTokens += d.outputTokens
    usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + d.cacheReadTokens
    usage.cacheCreationTokens = (usage.cacheCreationTokens ?? 0) + d.cacheCreationTokens
    usage.totalTokens = usage.inputTokens + usage.outputTokens
    options?.onUsage?.(d)
  }

  return {
    provider: config.provider,
    model: config.model,
    reportsCallUsage: true,
    async complete(prompt, options) {
      const [model, { generateText }] = await Promise.all([getModel(), import("ai")])
      const result = await generateText({
        model,
        system: options?.system,
        prompt,
        maxOutputTokens: options?.maxTokens ?? config.defaultMaxTokens,
        temperature: options?.temperature ?? config.defaultTemperature ?? 0,
        stopSequences: options?.stopSequences,
        abortSignal: options?.abortSignal,
        maxRetries: options?.maxRetries,
      })
      addUsage(
        result.usage as Record<string, unknown> | undefined,
        result.providerMetadata as Record<string, unknown> | undefined,
        options
      )
      return result.text
    },
    async *stream(prompt, options) {
      const [model, { streamText }] = await Promise.all([getModel(), import("ai")])
      const terminal = createTextStreamTerminal()
      const result = streamText({
        onError: terminal.onError,
        model,
        system: options?.system,
        prompt,
        maxOutputTokens: options?.maxTokens ?? config.defaultMaxTokens,
        temperature: options?.temperature ?? config.defaultTemperature ?? 0,
        stopSequences: options?.stopSequences,
        abortSignal: options?.abortSignal,
        maxRetries: options?.maxRetries,
        // Renderer callers reach this client too: a failed or stopped stream
        // must not leak the SDK's tracing promise (see webview-safe-telemetry).
        telemetry: webviewSafeTelemetry(),
      })
      for await (const delta of result.textStream) {
        yield delta
      }
      // Usage settles only after the stream finishes; awaiting it here keeps
      // the cumulative snapshot correct for getUsageSnapshot() callers.
      // (`usage` is a PromiseLike without .catch — wrap before swallowing.)
      addUsage(
        (await Promise.resolve(result.usage).catch(() => undefined)) as
          Record<string, unknown> | undefined,
        (await Promise.resolve(result.providerMetadata).catch(() => undefined)) as
          Record<string, unknown> | undefined,
        options
      )
      const reason = await terminal.finish(result, options?.abortSignal)
      if (reason !== "stop") throw new TextStreamFinishError(reason)
    },
    getUsageSnapshot() {
      return { ...usage }
    },
  }
}

/**
 * Back-compat alias for the original Anthropic-only factory. Prefer
 * {@link createLlmClient} for new code — the underlying implementation is
 * the same.
 */
export const createAnthropicLlmClient = createLlmClient

/**
 * The domain-neutral parser is shared by evaluation and memory through
 * `@cognia/primitives`. Distill callers keep their existing entry point.
 */
export { extractJson } from "@cognia/primitives/extract-json"
