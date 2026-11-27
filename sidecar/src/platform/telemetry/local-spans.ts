// Spans repatriated to the renderer instead of exported.
//
// The sidecar's spans used to exist ONLY as OTLP, so a default install —
// which configures no collector — recorded nothing at all for the half of
// every turn that runs out-of-process. The renderer's waterfall showed a
// `chat` span with a multi-second gap in the middle and no way to see inside
// it.

import { randomBytes } from "node:crypto"

import { classifyTurnResult } from "@cognia/agent-config-types/turn-outcome"

import { overlay } from "../../shared/overlay.ts"

/**
 * Attributes a repatriated span carries when it ended without an error but did
 * not finish: the span is `incomplete`, and the reason says why. The frame has
 * no status field of its own, so these two keys are the wire contract the
 * renderer's `lib/agent-trace/sidecar-span-bridge.ts` reads (and strips back
 * out of the span's metadata).
 */
export const SPAN_OUTCOME_ATTRIBUTE = "cognia.span.outcome"
export const SPAN_OUTCOME_REASON_ATTRIBUTE = "cognia.span.outcome_reason"

/**
 * The rest of the wire contract for a repatriated model call; the frame has no
 * typed fields for these, so the bridge lifts them out of the attributes:
 *
 * - `SPAN_USAGE_ATTRIBUTE`: the call's token usage in the renderer's
 *   `SpanUsage` terms (`inputTokens` EXCLUDES cache reads and writes, which are
 *   `cacheReadTokens` / `cacheCreationTokens` beside it).
 * - `SPAN_ACCOUNTING_SCOPE_ATTRIBUTE`: `"component"` — the call is one part of
 *   the turn whose root already reports the whole turn's usage, so the
 *   accounting folds it into the root instead of adding it.
 * - `SPAN_LOCAL_ATTRIBUTE`: `true` — the span is a local mirror. The AI SDK's
 *   own spans are what this process exports; the renderer keeps this copy in
 *   its local store and must not export it again.
 *
 * Model ids and finish reasons travel under their OpenTelemetry GenAI names
 * (`gen_ai.request.model`, `gen_ai.response.model`,
 * `gen_ai.response.finish_reasons`).
 */
export const SPAN_USAGE_ATTRIBUTE = "cognia.span.usage"
export const SPAN_ACCOUNTING_SCOPE_ATTRIBUTE = "cognia.accounting.scope"
export const SPAN_LOCAL_ATTRIBUTE = "cognia.span.local"

/** The `agent_trace_span` frame fields, minus `type`. */
export interface LocalSpan {
  sessionId: unknown
  traceparent: unknown
  spanId: string
  name: string
  operationName: string
  providerName: string
  startTime: number
  endTime: number
  durationMs: number
  attributes: unknown
  errorType?: string
  errorMessage?: string
}

export interface TraceIterableOptions {
  /** Sends one frame to the renderer; without it nothing is measured. */
  emit?: (event: { type: "agent_trace_span" } & LocalSpan) => void
  sessionId?: unknown
  operationName?: string
  providerName?: string
  /**
   * The iterable yields SDK messages whose `result` frame says how the turn
   * ended (default `true` — the wrapper exists for the Agent SDK's query). The
   * span then settles from the last such frame (`classifyTurnResult`) instead
   * of from the stream merely ending: a failed frame is an error, a ceiling or
   * a stop is `incomplete`, and no frame at all is `incomplete` (`no_result`).
   * `false` for any other iterable, which is `ok` when it runs to its end.
   */
  resultFrames?: boolean
}

/** How the measured work ended. */
export type LocalSpanEnd =
  | { kind: "ok" }
  | { kind: "failed"; errorType: string; errorMessage?: string }
  | { kind: "incomplete"; reason: string }

/**
 * Random lower-case hex, for a locally-minted span id. `randomUUID` is not
 * usable here: OTLP span ids are 8 bytes, not 16.
 */
