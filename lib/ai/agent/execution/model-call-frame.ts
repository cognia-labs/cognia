/**
 * Reads the frame the sidecar sends for one finished call to a model. A capture
 * hands the call to whoever accounts for the turn; `lib/agent-trace` keeps the
 * same frame as a span.
 */
import type { CapturedModelCall } from "@/lib/ai/agent/execution/capture-types"
import type { AgentTraceSpanEvent } from "@cognia/agent-config-types"
import type { SpanUsage } from "@cognia/plugin-contract/types/agent-trace/span"

/**
 * The two attributes the sidecar puts on a span that ended without an error
 * but did not finish (`SPAN_OUTCOME_ATTRIBUTE` / `SPAN_OUTCOME_REASON_ATTRIBUTE`
 * in `sidecar/src/platform/telemetry/local-spans.ts`). The frame has no status
 * field, so these keys are the wire contract between the two.
 */
export const SIDECAR_SPAN_OUTCOME_ATTRIBUTE = "cognia.span.outcome"
export const SIDECAR_SPAN_OUTCOME_REASON_ATTRIBUTE = "cognia.span.outcome_reason"

/**
 * The keys a MODEL CALL carries (F05; `SPAN_USAGE_ATTRIBUTE` and
 * `SPAN_ACCOUNTING_SCOPE_ATTRIBUTE` in the sidecar's `local-spans.ts`, written
 * by its `runtimes/<engine>/step-spans.ts`). Like the outcome pair they encode
 * typed fields the frame does not have.
 */
export const SIDECAR_SPAN_USAGE_ATTRIBUTE = "cognia.span.usage"
export const SIDECAR_SPAN_ACCOUNTING_SCOPE_ATTRIBUTE = "cognia.accounting.scope"

export const REQUEST_MODEL_ATTRIBUTE = "gen_ai.request.model"
export const RESPONSE_MODEL_ATTRIBUTE = "gen_ai.response.model"

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * The call's usage, already in `SpanUsage` terms on the wire. A value that is
 * not a usage block is dropped rather than read as zero: "no usage reported"
 * and "a call that used nothing" are different facts to the accounting.
 */
export function measuredUsageOf(value: unknown): SpanUsage | undefined {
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

export const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

/** The model call a sidecar span measured, or `null` when it measured something else. */
export function modelCallFromSidecarEvent(event: AgentTraceSpanEvent): CapturedModelCall | null {
  const attributes = event.attributes ?? {}
  if (
    !event.spanId ||
    typeof event.startTime !== "number" ||
    event.operationName !== "chat" ||
    attributes[SIDECAR_SPAN_ACCOUNTING_SCOPE_ATTRIBUTE] !== "component"
  )
    return null
  const model =
    nonEmptyString(attributes[RESPONSE_MODEL_ATTRIBUTE]) ??
    nonEmptyString(attributes[REQUEST_MODEL_ATTRIBUTE])
  const usage = measuredUsageOf(attributes[SIDECAR_SPAN_USAGE_ATTRIBUTE])
  return {
    id: `sidecar:${event.spanId}`,
    ...(event.providerName ? { providerId: event.providerName } : {}),
    ...(model ? { model } : {}),
    startedAt: event.startTime,
    endedAt: event.endTime ?? event.startTime + (event.durationMs ?? 0),
    outcome: event.errorType
      ? "error"
      : attributes[SIDECAR_SPAN_OUTCOME_ATTRIBUTE] === "incomplete"
        ? "incomplete"
        : "ok",
    ...(usage ? { usage } : {}),
  }
}
