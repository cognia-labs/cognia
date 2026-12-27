/**
 * Provider reliability telemetry sink (ADR-0043).
 *
 * Each completed chat turn feeds one outcome here; it fans out to the health
 * metrics collector (latency / success / cost rollups), the circuit breaker
 * (trip on repeated failures, Retry-After-aware cooldowns) and the session
 * affinity map (pin a session to the deployment that served it). All stores
 * key by deployment (`providerId::modelId[::keyId]` — derived internally from
 * the outcome's providerId+modelId via the single codec in
 * `types/provider/deployment.ts`). The routing engine reads everything back
 * via `build-options` deps. Best-effort: telemetry never throws into the send
 * path.
 */

import {
  classifyProviderErrorInfo,
  isCredentialRefused,
  isTransientErrorClass,
  type ProviderErrorClass,
} from "@cognia/provider-routing/error-classifier"
import {
  pinSessionDeployment,
  releaseSessionDeployment,
} from "@cognia/provider-routing/session-affinity-store"
import type { AttemptFailure } from "@/lib/ai/routing/attempt-failure"
import { recordCredentialVerdict, type UsedCredential } from "@/lib/ai/routing/provider-credential"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import { estimateCostFromTotals } from "@/lib/usage/session-analytics"
import { ledgerPricingResolver } from "@/lib/usage/usage-ledger"
import { useHealthMetricsStore } from "@/stores/settings/health-metrics-store"
import { useCircuitBreakerStore } from "@/stores/settings/circuit-breaker-store"
import { useInFlightStore } from "@/stores/settings/in-flight-store"
import { useRateLimitStore } from "@/stores/settings/rate-limit-store"
import { deploymentKeyOf, DEPLOYMENT_MODEL_WILDCARD } from "@cognia/provider-types/deployment"
import { emitFinishedSpan } from "@cognia/agent-trace/emitter"
import { providerNameFromId } from "@cognia/agent-trace/provider-name"
import type { SpanSurface } from "@cognia/plugin-contract/types/agent-trace/span"

/** The request's own fault. The provider would refuse it from anyone, so its health hears nothing. */
const REQUEST_ERROR_CLASSES: ReadonlySet<ProviderErrorClass> = new Set([
  "context-window-exceeded",
  "content-policy",
  "invalid-request",
])

export interface ProviderOutcome {
  providerId: string
  ok: boolean
  /** True when the client cancelled/aborted the request (e.g. closed SSE stream or download);
   * still charges RPM/TPM rate-limit windows without penalizing provider health or circuit breaker. */
  cancelled?: boolean
  latencyMs?: number
  /** Observation boundary; absent means the time this sink received the outcome. */
  endTime?: number
  errorMessage?: string
  /** What the request signed in with, when the caller knows. Never stored or traced from here. */
  credential?: UsedCredential
  /** What the caller already took the failure for. Absent, it is classified here. */
  errorClass?: ProviderErrorClass
  /**
   * Real HTTP status from the failing response (`session_ended.httpStatus`),
   * when the sidecar captured it. Lets the classifier rescue an otherwise
   * unclassifiable error message.
   */
  httpStatus?: number
  /**
   * Real Retry-After delay (ms) from the failing response header
   * (`session_ended.retryAfterMs`). Feeds the breaker's dynamic cooldown,
   * preferred over the value string-extracted from the message.
   */
  retryAfterMs?: number
  /**
   * SDK-reported turn cost (USD). Authoritative when present (it bakes in cache
   * tiers). Absent/0 on the ai-sdk / non-Anthropic path — the sink then
   * estimates from the token breakdown below so the durable rollup isn't blank.
   */
  estimatedCostUsd?: number
  /**
   * The model the request asked for, never the dated id a provider answers
   * with: a success and a failure of one deployment share its key.
   */
  modelId?: string
  /** Total tokens used by the turn (input+output) when the SDK reports usage. */
  tokensUsed?: number
  /** Fresh input tokens — drives the cost estimate when no SDK cost is given. */
  inputTokens?: number
  /** Output tokens — drives the cost estimate when no SDK cost is given. */
  outputTokens?: number
  /** Cache-read tokens — priced at 0.1× input in the estimate. */
  cacheReadTokens?: number
  /** Cache-write tokens — priced at 1.25× input in the estimate. */
  cacheCreationTokens?: number
  /**
   * Chat session the turn belongs to. When present, a successful turn pins
   * the session to this deployment (affinity routing) and a permanent failure
   * releases the pin.
   */
  sessionId?: string
  /**
   * W3C trace id of the owning turn (from `SendOptions.traceId`). When present
   * — together with `sessionId` — the sink emits a provider CHILD span so the
   * LLM call (with its tokens + cost) joins the turn's trace in the waterfall /
   * OTLP / Langfuse. Absent on older call sites → no span (back-compat).
   */
  traceId?: string
  /** Root/parent span id (`SendOptions.spanId`) the provider child span nests under. */
  parentSpanId?: string
  /** Surface that drove the turn — tags the child span. Defaults to "chat". */
  surface?: SpanSurface
}

