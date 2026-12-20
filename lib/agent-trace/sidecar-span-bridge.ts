/**
 * Repatriate sidecar spans into the local `agentTraces` store.
 *
 * The sidecar measures the out-of-process half of every turn, but until now it
 * could only *export* those spans — through the OTel SDK, which only starts
 * when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set. A default install
 * configures no collector, so the renderer's waterfall showed a chat span with
 * a multi-second hole in the middle and nothing to put in it.
 *
 * `sidecar/src/platform/telemetry/local-spans.ts` now also emits each finished
 * span back over the existing `ClaudeEvent` channel. This module turns those
 * events into real spans through the ordinary emitter, so they land in Dexie,
 * the waterfall, and any configured OTLP export by exactly the same path as
 * renderer-side spans.
 *
 * Shaped after `lib/mcp/log-bridge.ts`, which does the same for `mcp_log`.
 */

import { onClaudeMessage } from "@/lib/ai/agent/execution/sidecar-client"
import { isAgentTraceSpanEvent, type AgentTraceSpanEvent } from "@cognia/agent-config-types"
import { emitFinishedSpan, providerNameFromId } from "@cognia/agent-trace"
import { LOCAL_ONLY_METADATA_KEY } from "@cognia/agent-trace/span-locality"
import type {
  AgentTraceSpan,
  SpanOperationName,
  SpanUsage,
} from "@cognia/plugin-contract/types/agent-trace/span"

import { parseTraceparent } from "./trace-context"

const KNOWN_OPERATIONS: ReadonlySet<string> = new Set([
  "invoke_agent",
  "execute_tool",
  "chat",
  "invoke_workflow",
  "retrieval",
  "embeddings",
])

function operationOf(event: AgentTraceSpanEvent): SpanOperationName {
  const name = event.operationName
  return name && KNOWN_OPERATIONS.has(name) ? (name as SpanOperationName) : "invoke_agent"
}

/**
 * The two attributes the sidecar puts on a span that ended without an error
 * but did not finish (`SPAN_OUTCOME_ATTRIBUTE` / `SPAN_OUTCOME_REASON_ATTRIBUTE`
 * in `sidecar/src/platform/telemetry/local-spans.ts`). The frame has no status
 * field, so these keys are the wire contract between the two.
 */
export const SIDECAR_SPAN_OUTCOME_ATTRIBUTE = "cognia.span.outcome"
export const SIDECAR_SPAN_OUTCOME_REASON_ATTRIBUTE = "cognia.span.outcome_reason"

/**
 * The keys a repatriated MODEL CALL carries (F05; `SPAN_USAGE_ATTRIBUTE`,
 * `SPAN_ACCOUNTING_SCOPE_ATTRIBUTE`, `SPAN_LOCAL_ATTRIBUTE` in the sidecar's
 * `local-spans.ts`, written by `sidecar/src/runtimes/ai-sdk/step-spans.ts`).
 * Like the outcome pair they encode typed span fields the frame does not have,
 * so they are lifted out of the attributes and never kept as metadata.
 */
export const SIDECAR_SPAN_USAGE_ATTRIBUTE = "cognia.span.usage"
export const SIDECAR_SPAN_ACCOUNTING_SCOPE_ATTRIBUTE = "cognia.accounting.scope"
export const SIDECAR_SPAN_LOCAL_ATTRIBUTE = "cognia.span.local"

/**
 * OpenTelemetry GenAI attributes with a typed home on the span. They stay in
 * the metadata as well: they are real attributes, not wire encodings.
 */
const REQUEST_MODEL_ATTRIBUTE = "gen_ai.request.model"
const RESPONSE_MODEL_ATTRIBUTE = "gen_ai.response.model"
const FINISH_REASONS_ATTRIBUTE = "gen_ai.response.finish_reasons"

/** Status, finish reason and the remaining attributes of a repatriated span. */
function settlementOf(event: AgentTraceSpanEvent): {
  status: "ok" | "error" | "incomplete"
  finishReasons?: string[]
  attributes: Record<string, unknown>
} {
  const {
    [SIDECAR_SPAN_OUTCOME_ATTRIBUTE]: outcome,
    [SIDECAR_SPAN_OUTCOME_REASON_ATTRIBUTE]: reason,
    ...attributes
  } = event.attributes ?? {}
  if (event.errorType) return { status: "error", attributes }
  if (outcome !== "incomplete") return { status: "ok", attributes }
  return {
    status: "incomplete",
    ...(typeof reason === "string" && reason.length > 0 ? { finishReasons: [reason] } : {}),
    attributes,
  }
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * The call's usage, already in `SpanUsage` terms on the wire. A value that is
 * not a usage block is dropped rather than read as zero: "no usage reported"
 * and "a call that used nothing" are different facts to the accounting.
 */
function usageOf(value: unknown): SpanUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const inputTokens = tokenCount(raw.inputTokens)
  const outputTokens = tokenCount(raw.outputTokens)
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  const fiveMinutes = tokenCount(raw.cacheCreation5mTokens)
  const oneHour = tokenCount(raw.cacheCreation1hTokens)
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cacheReadTokens: tokenCount(raw.cacheReadTokens) ?? 0,
    cacheCreationTokens: tokenCount(raw.cacheCreationTokens) ?? 0,
    ...(fiveMinutes !== undefined ? { cacheCreation5mTokens: fiveMinutes } : {}),
    ...(oneHour !== undefined ? { cacheCreation1hTokens: oneHour } : {}),
  }
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

