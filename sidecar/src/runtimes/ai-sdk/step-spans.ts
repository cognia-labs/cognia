// Each model call of an AI SDK turn, repatriated as its own local span.
//
// One turn of this runtime is a chain of provider calls: the AI SDK's agent
// loop calls the model, runs the tools it asked for, and calls it again, over
// one or more legs. The renderer's waterfall showed the turn root and its tool
// spans with the model calls only as unlabelled gaps between them, and the
// turn's tokens as one number on the root. The AI SDK measures every call
// (`ai.streamText.doStream`), but those spans only leave this process through
// its OpenTelemetry destinations, which a default install does not configure.
//
// The stream already bounds each call: `start-step` opens it and `finish-step`
// closes it with the call's own usage, served model and finish reason. This
// recorder turns that pair into one `chat` span and sends it back over the
// `agent_trace_span` frame (`lib/agent-trace/sidecar-span-bridge.ts`), under
// the turn's root. It carries no content — no prompt, output, tool arguments
// or provider error text, only ids, counts and codes — and is marked:
//
// - a COMPONENT of the root (`cognia.accounting.scope`): the root already
//   reports the turn's usage, so the accounting folds the calls into it rather
//   than counting every token twice;
// - LOCAL (`cognia.span.local`): the AI SDK's own spans are what this process
//   exports, so the renderer keeps this copy out of its remote exporters.
//
// Tool calls are not repatriated here: the renderer derives an `execute_tool`
// span for every tool call of every engine from the chat stream itself.

import { createHash } from "node:crypto"
import {
  SPAN_ACCOUNTING_SCOPE_ATTRIBUTE,
  SPAN_LOCAL_ATTRIBUTE,
  SPAN_USAGE_ATTRIBUTE,
  emitFinishedLocalSpan,
  randomSpanId,
  type LocalSpanEnd,
  type TraceIterableOptions,
} from "../../platform/telemetry/local-spans.ts"
import { normalizeUsageBlock } from "../../providers/usage-normalize.ts"
import type { StepSpanUsage } from "../common/step-span-types.ts"
import { record } from "./messages.ts"

export type { StepSpanUsage }

export interface StepSpanRecorderOptions {
  /** The runtime's frame sink; without it, or without a `traceparent`, nothing is recorded. */
  emit: ((frame: Record<string, unknown>) => void) | undefined
  sessionId: unknown
  /** The turn root's W3C traceparent, echoed back verbatim. */
  traceparent: unknown
  /** The provider id the calls go to. */
  provider: string
  /** The model a call requests, read when the call starts (a model switch lands on the next leg). */
  requestModel: () => string
  now?: () => number
}

export interface StepSpanRecorder {
  observeTools?: (tools: readonly Record<string, unknown>[]) => void
  /** Feed every `fullStream` part of a leg, in order. */
  observe(part: unknown): void
  /**
   * The leg's stream is done — drained, broken off or thrown. A call it left
   * open ends here: a stop is `incomplete` (`aborted`), a thrown error a
   * failure, and a stream that simply ended mid-call `incomplete`
   * (`stream_ended`). Idempotent; the recorder stays usable for the next leg.
   */
  settle(leg: { cancelled: boolean; error?: unknown }): void
}

interface Failure {
  errorType: string
  httpStatus?: number
}

interface OpenStep {
  spanId: string
  startTime: number
  index: number
  requestModel: string
  failure?: Failure
  toolDigest?: string
}

const NOOP: StepSpanRecorder = { observe() {}, settle() {} }

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * One call's usage, or undefined when the provider reported none. AI SDK v7
 * spells `inputTokens` as the whole prompt with the cache tiers beside it; the
 * normalizer takes the uncached part, as the turn's `result` does, so a call
 * and its turn are in the same terms. The provider's own block (`usage.raw`)
 * carries the cache-TTL split.
 */