let missingTraceContextCount = 0

export function getMissingProviderTraceContextCount(): number {
  return missingTraceContextCount
}

export function recordProviderOutcome(outcome: ProviderOutcome): void {
  const {
    providerId,
    ok,
    cancelled,
    latencyMs,
    errorMessage,
    estimatedCostUsd,
    modelId,
    tokensUsed,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    sessionId,
    httpStatus,
    retryAfterMs,
  } = outcome
  if (!providerId) return
  const measuredLatency =
    typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0
      ? latencyMs
      : undefined
  const endTime = outcome.endTime ?? Date.now()
  // Effective cost: the SDK figure wins; otherwise estimate from the token
  // breakdown + the model's pricing tables so non-Anthropic turns still feed
  // the budget mirror + daily rollup (which have no read-time back-fill, unlike
  // the usage-analytics tab). 0 when no SDK cost and no priced breakdown.
  const sdkCost =
    typeof estimatedCostUsd === "number" && estimatedCostUsd > 0 ? estimatedCostUsd : 0
  const effectiveCostUsd =
    sdkCost > 0
      ? sdkCost
      : modelId
        ? estimateCostFromTotals(
            {
              inputTokens: inputTokens ?? 0,
              outputTokens: outputTokens ?? 0,
              cacheReadInputTokens: cacheReadTokens ?? 0,
              cacheCreationInputTokens: cacheCreationTokens ?? 0,
            },
            modelId,
            providerId,
            ledgerPricingResolver()
          )
        : 0
  try {
    // Trailing-minute RPM/TPM window — success, failure, and client-cancelled
    // calls all consumed a request against the deployment's rate ceiling.
    useRateLimitStore.getState().record(providerId, tokensUsed ?? 0, Date.now(), { modelId })
    // Classified once: the breaker takes the Retry-After hint, and a failure
    // that will repeat releases the session's pin.
    const failure =
      ok || cancelled
        ? undefined
        : {
            ...classifyProviderErrorInfo(errorMessage ?? "", { httpStatus, retryAfterMs }),
            ...(outcome.errorClass ? { errorClass: outcome.errorClass } : {}),
          }
    // A refused credential is kept as that, until it is replaced. As a bad
    // health score it would move requests elsewhere without a word, and go on
    // doing so after the user fixed the key.
    const refused = failure !== undefined && isCredentialRefused(errorMessage ?? "", httpStatus)
    if (outcome.credential && ((ok && !cancelled) || refused)) {
      void recordCredentialVerdict(providerId, outcome.credential, {
        refused,
        ...(errorMessage ? { error: errorMessage } : {}),
      }).catch((error: unknown) => console.warn("could not keep a credential verdict", error))
    }
    if (!cancelled && !refused && !(failure && REQUEST_ERROR_CLASSES.has(failure.errorClass))) {
      useHealthMetricsStore.getState().record({
        providerId,
        modelId,
        success: ok,
        latencyMs: measuredLatency,
        errorMessage: ok ? undefined : errorMessage,
        estimatedCostUsd: effectiveCostUsd > 0 ? effectiveCostUsd : undefined,
      })
    }
    if (ok && !cancelled) {
      useCircuitBreakerStore.getState().recordSuccess(providerId, { modelId })
      const key =
        sessionId && deploymentKeyOf({ providerId, modelId: modelId ?? DEPLOYMENT_MODEL_WILDCARD })
      if (sessionId && key) pinSessionDeployment(sessionId, key)
    } else if (failure && isTransientErrorClass(failure.errorClass)) {
      useCircuitBreakerStore
        .getState()
        .recordFailure(providerId, { modelId, retryAfterMs: failure.retryAfterMs })
    } else if (failure && sessionId) {
      releaseSessionDeployment(sessionId)
    }

    // ADR-0165: this sink NO LONGER writes `providerCostDaily`.
    //
    // It used to, from its own `estimateCostFromTotals` fallback, while
    // `sessionUsage` was written separately by the surface's own recorder. The
    // two therefore disagreed by construction: a retried turn overwrote one
    // table in place and incremented the other a second time, and a turn whose
    // SDK cost was 0 but whose tokens were priceable landed in the rollup and
    // not in the ledger. `lib/usage/usage-ledger.ts` now owns both writes in
    // one transaction, keyed on the row the surface already persists, so the
    // projection is a function of the ledger rather than a parallel guess.
    //
    // What stays here is everything this sink is actually authoritative for:
    // health, rate limits, the circuit breaker, deployment affinity, and the
    // provider child span below. `effectiveCostUsd` still feeds the health
    // store's cost-per-call view, which is a live metric and not a ledger.
  } catch {
    // Telemetry must never break a send.
  }

  // Agent-trace provider CHILD span: the LLM call as a child of the turn's root
  // span, carrying token usage + cost for the waterfall / OTLP / Langfuse. Kept
  // in its own try, AFTER (and independent of) the routing/breaker/cost fan-out
  // above — additive, never reshaping that path. Skipped when the caller did
  // not thread a `traceId` (older sites) or has no `sessionId`
  // (`emitFinishedSpan` drops identity-less spans).
  if (outcome.traceId && sessionId) {
    try {
      emitFinishedSpan({
        traceId: outcome.traceId,
        parentSpanId: outcome.parentSpanId,
        operationName: "chat",
        // Resolved to an OTel GenAI well-known value when one applies, else the
        // provider id verbatim as a spec-legal custom value. `metadata.providerId`
        // still carries the raw id for callers that key off it.
        providerName: providerNameFromId(providerId),
        sessionId,
        surface: outcome.surface ?? "chat",
        requestModel: modelId,
        responseModel: modelId,
        startTime: endTime - (measuredLatency ?? 0),
        endTime,
        durationMs: measuredLatency,
        usage: {
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          cacheCreationTokens: cacheCreationTokens ?? 0,
          cacheReadTokens: cacheReadTokens ?? 0,
        },
        costUsdEstimate: effectiveCostUsd > 0 ? effectiveCostUsd : undefined,
        errorType: ok ? undefined : "provider_error",
        errorMessage: ok ? undefined : errorMessage,
        metadata: {
          providerId,
          ...(outcome.parentSpanId ? { accountingParentSpanId: outcome.parentSpanId } : {}),
          ...(measuredLatency === undefined ? { latencyKnown: false } : {}),
        },
      })
    } catch {
      // Span emission is best-effort — never break a send.
    }
  } else if (sessionId && !outcome.traceId) {
    missingTraceContextCount += 1
    if (process.env.NODE_ENV !== "production") {
      console.warn("provider telemetry dropped a span because traceId was not threaded", {
        providerId,
        sessionId,
      })
    }
  }
}

