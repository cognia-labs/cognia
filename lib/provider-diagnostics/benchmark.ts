/**
 * Paid text-generation and embedding diagnostic benchmarks.
 *
 * Runs standardized, PII-gated prompts against resolved models to measure TTFT,
 * throughput, token usage, and estimated cost.
 */

import type { EmbeddingModel, LanguageModel } from "ai"
import { embedMany, streamText } from "ai"
import { hasNoLeakingPii } from "@cognia/redact"
import type { ProviderBenchmarkMetrics, ProviderDiagnosticFailure } from "@cognia/provider-types"

import { beginLedgeredGeneration, usageOfResult } from "@/lib/ai/ledgered-model-call"
import { createTextStreamTerminal, TextStreamFinishError } from "@/lib/ai/text-stream-terminal"
import { failureForStatus } from "./probe"
import { webviewSafeTelemetry } from "@/lib/ai/webview-safe-telemetry"

/** Version identifier for the standardized text diagnostic prompt. */
export const PROVIDER_DIAGNOSTIC_TEXT_PROMPT_VERSION = "provider-diagnostics-text-v1"
/** Minimal deterministic prompt sent during text-generation latency and throughput benchmarks. */
export const PROVIDER_DIAGNOSTIC_TEXT_PROMPT =
  "Reply with exactly the single uppercase word PONG and no other text."
/** No sample asks for more output than this, whatever the preferences say. */
export const PROVIDER_DIAGNOSTIC_MAX_OUTPUT_TOKENS = 64
/** Version identifier for the standardized embedding diagnostic batch. */
export const PROVIDER_DIAGNOSTIC_EMBEDDING_PROMPT_VERSION = "provider-diagnostics-embedding-v1"
/** Fixed eight-item input batch sent during embedding throughput benchmarks. */
export const PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES = [
  "provider diagnostic alpha",
  "provider diagnostic bravo",
  "provider diagnostic charlie",
  "provider diagnostic delta",
  "provider diagnostic echo",
  "provider diagnostic foxtrot",
  "provider diagnostic golf",
  "provider diagnostic hotel",
] as const

/** Unit pricing rates used to estimate benchmark cost in USD. */
export interface ProviderDiagnosticPrice {
  inputPerMillionUsd: number
  outputPerMillionUsd: number
  version: string
}

/** Input options for executing a single text-generation diagnostic benchmark. */
export interface ProviderTextBenchmarkInput {
  deployment: { providerId: string; modelId: string }
  model?: LanguageModel
  maxOutputTokens: number
  signal?: AbortSignal
  price?: ProviderDiagnosticPrice
}

interface StreamUsage {
  inputTokens?: number
  outputTokens?: number
  /**
   * AI SDK 7 removed the deprecated top-level `reasoningTokens` mirror from
   * `LanguageModelUsage`; the details object is the only source now.
   */
  outputTokenDetails?: { reasoningTokens?: number }
}

interface StreamResult {
  finishReason: PromiseLike<string> | string
  textStream: AsyncIterable<string>
  usage: PromiseLike<StreamUsage> | StreamUsage
}

interface BenchmarkDependencies {
  streamTextImpl?: (options: {
    onError: (event: { error: unknown }) => void
    model?: LanguageModel
    prompt: string
    maxOutputTokens: number
    maxRetries: number
    abortSignal?: AbortSignal
  }) => StreamResult
  now?: () => number
  piiGate?: (text: string) => boolean
}

interface EmbeddingBenchmarkDependencies {
  embedManyImpl?: (options: {
    model?: EmbeddingModel
    values: string[]
    maxRetries: number
    abortSignal?: AbortSignal
  }) => Promise<{ embeddings: number[][]; usage?: { tokens?: number } }>
  now?: () => number
  piiGate?: (text: string) => boolean
}

/** Input options for executing a single embedding batch diagnostic benchmark. */
export interface ProviderEmbeddingBenchmarkInput {
  model?: EmbeddingModel
  signal?: AbortSignal
  price?: Pick<ProviderDiagnosticPrice, "inputPerMillionUsd" | "version">
}

/** Measured metrics and optional failure returned by an embedding diagnostic benchmark. */
export interface ProviderEmbeddingBenchmarkResult {
  promptVersion: typeof PROVIDER_DIAGNOSTIC_EMBEDDING_PROMPT_VERSION
  pricingVersion?: string
  metrics: ProviderBenchmarkMetrics
  failure?: ProviderDiagnosticFailure
}

/** Measured metrics and optional failure returned by a text-generation diagnostic benchmark. */
export interface ProviderTextBenchmarkResult {
  promptVersion: typeof PROVIDER_DIAGNOSTIC_TEXT_PROMPT_VERSION
  pricingVersion?: string
  metrics: ProviderBenchmarkMetrics
  failure?: ProviderDiagnosticFailure
}

function finiteTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.ceil(text.length / 4))
}

/** Execute a ledgered streaming text benchmark and compute latency, throughput, and cost metrics. */
export async function runProviderTextBenchmark(
  input: ProviderTextBenchmarkInput,
  dependencies: BenchmarkDependencies = {}
): Promise<ProviderTextBenchmarkResult> {
  const piiGate = dependencies.piiGate ?? hasNoLeakingPii
  if (!piiGate(PROVIDER_DIAGNOSTIC_TEXT_PROMPT)) {
    throw new Error("Provider diagnostic prompt failed the outbound PII gate")
  }
  if (!input.model && !dependencies.streamTextImpl) {
    throw new Error("Provider diagnostic benchmark requires a resolved model")
  }
  const now = dependencies.now ?? Date.now
  const maxOutputTokens = Math.min(
    PROVIDER_DIAGNOSTIC_MAX_OUTPUT_TOKENS,
    Math.max(1, input.maxOutputTokens)
  )
  const lease = await beginLedgeredGeneration({
    binding: {
      surface: "utilityLedger",
      origin: "utility",
      featureId: "provider-diagnostics",
      ...input.deployment,
      workspaceId: null,
    },
    prompt: PROVIDER_DIAGNOSTIC_TEXT_PROMPT,
    maxOutputTokens,
    signal: input.signal,
  })
  const startedAt = now()
  const terminal = createTextStreamTerminal()
  const commonOptions = {
    onError: terminal.onError,
    prompt: PROVIDER_DIAGNOSTIC_TEXT_PROMPT,
    maxOutputTokens,
    // A retry is a second paid request nobody confirmed.
    maxRetries: 0,
    ...lease?.options,
    abortSignal: input.signal,
  }
  let firstTextAt: number | undefined
  let firstTextEnd = 0
  let lastTextAt: number | undefined
  let output = ""
  let failure: ProviderDiagnosticFailure | undefined
  let failureCause: unknown
  let result: StreamResult | undefined
  try {
    result = dependencies.streamTextImpl
      ? dependencies.streamTextImpl({ ...commonOptions, model: input.model })
      : (streamText({
          ...commonOptions,
          model: input.model!,
          // A failed or cancelled probe must not leak the SDK's tracing promise
          // in the webview (see webview-safe-telemetry).
          telemetry: webviewSafeTelemetry(),
        }) as unknown as StreamResult)

    for await (const chunk of result.textStream) {
      const observedAt = now()
      output += chunk
      if (firstTextAt === undefined && chunk.trim().length > 0) {
        firstTextAt = observedAt
        firstTextEnd = output.length
      } else if (firstTextAt !== undefined && chunk.length > 0) {
        lastTextAt = observedAt
      }
    }
    await terminal.finish(result, input.signal)
    if (firstTextAt === undefined) {
      failure = {
        code: "invalid-response",
        retryable: true,
        message: "The stream ended without text.",
      }
    }
  } catch (error) {
    failureCause = error
    const status = (error as { statusCode?: number } | null)?.statusCode
    if (input.signal?.aborted) {
      failure = { code: "aborted", retryable: false, message: "Provider diagnostic was cancelled" }
    } else if (typeof status === "number") {
      failure = failureForStatus(status)
    } else if (
      error instanceof TextStreamFinishError ||
      (error instanceof Error && error.name === "AI_NoOutputGeneratedError")
    ) {
      failure = {
        code: "invalid-response",
        retryable: !(error instanceof TextStreamFinishError && error.reason === "content-filter"),
        message: "The provider did not complete the diagnostic stream.",
      }
    } else {
      if (output) await lease?.unknown("stream_interrupted")
      else await lease?.failed(error)
      throw error
    }
  }
  const completedAt = now()
  const totalDurationMs = Math.max(0, completedAt - startedAt)
  const usage: StreamUsage = (await Promise.resolve(result?.usage).catch(() => undefined)) ?? {}
  if (lease) {
    const reported = usageOfResult(usage)
    if (failure) {
      if (!reported && (output || input.signal?.aborted)) await lease.unknown("stream_interrupted")
      else await lease.failed(failureCause ?? new Error(failure.code), reported)
    } else await lease.succeeded(reported)
  }
  const actualOutputTokens = finiteTokenCount(usage.outputTokens)
  const outputTokens = actualOutputTokens ?? estimateTokens(output)
  const actualInputTokens = finiteTokenCount(usage.inputTokens)
  const inputTokens = actualInputTokens ?? estimateTokens(PROVIDER_DIAGNOSTIC_TEXT_PROMPT)
  const reasoningTokens = finiteTokenCount(usage.outputTokenDetails?.reasoningTokens)
  const generationDurationMs =
    firstTextAt === undefined ? undefined : Math.max(0, completedAt - firstTextAt)
  const estimatedCostUsd = input.price
    ? ((inputTokens ?? 0) * input.price.inputPerMillionUsd +
        outputTokens * input.price.outputPerMillionUsd) /
      1_000_000
    : undefined

  return {
    promptVersion: PROVIDER_DIAGNOSTIC_TEXT_PROMPT_VERSION,
    ...(failure ? { failure } : {}),
    ...(input.price ? { pricingVersion: input.price.version } : {}),
    metrics: {
      ...(firstTextAt === undefined ? {} : { ttftMs: Math.max(0, firstTextAt - startedAt) }),
      totalDurationMs,
      ...(generationDurationMs === undefined ? {} : { generationDurationMs }),
      // Output includes reasoning before visible text, so count the full request.
      ...(!failure && totalDurationMs > 0 && outputTokens > 0
        ? { outputTokensPerSecond: outputTokens / (totalDurationMs / 1_000) }
        : {}),
      ...(actualOutputTokens === undefined ? { outputTokensEstimated: true } : {}),
      // A single chunk has no observable emission interval. The first block
      // arrived before the interval and any terminal/usage delay follows it.
      ...(!failure &&
      firstTextAt !== undefined &&
      lastTextAt !== undefined &&
      lastTextAt > firstTextAt
        ? {
            visibleCharactersPerSecond:
              (Array.from(output.slice(firstTextEnd)).length * 1000) / (lastTextAt - firstTextAt),
          }
        : {}),
      inputTokens,
      outputTokens,
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      usageEstimated: actualOutputTokens === undefined || actualInputTokens === undefined,
      ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    },
  }
}

