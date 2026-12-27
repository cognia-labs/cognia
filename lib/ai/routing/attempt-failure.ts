/**
 * What an attempt's error says about the turn, decided once for every surface:
 * whose failure it is, and so whether the provider's health hears of it and
 * whether another candidate may be asked.
 */

import {
  isPluginInterceptorRefusal,
  PLUGIN_INTERCEPTOR_REFUSED,
} from "@cognia/agent-config-types/plugin-interception"
import { classifyProviderErrorInfo } from "@cognia/provider-routing/error-classifier"
import type { ProviderErrorClass } from "@cognia/provider-types/error-class"

import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import { QUOTA_FAILURE_CODES } from "@/lib/perf/turn-failure-class"

export type AttemptFailure =
  /** The provider was asked and failed. */
  | {
      kind: "provider"
      errorClass: ProviderErrorClass
      message: string
      httpStatus?: number
      retryAfterMs?: number
    }
  /** This candidate could not be asked at all. Another one may be. */
  | { kind: "unsent"; message: string }
  /** A stop, a refusal or a lost runtime: no provider failed and no other one is asked. */
  | { kind: "ended"; message: string }

/** The host itself would not send the request, or stopped it: no provider failed. */
export class AttemptRefusedError extends Error {
  override readonly name = "AttemptRefusedError"
}

/** Router + Fusion refusals about one deployment. The others are about the run or the user's budget. */
const DEPLOYMENT_REFUSALS: ReadonlySet<string> = new Set([
  // A per-attempt reservation is routed over exactly the one deployment it is for.
  "ROUTE_NO_SOLUTION",
  "DEPLOYMENT_UNKNOWN",
  "PROVIDER_UNAVAILABLE",
  "RESTRICTED_NOT_GRANTED",
  "DATA_CLASS_NOT_ALLOWED",
  "PRICE_UNKNOWN",
])

const ENDING_ERRORS: ReadonlySet<string> = new Set([
  "AbortError",
  "RouterFusionRefusalError",
  "RouterFusionUnavailableError",
  "RouterFusionInfrastructureError",
  "RunBudgetError",
  "AttemptRefusedError",
  "AI_InvalidPromptError",
  "AI_InvalidArgumentError",
])

/** Capture codes that say what happened to the runtime rather than to the provider. */
const ENDING_CAPTURE_CODES: ReadonlySet<string> = new Set([
  "aborted",
  "send_failed",
  "control_lost",
  "sidecar_exited",
])

export function attemptFailureOf(
  error: unknown,
  /** `aborted`: the caller stopped the turn. */
  { aborted }: { aborted?: boolean } = {}
): AttemptFailure {
  const message = error instanceof Error ? error.message : String(error)
  const { name, code, reason, timedOut, started, retryableFinishFailure } = (
    error && typeof error === "object" ? error : {}
  ) as Record<string, unknown>
  if (aborted) return { kind: "ended", message }
  if (
    name === "ProviderResolutionError" ||
    name === "SubscriptionAccountResolutionError" ||
    (name === "RunBudgetError" && reason === "pricing_unknown") ||
    (name === "RouterFusionRefusalError" && DEPLOYMENT_REFUSALS.has(String(code)))
  ) {
    return { kind: "unsent", message }
  }
  if (
    isPluginInterceptorRefusal(error) ||
    ENDING_ERRORS.has(String(name)) ||
    (name === "RunAndCaptureError" && ENDING_CAPTURE_CODES.has(String(code))) ||
    // A turn stopped by its time limit while it was producing reached its own
    // limit; one that never produced anything was left waiting by the provider.
    (timedOut === true && started === true)
  ) {
    return { kind: "ended", message }
  }
  const meta = providerHttpMetaOf(error)
  if (timedOut === true) return { kind: "provider", errorClass: "timeout", message, ...meta }
  // The stream closed without an answer (`isRetryableFinishReason`).
  if (retryableFinishFailure === true) return { kind: "provider", errorClass: "network", message }
  const { errorClass, retryAfterMs } = classifyProviderErrorInfo(message, meta)
  return {
    kind: "provider",
    errorClass,
    message,
    ...(meta.httpStatus !== undefined ? { httpStatus: meta.httpStatus } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }
}

/** A failed `session_ended` as the error a captured turn would have thrown. */
export function sessionEndError(event: {
  error?: string
  code?: string
  httpStatus?: number
  retryAfterMs?: number
}): Error {
  if (event.code && QUOTA_FAILURE_CODES.has(event.code)) {
    return new AttemptRefusedError(event.error ?? event.code)
  }
  return new RunAndCaptureError(
    event.error ?? "",
    event.code === PLUGIN_INTERCEPTOR_REFUSED ? "policy_refused" : "session_error",
    { httpStatus: event.httpStatus, retryAfterMs: event.retryAfterMs }
  )
}

/**
 * The HTTP status and Retry-After a provider failure carried, when it carried
 * them. The AI SDK's `APICallError` has `statusCode` + `responseHeaders`, a
 * `RetryError` wraps the last attempt in `lastError`, an `Error` may hold the
 * real one in `cause`, and a captured turn already carries both by name. The
 * first of those with a status wins.
 */
export function providerHttpMetaOf(
  error: unknown,
  now: () => number = Date.now
): { httpStatus?: number; retryAfterMs?: number } {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current)
    const record = current as {
      statusCode?: unknown
      status?: unknown
      httpStatus?: unknown
      retryAfterMs?: unknown
      responseHeaders?: unknown
      lastError?: unknown
      cause?: unknown
    }
    const status = [record.statusCode, record.status, record.httpStatus].find(
      (value): value is number => typeof value === "number"
    )
    if (status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599) {
      const retryAfterMs =
        typeof record.retryAfterMs === "number"
          ? record.retryAfterMs
          : retryAfterMsFromHeaders(record.responseHeaders, now)
      return {
        httpStatus: status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      }
    }
    current = record.lastError ?? record.cause
  }
  return {}
}

function retryAfterMsFromHeaders(headers: unknown, now: () => number): number | undefined {
  if (!headers || typeof headers !== "object") return undefined
  let raw: unknown
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === "retry-after") raw = value
  }
  if (typeof raw !== "string" && typeof raw !== "number") return undefined
  const text = String(raw).trim()
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Math.round(Number(text) * 1000)
    return ms > 0 ? ms : undefined
  }
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return undefined
  const delta = at - now()
  return delta > 0 ? delta : undefined
}
