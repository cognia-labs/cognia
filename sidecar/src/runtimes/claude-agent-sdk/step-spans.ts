// Each model call of a Claude Agent SDK turn, as its own `chat` span
// (audit F05 follow-up).
//
// `traceAsyncIterable` wraps the whole Claude query as one `invoke_agent` span,
// which hid how many provider API calls ran inside a multi-step tool loop,
// each call's latency, served model, stop reason, retries and token split.
//
// Unlike the AI SDK rail (whose sidecar NodeSDK exports per-step spans on its
// own), the Claude Agent SDK rail emits no sidecar OTel step spans, so these
// repatriated `chat` spans are NOT marked `localOnly`: the renderer stores
// them locally and exports metadata-only copies to Langfuse / PostHog / OTLP,
// marked `accountingScope: "component"` so turn-level accounting folds them
// into the root without double-counting.

import { classifyTurnResult } from "@cognia/agent-config-types/turn-outcome"
import {
  SPAN_ACCOUNTING_SCOPE_ATTRIBUTE,
  SPAN_USAGE_ATTRIBUTE,
  emitFinishedLocalSpan,
  randomSpanId,
  type LocalSpanEnd,
  type TraceIterableOptions,
} from "../../platform/telemetry/local-spans.ts"
import { normalizeUsageBlock } from "../../providers/usage-normalize.ts"
import type { StepSpanUsage } from "../common/step-span-types.ts"

export interface ClaudeStepSpanRecorderOptions {
  /** Frame sink; without it, or without a `traceparent`, nothing is recorded. */
  emit: ((frame: Record<string, unknown>) => void) | undefined
  sessionId: unknown
  /** The turn root's W3C traceparent, echoed back verbatim. */
  traceparent: unknown
  /** The provider id serving the Claude SDK rail (usually `"anthropic"`). */
  provider?: string
  /** Dynamic requested-model getter so mid-session `setModel` updates apply per call. */
  requestModel?: () => string | undefined
  now?: () => number
}

export interface ClaudeStepSpanRecorder {
  /** Feed every event yielded by the Claude Agent SDK `Query` in order. */
  observe(event: unknown): void
  /** The query ended without flushing (iterator drained or threw). Idempotent. */
  settle(end: { cancelled: boolean; error?: unknown }): void
}

const NOOP: ClaudeStepSpanRecorder = { observe() {}, settle() {} }

const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/
const SAFE_MODEL_RE = /^[A-Za-z0-9_.:/@+-]{1,128}$/

const USAGE_TOKEN_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "cache_creation",
  "inputTokens",
  "outputTokens",
  "promptTokens",
  "completionTokens",
] as const

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function sanitizeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return SAFE_CODE_RE.test(trimmed) ? trimmed : undefined
}

function sanitizeModelId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!SAFE_MODEL_RE.test(trimmed)) return undefined
  if (trimmed.includes("://") || trimmed.includes("\\")) return undefined
  if (/^[/~.]/.test(trimmed) || /^[A-Za-z]:\//.test(trimmed)) return undefined
  return trimmed
}

function httpStatusOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined
}

