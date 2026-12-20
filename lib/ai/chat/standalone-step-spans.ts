// Each model call of a standalone (in-webview) chat turn, as its own span.
//
// The standalone engine runs the AI SDK's agent loop in the webview: per
// attempt (a routing candidate, or a same-provider retry) one or more provider
// calls, with tool calls between them. The trace held the turn root, the tool
// spans and a provider span per attempt that FAILED — a served attempt was one
// turn-level provider span, so the calls inside it, their latency and their
// tokens could not be told apart.
//
// The stream bounds each call (`start-step` … `finish-step`, with the call's
// own usage, served model and finish reason). This recorder turns each pair
// into one `chat` child of the turn root naming the candidate it went to. The
// span carries no content. It is a COMPONENT of the root
// (`metadata.accountingScope`): the root already reports the turn's usage, so
// the accounting folds the calls into it instead of counting them again.
//
// Unlike the sidecar's copy of the same spans
// (`sidecar/src/runtimes/ai-sdk/step-spans.ts`), these are the only record of
// the calls — the webview registers no AI SDK telemetry — so they export like
// any other renderer span.

import { emitFinishedSpan, providerNameFromId } from "@cognia/agent-trace"
import type { SpanUsage } from "@cognia/plugin-contract/types/agent-trace/span"

import { normalizeUsageBlock, type RawProviderUsage } from "./usage-normalize"

export interface StandaloneStepSpanOptions {
  sessionId: string
  /** The turn root's trace and span; without both nothing is recorded. */
  traceId?: string
  parentSpanId?: string
  /** The candidate this attempt went to. */
  providerId: string
  requestModel: string
  /** 1-based attempt of the turn: a routing fallback and a same-provider retry each start one. */
  attempt: number
  /** The candidate is a routing fallback, not the send's first choice. */
  fallback: boolean
  now?: () => number
}

/**
 * How an attempt's stream ended, for the call it left open:
 *
 * - `ended`: drained without closing the call — `incomplete` (`stream_ended`);
 * - `stopped`: the user's Stop — `incomplete` (`aborted`);
 * - `refused`: a plugin interceptor refused the turn — `incomplete` (`refused`);
 * - `failed`: the provider failed it. Nothing is emitted: the engine records
 *   the failed attempt against its candidate (`recordProviderOutcome`), whose
 *   span is the record of that call. A second one would show it twice.
 */
export type StandaloneAttemptEnd = "ended" | "stopped" | "refused" | "failed"

export interface StandaloneStepSpans {
  /** Feed every part of the attempt's stream, in order. */
  observe(part: unknown): void
  /** The attempt is over. Idempotent. */
  settle(end: StandaloneAttemptEnd): void
}

const NOOP: StandaloneStepSpans = { observe() {}, settle() {} }

interface OpenCall {
  startTime: number
  index: number
}

type CallEnd =
  | { status: "ok"; finishReason?: string }
  | { status: "error"; errorType: string; finishReason?: string }
  | { status: "incomplete"; reason: string }

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0

/**
 * One call's usage in the turn's terms (`inputTokens` without the cache tiers,
 * which the AI SDK v7 total includes), or undefined when none was reported.
 */
export function standaloneCallUsage(value: unknown): SpanUsage | undefined {
  const usage = record(value)
  if (Object.keys(usage).length === 0) return undefined
  const block = normalizeUsageBlock({ ...record(usage.raw), ...usage } as RawProviderUsage)
  const fiveMinutes = count(block.cache_creation?.ephemeral_5m_input_tokens)
  const oneHour = count(block.cache_creation?.ephemeral_1h_input_tokens)
  return {
    inputTokens: count(block.input_tokens),
    outputTokens: count(block.output_tokens),
    cacheReadTokens: count(block.cache_read_input_tokens),
    cacheCreationTokens: count(block.cache_creation_input_tokens),
    ...(fiveMinutes > 0 || oneHour > 0
      ? { cacheCreation5mTokens: fiveMinutes, cacheCreation1hTokens: oneHour }
      : {}),
  }
}

/** Steps are numbered across the turn, so a retried attempt's calls follow the first one's. */
export function createStandaloneStepSpans(
  options: StandaloneStepSpanOptions,
  counter: { steps: number }
): StandaloneStepSpans {
  const { traceId, parentSpanId, sessionId, providerId } = options
  // A call that cannot sit under its turn would be a phantom trace of its own.
  if (!traceId || !parentSpanId || !sessionId) return NOOP
  const now = options.now ?? Date.now
  let open: OpenCall | null = null

  const start = (): OpenCall => {
    counter.steps += 1
    return { startTime: now(), index: counter.steps }
  }

  const finish = (
    call: OpenCall,
    end: CallEnd,
    detail: { responseModel?: string; usage?: SpanUsage } = {}
  ): void => {
    const endTime = Math.max(call.startTime, now())
    const finishReasons =
      end.status === "incomplete"
        ? [end.reason]
        : end.finishReason !== undefined
          ? [end.finishReason]
          : undefined
    try {
      emitFinishedSpan({
        traceId,
        parentSpanId,
        operationName: "chat",
        providerName: providerNameFromId(providerId),
        sessionId,
        surface: "chat",
        // The webview calls the provider itself.
        spanKind: "client",
        ...(options.requestModel ? { requestModel: options.requestModel } : {}),
        ...(detail.responseModel ? { responseModel: detail.responseModel } : {}),
        startTime: call.startTime,
        endTime,
        durationMs: endTime - call.startTime,
        ...(detail.usage ? { usage: detail.usage } : {}),
        status: end.status,
        ...(finishReasons ? { finishReasons } : {}),
        ...(end.status === "error" ? { errorType: end.errorType } : {}),
        metadata: {
          providerId,
          accountingScope: "component",
          stepIndex: call.index,
          attempt: options.attempt,
          ...(options.fallback ? { routingFallback: true } : {}),
        },
      })
    } catch {
      // A span must never break the turn it measures.
    }
  }

  return {
    observe(part) {
      const event = record(part)
      if (event.type === "start-step") {
        if (open) finish(open, { status: "incomplete", reason: "superseded" })
        open = start()
        return
      }
      if (event.type === "finish-step") {
        const call = open ?? start()
        open = null
        const finishReason = typeof event.finishReason === "string" ? event.finishReason : undefined
        const responseModel = record(event.response).modelId
        finish(
          call,
          finishReason === "error"
            ? { status: "error", errorType: "provider_error", finishReason }
            : { status: "ok", ...(finishReason ? { finishReason } : {}) },
          {
            ...(typeof responseModel === "string" && responseModel ? { responseModel } : {}),
            // The call's own usage; `totalUsage` would be the attempt's running sum.
            usage: standaloneCallUsage(event.usage),
          }
        )
        return
      }
      if (event.type === "abort" && open) {
        finish(open, { status: "incomplete", reason: "aborted" })
        open = null
      }
    },
    settle(end) {
      if (!open) return
      const call = open
      open = null
      if (end === "failed") return
      finish(call, {
        status: "incomplete",
        reason: end === "stopped" ? "aborted" : end === "refused" ? "refused" : "stream_ended",
      })
    },
  }
}