/** The token counts and figure an attempt ended with. */
export type AttemptUsage = Pick<
  UsageInfo,
  | "inputTokens"
  | "outputTokens"
  | "cacheReadInputTokens"
  | "cacheCreationInputTokens"
  | "totalCostUsd"
  | "durationMs"
>

export interface ProviderAttemptIdentity {
  /** One id per request in flight: the session's, or the operation's when it has none. */
  attemptKey: string
  providerId: string
  /** The model that is asked for. */
  modelId?: string
  sessionId?: string
  traceId?: string
  parentSpanId?: string
  surface?: SpanSurface
  /** See `turnCostAuthority`. */
  costAuthority?: boolean
  credential?: UsedCredential
}

export interface ProviderAttempt {
  /** For a request whose credential is resolved after it begins. */
  signsInWith(credential: UsedCredential | undefined): void
  succeeded(usage?: AttemptUsage): void
  /** Only a provider's own failure is held against it; every kind ends the request. */
  failed(failure: AttemptFailure): void
  /** Ends without an outcome: whoever sends the request records it. */
  handedOver(): void
}

/**
 * One request to a provider: in flight from here until it ends, and recorded
 * once when it does.
 */
export function beginProviderAttempt({
  attemptKey,
  costAuthority,
  ...identity
}: ProviderAttemptIdentity): ProviderAttempt {
  const startedAt = Date.now()
  let open = true
  useInFlightStore.getState().begin(attemptKey, identity.providerId, { modelId: identity.modelId })
  const end = (outcome?: Omit<ProviderOutcome, keyof ProviderAttemptIdentity>) => {
    if (!open) return
    open = false
    useInFlightStore.getState().settle(attemptKey)
    if (outcome)
      recordProviderOutcome({ latencyMs: Date.now() - startedAt, ...identity, ...outcome })
  }
  return {
    signsInWith: (credential) => {
      identity.credential = credential
    },
    succeeded: (usage) =>
      end({
        ok: true,
        ...(usage?.durationMs !== undefined ? { latencyMs: usage.durationMs } : {}),
        ...(usage
          ? {
              tokensUsed: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadInputTokens,
              cacheCreationTokens: usage.cacheCreationInputTokens,
              ...(costAuthority !== false ? { estimatedCostUsd: usage.totalCostUsd } : {}),
            }
          : {}),
      }),
    failed: (failure) =>
      end(
        failure.kind === "provider"
          ? {
              ok: false,
              errorMessage: failure.message,
              errorClass: failure.errorClass,
              httpStatus: failure.httpStatus,
              retryAfterMs: failure.retryAfterMs,
            }
          : undefined
      ),
    handedOver: () => end(),
  }
}

export const __TESTING__ = {
  resetMissingTraceContextCount(): void {
    missingTraceContextCount = 0
  },
}