/** Execute an embedding batch benchmark, validate returned vectors, and compute throughput and cost metrics. */
export async function runProviderEmbeddingBenchmark(
  input: ProviderEmbeddingBenchmarkInput,
  dependencies: EmbeddingBenchmarkDependencies = {}
): Promise<ProviderEmbeddingBenchmarkResult> {
  const piiGate = dependencies.piiGate ?? hasNoLeakingPii
  if (!PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES.every((value) => piiGate(value))) {
    throw new Error("Provider diagnostic embedding payload failed the outbound PII gate")
  }
  if (!input.model && !dependencies.embedManyImpl) {
    throw new Error("Provider diagnostic embedding benchmark requires a resolved model")
  }
  const now = dependencies.now ?? Date.now
  const startedAt = now()
  const embeddingOptions = {
    values: [...PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES],
    maxRetries: 0,
    abortSignal: input.signal,
  }
  const result = dependencies.embedManyImpl
    ? await dependencies.embedManyImpl({ ...embeddingOptions, model: input.model })
    : await embedMany({ ...embeddingOptions, model: input.model! })
  const completedAt = now()
  const durationMs = Math.max(0, completedAt - startedAt)
  const inputTokens = finiteTokenCount(result.usage?.tokens)
  const estimatedInputTokens = PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES.reduce(
    (total, value) => total + estimateTokens(value),
    0
  )
  const effectiveInputTokens = inputTokens ?? estimatedInputTokens
  const count = result.embeddings.length
  const dimensions = result.embeddings[0]?.length
  const valid =
    count === PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES.length &&
    dimensions > 0 &&
    result.embeddings.every(
      (vector) => vector.length === dimensions && vector.every(Number.isFinite)
    )
  const estimatedCostUsd = input.price
    ? (effectiveInputTokens * input.price.inputPerMillionUsd) / 1_000_000
    : undefined
  return {
    promptVersion: PROVIDER_DIAGNOSTIC_EMBEDDING_PROMPT_VERSION,
    ...(valid
      ? {}
      : {
          failure: {
            code: "invalid-response" as const,
            retryable: true,
            message: `Received ${count} of ${PROVIDER_DIAGNOSTIC_EMBEDDING_VALUES.length} embeddings. Expected finite vectors of equal, positive dimension.`,
          },
        }),
    ...(input.price ? { pricingVersion: input.price.version } : {}),
    metrics: {
      totalDurationMs: durationMs,
      inputTokens: effectiveInputTokens,
      usageEstimated: inputTokens === undefined,
      embeddingBatchSize: count,
      ...(valid && durationMs > 0
        ? {
            embeddingItemsPerSecond: count / (durationMs / 1_000),
          }
        : {}),
      ...(valid ? { embeddingDimensions: dimensions } : {}),
      ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
    },
  }
}