/** The model-call fields lifted out of the attributes, and what stays as metadata. */
function modelCallOf(attributes: Record<string, unknown>): {
  fields: Pick<AgentTraceSpan, "requestModel" | "responseModel" | "usage" | "finishReasons">
  metadata: Record<string, unknown>
} {
  const {
    [SIDECAR_SPAN_USAGE_ATTRIBUTE]: usage,
    [SIDECAR_SPAN_ACCOUNTING_SCOPE_ATTRIBUTE]: scope,
    [SIDECAR_SPAN_LOCAL_ATTRIBUTE]: local,
    ...metadata
  } = attributes
  const requestModel = nonEmptyString(metadata[REQUEST_MODEL_ATTRIBUTE])
  const responseModel = nonEmptyString(metadata[RESPONSE_MODEL_ATTRIBUTE])
  const reasons = metadata[FINISH_REASONS_ATTRIBUTE]
  const finishReasons = Array.isArray(reasons)
    ? reasons.filter((reason): reason is string => typeof reason === "string" && reason.length > 0)
    : []
  const measured = usageOf(usage)
  return {
    fields: {
      ...(requestModel ? { requestModel } : {}),
      ...(responseModel ? { responseModel } : {}),
      ...(measured ? { usage: measured } : {}),
      ...(finishReasons.length > 0 ? { finishReasons } : {}),
    },
    metadata: {
      ...metadata,
      // Only the scope a model call can honestly claim. A sidecar span cannot
      // make itself an aggregate of the renderer's spans, or step outside them.
      ...(scope === "component" ? { accountingScope: "component" } : {}),
      ...(local === true ? { [LOCAL_ONLY_METADATA_KEY]: true } : {}),
    },
  }
}

/**
 * Build the local span for one repatriated event, or `null` when it cannot be
 * attached to a trace.
 *
 * A span with no parseable `traceparent` is DROPPED rather than given a fresh
 * trace id: a sidecar span that is not under the turn that spawned it is worse
 * than no span — it appears in the trace list as a second, phantom trace for
 * work that already has one.
 */
export function spanFromSidecarEvent(event: AgentTraceSpanEvent): Partial<AgentTraceSpan> | null {
  if (!event.spanId || typeof event.startTime !== "number") return null
  const parent = event.traceparent ? parseTraceparent(event.traceparent) : null
  if (!parent) return null
  // How the sidecar's work ended, not merely that a frame arrived: a failed
  // `result` frame is an error and a ceiling, stop or abandoned stream is
  // `incomplete` — reading every error-free frame as `ok` counted them as
  // successes.
  const settled = settlementOf(event)
  const call = modelCallOf(settled.attributes)
  const providerId = event.providerName ?? "anthropic"
  return {
    spanId: event.spanId,
    id: event.spanId,
    traceId: parent.traceId,
    parentSpanId: parent.rootSpanId,
    startTime: event.startTime,
    ...(typeof event.endTime === "number" ? { endTime: event.endTime } : {}),
    ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
    operationName: operationOf(event),
    providerName: providerNameFromId(providerId),
    sessionId: event.sessionId ?? "",
    surface: "chat",
    // The sidecar is the RECEIVING side of the renderer → sidecar hop. Marking
    // it `server` is what lets a backend render the hop as a distributed trace
    // instead of two unrelated internal spans.
    spanKind: "server",
    status: settled.status,
    ...call.fields,
    // Why the span is unfinished outranks how its last call ended.
    ...(settled.finishReasons ? { finishReasons: settled.finishReasons } : {}),
    ...(event.errorType ? { errorType: event.errorType } : {}),
    ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
    metadata: {
      origin: "sidecar",
      // The raw id, as the renderer's own provider spans keep it: the provider
      // breakdown keys on it, and the resolved name folds custom endpoints.
      providerId,
      ...(event.name ? { spanName: event.name } : {}),
      ...call.metadata,
    },
  }
}

/** Turn one repatriated event into a persisted span. Returns whether it landed. */
export function forwardSidecarSpan(event: AgentTraceSpanEvent): boolean {
  const span = spanFromSidecarEvent(event)
  if (!span) return false
  // `emitFinishedSpan` (not start/end) because the sidecar already measured the
  // work — re-timing it with the renderer's clock would report the IPC latency
  // as part of the model call.
  return emitFinishedSpan(span) !== null
}

/**
 * Subscribe to live sidecar spans. Returns the same `Unlisten` shape Tauri uses
 * elsewhere. Outside Tauri `onClaudeMessage` has no IPC listener, so callers
 * guard with `isTauri()` upstream.
 */
export async function subscribeToSidecarSpans(): Promise<() => void> {
  return onClaudeMessage((evt) => {
    if (!isAgentTraceSpanEvent(evt)) return
    forwardSidecarSpan(evt)
  })
}