export function randomSpanId(): string {
  const bytes = randomBytes(8)
  let out = ""
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

/**
 * Emit one finished sidecar span back to the renderer.
 *
 * The `traceparent` is echoed back verbatim rather than parsed here: the
 * renderer minted it and already owns a parser (`lib/agent-trace/trace-context`),
 * so echoing keeps exactly one implementation of the W3C wire format.
 */
function emitLocalSpan(emit: TraceIterableOptions["emit"], span: LocalSpan): void {
  if (typeof emit !== "function") return
  try {
    emit({ type: "agent_trace_span", ...span })
  } catch {
    // A span must never break the stream it was measuring.
  }
}

/** A thrown error: an abort is a stop (`incomplete`), anything else a failure. */
function thrownEnd(error: unknown): LocalSpanEnd {
  const failure = error as { name?: unknown; message?: unknown }
  if (failure?.name === "AbortError") return { kind: "incomplete", reason: "aborted" }
  return {
    kind: "failed",
    errorType: failure?.name ? String(failure.name) : "sidecar_error",
    errorMessage: String(failure?.message ?? error),
  }
}

function isResultFrame(item: unknown): boolean {
  return item !== null && typeof item === "object" && (item as { type?: unknown }).type === "result"
}

/**
 * The end of a stream of SDK messages, read off its last `result` frame. Only
 * the failure CODE is kept — a frame's error text can echo the prompt.
 */
function resultEnd(result: unknown): LocalSpanEnd {
  const outcome = classifyTurnResult(result)
  if (outcome.kind === "completed") return { kind: "ok" }
  if (outcome.kind === "failed") return { kind: "failed", errorType: outcome.reason }
  return { kind: "incomplete", reason: outcome.reason }
}

/**
 * Emit one span whose work the caller measured itself — a model call bounded
 * by the stream's own step events rather than by an iterable this module
 * wraps. `end` settles it exactly as {@link traceAsyncIterable} settles its
 * span. Never throws.
 */
export function emitFinishedLocalSpan(
  emit: TraceIterableOptions["emit"],
  span: Omit<LocalSpan, "attributes" | "errorType" | "errorMessage" | "durationMs"> & {
    attributes: Record<string, unknown>
  },
  end: LocalSpanEnd
): void {
  emitLocalSpan(emit, {
    ...span,
    durationMs: Math.max(0, span.endTime - span.startTime),
    ...endFields(end, span.attributes),
  })
}

function endFields(
  end: LocalSpanEnd,
  attributes: unknown
): Pick<LocalSpan, "attributes" | "errorType" | "errorMessage"> {
  if (end.kind === "failed") {
    return {
      attributes,
      errorType: end.errorType,
      ...(end.errorMessage !== undefined ? { errorMessage: end.errorMessage } : {}),
    }
  }
  if (end.kind === "incomplete") {
    const base =
      attributes !== null && typeof attributes === "object" && !Array.isArray(attributes)
        ? (attributes as Record<string, unknown>)
        : {}
    return {
      attributes: {
        ...base,
        [SPAN_OUTCOME_ATTRIBUTE]: "incomplete",
        [SPAN_OUTCOME_REASON_ATTRIBUTE]: end.reason,
      },
    }
  }
  return { attributes }
}

/**
 * Wrap an async iterable so the work it drives is measured and repatriated
 * through `options.emit`. AI SDK spans are exported by the sidecar; manually
 * wrapped Anthropic spans are owned by the renderer so they are never
 * exported twice. With no emitter the iterable is returned untouched, so
 * there is no proxy on the hot path.
 *
 * The span ends the way the work did, not merely when the stream stopped: a
 * consumer that stops reading before the work finished leaves it `incomplete`
 * (`consumer_closed`), a stream of SDK messages (`resultFrames`) settles from
 * its last `result` frame, and one that ends without any is `incomplete`
 * (`no_result`).
 */
export function traceAsyncIterable<I extends AsyncIterable<unknown>>(
  name: string,
  traceparent: unknown,
  attributes: unknown,
  iterable: I,
  options: TraceIterableOptions = {}
): I {
  const localEmit = options.emit
  if (typeof localEmit !== "function") return iterable
  const resultFrames = options.resultFrames ?? true
  const startTime = Date.now()
  const spanId = randomSpanId()
  let ended = false
  const finish = (end: LocalSpanEnd): void => {
    if (ended) return
    ended = true
    const endTime = Date.now()
    emitLocalSpan(localEmit, {
      sessionId: options.sessionId,
      traceparent,
      spanId,
      name,
      operationName: options.operationName ?? "invoke_agent",
      providerName: options.providerName ?? "anthropic",
      startTime,
      endTime,
      durationMs: Math.max(0, endTime - startTime),
      ...endFields(end, attributes),
    })
  }
  return overlay(iterable, {
    [Symbol.asyncIterator]: async function* () {
      let lastResult: unknown
      let drained = false
      try {
        for await (const item of iterable) {
          if (resultFrames && isResultFrame(item)) lastResult = item
          yield item
        }
        drained = true
      } catch (error) {
        finish(thrownEnd(error))
        throw error
      } finally {
        if (lastResult !== undefined) finish(resultEnd(lastResult))
        else if (!drained) finish({ kind: "incomplete", reason: "consumer_closed" })
        else if (resultFrames) finish({ kind: "incomplete", reason: "no_result" })
        else finish({ kind: "ok" })
      }
    },
  })
}