function usageFromRaw(value: unknown): StepSpanUsage | undefined {
  const raw = asRecord(value)
  if (!USAGE_TOKEN_KEYS.some((key) => raw[key] !== undefined)) return undefined
  const block = normalizeUsageBlock(raw)
  const split = asRecord(block.cache_creation)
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

function mergeUsage(
  base: StepSpanUsage | undefined,
  next: StepSpanUsage | undefined
): StepSpanUsage | undefined {
  if (!base) return next
  if (!next) return base
  return {
    inputTokens: Math.max(base.inputTokens, next.inputTokens),
    outputTokens: Math.max(base.outputTokens, next.outputTokens),
    cacheReadTokens: Math.max(base.cacheReadTokens, next.cacheReadTokens),
    cacheCreationTokens: Math.max(base.cacheCreationTokens, next.cacheCreationTokens),
    ...(base.cacheCreation5mTokens !== undefined || next.cacheCreation5mTokens !== undefined
      ? {
          cacheCreation5mTokens: Math.max(
            base.cacheCreation5mTokens ?? 0,
            next.cacheCreation5mTokens ?? 0
          ),
        }
      : {}),
    ...(base.cacheCreation1hTokens !== undefined || next.cacheCreation1hTokens !== undefined
      ? {
          cacheCreation1hTokens: Math.max(
            base.cacheCreation1hTokens ?? 0,
            next.cacheCreation1hTokens ?? 0
          ),
        }
      : {}),
  }
}

interface OpenCall {
  spanId: string
  messageId?: string
  index: number
  startTime: number
  endTime?: number
  streamEndLocked: boolean
  requestModel?: string
  responseModel?: string
  finishReason?: string
  usage?: StepSpanUsage
  completed: boolean
  aborted: boolean
  assistantError?: string
  httpStatus?: number
}

function isAbortError(error: unknown): boolean {
  return asRecord(error).name === "AbortError"
}

function errorDetailOf(error: unknown): { errorType: string; httpStatus?: number } {
  const rec = asRecord(error)
  const code = sanitizeCode(rec.code) ?? sanitizeCode(rec.name) ?? "provider_error"
  const status = httpStatusOf(rec.statusCode ?? rec.status)
  return {
    errorType: code,
    ...(status !== undefined ? { httpStatus: status } : {}),
  }
}

export function createClaudeStepSpanRecorder(
  options: ClaudeStepSpanRecorderOptions
): ClaudeStepSpanRecorder {
  const { emit: sink, sessionId, traceparent } = options
  if (typeof sink !== "function" || typeof traceparent !== "string" || !traceparent) return NOOP
  const emit: TraceIterableOptions["emit"] = (frame) => sink({ ...frame })
  const provider = options.provider || "anthropic"
  const readRequestModel = () => sanitizeModelId(options.requestModel?.())
  const now = options.now ?? Date.now

  let open: OpenCall | null = null
  let steps = 0
  let lastBoundaryAt = now()
  let sawCompletedCallSinceBoundary = false
  const emittedIds = new Set<string>()

  const startCall = (startTime: number, messageId?: string): OpenCall => {
    steps += 1
    return {
      spanId: randomSpanId(),
      messageId,
      index: steps,
      startTime,
      streamEndLocked: false,
      requestModel: readRequestModel(),
      completed: false,
      aborted: false,
    }
  }

  const flushCall = (call: OpenCall, end: LocalSpanEnd): void => {
    if (call.messageId) emittedIds.add(call.messageId)
    const endTime = Math.max(call.startTime, call.endTime ?? now())
    lastBoundaryAt = endTime
    if (end.kind === "ok") sawCompletedCallSinceBoundary = true
    emitFinishedLocalSpan(
      emit,
      {
        sessionId,
        traceparent,
        spanId: call.spanId,
        name: "gen_ai.chat",
        operationName: "chat",
        providerName: provider,
        startTime: call.startTime,
        endTime,
        attributes: {
          "gen_ai.operation.name": "chat",
          ...(call.requestModel ? { "gen_ai.request.model": call.requestModel } : {}),
          ...(call.responseModel ? { "gen_ai.response.model": call.responseModel } : {}),
          ...(call.finishReason ? { "gen_ai.response.finish_reasons": [call.finishReason] } : {}),
          ...(call.httpStatus !== undefined
            ? { "http.response.status_code": call.httpStatus }
            : {}),
          "cognia.step.index": call.index,
          ...(call.usage ? { [SPAN_USAGE_ATTRIBUTE]: call.usage } : {}),
          [SPAN_ACCOUNTING_SCOPE_ATTRIBUTE]: "component",
        },
      },
      end
    )
  }

  const flushOpen = (fallbackEnd: LocalSpanEnd): void => {
    const call = open
    if (!call) return
    open = null
    if (call.assistantError) {
      flushCall(call, { kind: "failed", errorType: call.assistantError })
    } else if (call.aborted) {
      flushCall(call, { kind: "incomplete", reason: "aborted_streaming" })
    } else {
      flushCall(call, fallbackEnd)
    }
  }

  return {
    observe(raw) {
      const evt = asRecord(raw)
      // Subagent frames belong to nested Task invocations, not this turn's own model loop.
      if (typeof evt.parent_tool_use_id === "string" && evt.parent_tool_use_id.length > 0) return

      if (evt.type === "system" && evt.subtype === "api_retry") {
        const errorType = sanitizeCode(evt.error) ?? "api_retry"
        const status = httpStatusOf(evt.error_status)
        if (open) {
          if (status !== undefined) open.httpStatus = status
          flushOpen({ kind: "failed", errorType })
        } else {
          const failedCall = startCall(lastBoundaryAt)
          failedCall.endTime = now()
          if (status !== undefined) failedCall.httpStatus = status
          flushCall(failedCall, { kind: "failed", errorType })
        }
        sawCompletedCallSinceBoundary = false
        lastBoundaryAt = now()
        return
      }

      if (evt.type === "stream_event") {
        const inner = asRecord(evt.event)
        if (inner.type === "message_start") {
          const message = asRecord(inner.message)
          const id = typeof message.id === "string" && message.id ? message.id : undefined
          if (id && emittedIds.has(id)) return
          if (open && (!id || open.messageId !== id)) {
            flushOpen(
              open.completed ? { kind: "ok" } : { kind: "incomplete", reason: "superseded" }
            )
          }
          if (!open) open = startCall(now(), id)
          const responseModel = sanitizeModelId(message.model)
          if (responseModel) open.responseModel = responseModel
          open.usage = mergeUsage(open.usage, usageFromRaw(message.usage))
          return
        }
        if (inner.type === "message_delta" && open) {
          const delta = asRecord(inner.delta)
          const reason = sanitizeCode(delta.stop_reason)
          if (reason) open.finishReason = reason
          open.usage = mergeUsage(open.usage, usageFromRaw(inner.usage))
          open.endTime = now()
          return
        }
        if (inner.type === "message_stop" && open) {
          open.endTime = now()
          open.streamEndLocked = true
          open.completed = true
          return
        }
        return
      }

      if (evt.type === "assistant") {
        const message = asRecord(evt.message)
        const id = typeof message.id === "string" && message.id ? message.id : undefined
        if (id && emittedIds.has(id)) return
        if (
          open &&
          (!id ||
            (open.messageId !== undefined && open.messageId !== id) ||
            (open.messageId === undefined && open.completed))
        ) {
          flushOpen(open.completed ? { kind: "ok" } : { kind: "incomplete", reason: "superseded" })
        }
        if (!open) {
          open = startCall(lastBoundaryAt, id)
        } else if (id && !open.messageId) {
          open.messageId = id
        }
        const responseModel = sanitizeModelId(message.model)
        if (responseModel) open.responseModel = responseModel
        const stopReason = sanitizeCode(message.stop_reason)
        if (stopReason) open.finishReason = stopReason
        open.usage = mergeUsage(open.usage, usageFromRaw(message.usage))
        if (!open.streamEndLocked) open.endTime = now()
        const assistantErr = sanitizeCode(evt.error)
        if (assistantErr) {
          open.assistantError = assistantErr
          open.completed = false
        } else if (evt.aborted === true) {
          open.aborted = true
          open.completed = false
        } else if (stopReason) {
          open.completed = true
        }
        return
      }

      if (evt.type === "user") {
        if (open) {
          flushOpen(open.completed ? { kind: "ok" } : { kind: "incomplete", reason: "interrupted" })
        }
        sawCompletedCallSinceBoundary = false
        lastBoundaryAt = now()
        return
      }

      if (evt.type === "result") {
        const outcome = classifyTurnResult(evt)
        const status = httpStatusOf(evt.api_error_status)
        if (open) {
          if (open.assistantError) {
            if (status !== undefined) open.httpStatus = status
            flushOpen({ kind: "failed", errorType: open.assistantError })
          } else if (open.aborted) {
            flushOpen({ kind: "incomplete", reason: "aborted_streaming" })
          } else if (open.completed) {
            // The model call finished before a later tool/hook failed the turn.
            flushOpen({ kind: "ok" })
          } else if (outcome.kind === "failed") {
            if (status !== undefined) open.httpStatus = status
            flushOpen({
              kind: "failed",
              errorType: sanitizeCode(outcome.reason) ?? "provider_error",
            })
          } else if (outcome.kind === "incomplete") {
            flushOpen({
              kind: "incomplete",
              reason: sanitizeCode(outcome.reason) ?? "incomplete",
            })
          } else {
            flushOpen({ kind: "incomplete", reason: "result_received" })
          }
        } else if (outcome.kind === "failed" && !sawCompletedCallSinceBoundary) {
          // Pre-stream HTTP error (401/404/429/500) before any `message_start`.
          const failedCall = startCall(lastBoundaryAt)
          failedCall.endTime = now()
          if (status !== undefined) failedCall.httpStatus = status
          flushCall(failedCall, {
            kind: "failed",
            errorType: sanitizeCode(outcome.reason) ?? "provider_error",
          })
        }
        sawCompletedCallSinceBoundary = false
        lastBoundaryAt = now()
      }
    },

    settle({ cancelled, error }) {
      if (open) {
        if (open.assistantError) {
          flushOpen({ kind: "failed", errorType: open.assistantError })
        } else if (
          cancelled ||
          open.aborted ||
          (error !== undefined && error !== null && isAbortError(error))
        ) {
          flushOpen({ kind: "incomplete", reason: open.aborted ? "aborted_streaming" : "aborted" })
        } else if (error !== undefined && error !== null) {
          const failure = errorDetailOf(error)
          if (failure.httpStatus !== undefined) open.httpStatus = failure.httpStatus
          flushOpen({ kind: "failed", errorType: failure.errorType })
        } else if (open.completed) {
          flushOpen({ kind: "ok" })
        } else {
          flushOpen({ kind: "incomplete", reason: "stream_ended" })
        }
        return
      }
      if (
        !cancelled &&
        error !== undefined &&
        error !== null &&
        !isAbortError(error) &&
        !sawCompletedCallSinceBoundary
      ) {
        const failure = errorDetailOf(error)
        const failedCall = startCall(lastBoundaryAt)
        failedCall.endTime = now()
        if (failure.httpStatus !== undefined) failedCall.httpStatus = failure.httpStatus
        flushCall(failedCall, { kind: "failed", errorType: failure.errorType })
      }
    },
  }
}