export function stepSpanUsage(value: unknown): StepSpanUsage | undefined {
  const usage = record(value)
  if (Object.keys(usage).length === 0) return undefined
  const block = normalizeUsageBlock({ ...record(usage.raw), ...usage })
  const split = record(block.cache_creation)
  const fiveMinutes = count(split.ephemeral_5m_input_tokens)
  const oneHour = count(split.ephemeral_1h_input_tokens)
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

/** The failure CODE of a provider error — never its text, which can echo the prompt. */
function failureOf(error: unknown): Failure {
  const value = record(error)
  const name = typeof value.name === "string" && value.name ? value.name : "provider_error"
  const status = value.statusCode ?? value.status
  return {
    errorType: name,
    ...(typeof status === "number" && Number.isInteger(status) ? { httpStatus: status } : {}),
  }
}

function isAbort(error: unknown): boolean {
  return record(error).name === "AbortError"
}

export function createStepSpanRecorder(options: StepSpanRecorderOptions): StepSpanRecorder {
  const { emit: sink, sessionId, traceparent, provider } = options
  // A span the renderer cannot attach to the turn is dropped there; don't send it.
  if (typeof sink !== "function" || typeof traceparent !== "string" || !traceparent) return NOOP
  const emit: TraceIterableOptions["emit"] = (frame) => sink({ ...frame })
  const now = options.now ?? Date.now
  let open: OpenStep | null = null
  let steps = 0
  // The SDK prepares each call before its start-step part reaches the reader.
  const prepared: string[] = []

  const start = (): OpenStep => {
    steps += 1
    return {
      spanId: randomSpanId(),
      startTime: now(),
      index: steps,
      requestModel: options.requestModel(),
      toolDigest: prepared.shift(),
    }
  }

  const finish = (
    step: OpenStep,
    end: LocalSpanEnd,
    detail: { responseModel?: string; finishReason?: string; usage?: StepSpanUsage } = {}
  ): void => {
    const httpStatus = step.failure?.httpStatus
    emitFinishedLocalSpan(
      emit,
      {
        sessionId,
        traceparent,
        spanId: step.spanId,
        name: "gen_ai.chat",
        operationName: "chat",
        providerName: provider,
        startTime: step.startTime,
        endTime: Math.max(step.startTime, now()),
        attributes: {
          "gen_ai.operation.name": "chat",
          ...(step.requestModel ? { "gen_ai.request.model": step.requestModel } : {}),
          ...(detail.responseModel ? { "gen_ai.response.model": detail.responseModel } : {}),
          ...(detail.finishReason
            ? { "gen_ai.response.finish_reasons": [detail.finishReason] }
            : {}),
          ...(httpStatus !== undefined ? { "http.response.status_code": httpStatus } : {}),
          "cognia.step.index": step.index,
          ...(step.toolDigest ? { "cognia.tools.digest": step.toolDigest } : {}),
          ...(detail.usage ? { [SPAN_USAGE_ATTRIBUTE]: detail.usage } : {}),
          [SPAN_ACCOUNTING_SCOPE_ATTRIBUTE]: "component",
          [SPAN_LOCAL_ATTRIBUTE]: true,
        },
      },
      end
    )
  }

  const failed = (failure: Failure): LocalSpanEnd => ({
    kind: "failed",
    errorType: failure.errorType,
  })

  return {
    observeTools(tools) {
      const surface = tools.map(({ type, name, id, inputSchema }) => ({
        type,
        name,
        id,
        inputSchema,
      }))
      prepared.push("sha256:" + createHash("sha256").update(JSON.stringify(surface)).digest("hex"))
    },
    observe(part) {
      const event = record(part)
      switch (event.type) {
        case "start-step": {
          // A call the stream never closed before opening the next one.
          if (open) finish(open, { kind: "incomplete", reason: "superseded" })
          open = start()
          return
        }
        case "finish-step": {
          const step = open ?? start()
          open = null
          const finishReason =
            typeof event.finishReason === "string" ? event.finishReason : undefined
          const responseModel = record(event.response).modelId
          const end: LocalSpanEnd = step.failure
            ? failed(step.failure)
            : finishReason === "error"
              ? { kind: "failed", errorType: "provider_error" }
              : { kind: "ok" }
          finish(step, end, {
            ...(typeof responseModel === "string" && responseModel ? { responseModel } : {}),
            ...(finishReason ? { finishReason } : {}),
            // The step's own usage. `totalUsage` is the leg's running sum.
            usage: stepSpanUsage(event.usage),
          })
          return
        }
        case "error": {
          if (open && !open.failure) open.failure = failureOf(event.error)
          return
        }
        case "abort": {
          if (open) finish(open, { kind: "incomplete", reason: "aborted" })
          open = null
          return
        }
      }
    },
    settle({ cancelled, error }) {
      prepared.length = 0
      if (!open) return
      const step = open
      open = null
      if (cancelled || (error !== undefined && error !== null && isAbort(error))) {
        finish(step, { kind: "incomplete", reason: "aborted" })
      } else if (step.failure) {
        finish(step, failed(step.failure))
      } else if (error !== undefined && error !== null) {
        step.failure = failureOf(error)
        finish(step, failed(step.failure))
      } else {
        finish(step, { kind: "incomplete", reason: "stream_ended" })
      }
    },
  }
}
