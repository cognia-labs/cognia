// Standalone (BYOK) chat engine — runs a chat turn entirely in the webview via
// the Vercel AI SDK `streamText`, with NO sidecar and NO paired desktop. It
// emits the exact same `ClaudeEvent` envelopes the Tauri transport delivers, so
// the whole chat store / renderer / usage pipeline is reused unchanged
// (`use-agent-chat.ts` feeds these straight into `handleEvent`).
//
// Reuse map:
//  - provider+model: `resolveStandaloneProvider` + `createFeatureProviderModel`
//  - streaming transport: `getStreamingFetch` + `browserDirectHeaders`
//  - AI SDK stream → SDKMessage: `createSdkEventMapper` (port of the sidecar
//    event-adapter)
//  - system prompt: `composeSystem` (shared with the agent executor)
//
// Lifecycle: one fresh mapper per turn (the duplicate-output guard); the engine
// emits assistant snapshots as they stream, a trailing `result` envelope with
// usage, then a single `session_ended` so the existing settle/seal logic runs.

import {
  isPluginInterceptorRefusal,
  PLUGIN_INTERCEPTOR_REFUSED,
} from "@cognia/agent-config-types/plugin-interception"
import { convertToModelMessages, isStepCount, streamText, type UIMessage } from "ai"

import { composeSystem } from "@/lib/ai/agent/agent-executor"
import { partitionPrompt } from "@/lib/ai/prompt-partition"
import { createFeatureProviderModel } from "@/lib/ai/provider-consumption"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import { browserDirectHeaders, getStreamingFetch } from "@/lib/runtime/streaming-fetch"
import type {
  ClaudeEvent,
  SDKResultMessage,
  SendOptions,
  SessionEndedEvent,
} from "@cognia/agent-config-types"
import { TURN_INTERRUPTED_REASON } from "@cognia/agent-config-types/turn-outcome"
import { recordProviderOutcome } from "@/lib/claude/provider-telemetry"
import {
  requestedRuntimeCapabilities,
  runtimeFeatureValidationError,
} from "@cognia/agent-contracts/session-operations"
import {
  RoutingAttemptController,
  classifyProviderErrorInfo,
  isProviderAllowedByDataPolicy,
  isTransientErrorClass,
} from "@cognia/provider-routing"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import { DEFAULT_ROUTING_CONFIG } from "@cognia/provider-types/model-mapping"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { decideAgentTurn, transformModelStreamPart } from "@/lib/plugin/interceptors/consumers"
import { requestLocalToolApproval } from "@/lib/ai/agent/execution/sidecar-client"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"

import { resolveStandaloneProvider } from "./resolve-standalone-provider"
import { createSdkEventMapper } from "./sdk-event-mapper"
import { createStandaloneStepSpans } from "./standalone-step-spans"
import {
  buildStandaloneTools,
  hasUnsupportedStandalonePolicy,
  sanitizeStandaloneToolName,
  standaloneStepBudget,
} from "./standalone-tools"
import {
  FINISH_RETRY_MAX_ATTEMPTS,
  finishRetryDelayMs,
  isRetryableFinishReason,
} from "@/lib/ai/finish-reason-retry"

export interface StandaloneTurnParams {
  executionRunId?: string
  sessionId: string
  /** Full UI history INCLUDING the just-appended optimistic user message. */
  messages: UIMessage[]
  sendOptions: SendOptions
  /**
   * Routes a synthesized ClaudeEvent into the same per-session queue the transport uses.
   * The returned promise is persistence backpressure: a terminal turn must not
   * outrun the renderer's serialized apply-and-persist pipeline.
   */
  emit: (evt: ClaudeEvent) => void | Promise<void>
  signal: AbortSignal
  /** Test seam — inject a fake `streamText`. */
  streamTextImpl?: typeof streamText
}

function commitsRoutingAttempt(part: unknown): boolean {
  if (!part || typeof part !== "object") return false
  const value = part as { type?: string; text?: string; delta?: string }
  if (value.type === "text-delta" || value.type === "reasoning-delta") {
    return Boolean(value.text?.length || value.delta?.length)
  }
  return (
    value.type === "tool-call" ||
    value.type === "tool-input-available" ||
    value.type === "dynamic-tool-call"
  )
}

function throwStreamPartError(part: unknown): void {
  if (!part || typeof part !== "object") return
  const value = part as { type?: string; error?: unknown }
  if (value.type !== "error") return
  if (value.error instanceof Error) throw value.error
  if (value.error === undefined) throw new Error("Provider stream failed.")
  if (typeof value.error === "object" && value.error !== null) {
    // A provider error BODY rather than an Error (`{ type, message }` or
    // `{ error: { type, message } }`): keep its words — `String()` of it is
    // "[object Object]" — and the object itself as the cause, so any status it
    // carries still reaches `providerHttpMetaOf`.
    const body = value.error as { message?: unknown; error?: { message?: unknown } }
    const message =
      typeof body.message === "string"
        ? body.message
        : typeof body.error?.message === "string"
          ? body.error.message
          : JSON.stringify(value.error)
    throw new Error(message, { cause: value.error })
  }
  throw new Error(String(value.error))
}

/**
 * The HTTP status and Retry-After a provider failure carried, when it carried
 * them.
 *
 * The sidecar threads these onto `session_ended` (`extractHttpErrorMeta`), and
 * the renderer classifies on them before it ever reads the message. This
 * engine used to send the message alone, so on the phone a provider 401 whose
 * body said only "API key is invalid." matched no auth wording and the chat
 * card called it an unexpected error, with no way to the credentials. The AI
 * SDK's `APICallError` has `statusCode` + `responseHeaders`; a `RetryError`
 * wraps the last attempt in `lastError`; and an `Error` may hold the real one
 * in `cause`. The first of those with a status wins.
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
      responseHeaders?: unknown
      lastError?: unknown
      cause?: unknown
    }
    const status =
      typeof record.statusCode === "number"
        ? record.statusCode
        : typeof record.status === "number"
          ? record.status
          : undefined
    if (status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599) {
      const retryAfterMs = retryAfterMsFromHeaders(record.responseHeaders, now)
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

/**
 * The `session_ended` a Stop ends with. `interrupted` is the wire marker both
 * sidecar rails put on a stopped turn's end (`unfinishedSessionEnd` reads it);
 * `SessionEndedEvent` does not declare the field, so it is added here rather
 * than cast away. Without it a Stop's plain `session_ended` settled the turn as
 * completed and its trace root as a success.
 */
function stoppedSessionEnd(sessionId: string): SessionEndedEvent & { interrupted: true } {
  return { type: "session_ended", sessionId, interrupted: true }
}

/** Why the stream stopped, for the error the abort path rethrows. */
function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException(TURN_INTERRUPTED_REASON, "AbortError")
}

/**
 * Run one standalone chat turn. A routed plan is executed locally with the same
 * pre-commit fallback invariant as the sidecar path; direct/manual sends remain
 * a single hard-selected attempt. Provider/stream failures surface as a final
 * `session_ended.error` only after safe candidates are exhausted.
 *
 * Provider health is recorded HERE, once per attempt, because only this loop
 * knows which candidate each attempt went to: the renderer's turn-level view
 * holds the preferred provider, so it credited a fallback's success — and the
 * last candidate's HTTP status — to the first choice. A served turn's `result`
 * names the provider and model that answered (`servedRouteOfResult`).
 */
export async function runStandaloneTurn(params: StandaloneTurnParams): Promise<void> {
  const { sessionId, messages, sendOptions, emit, signal: callerSignal } = params
  const turnController = new AbortController()
  const signal = AbortSignal.any([callerSignal, turnController.signal])
  const operationId = `standalone:${sessionId}:${sendOptions.turnId ?? globalThis.crypto.randomUUID()}`
  const stream = params.streamTextImpl ?? streamText

  try {
    const invalidFeature = runtimeFeatureValidationError(sendOptions)
    if (invalidFeature) throw new Error(invalidFeature)
    // This engine has neither the host permission ladder nor native extension
    // or subagent execution. A caller-supplied frozen grant cannot add them.
    const unsupportedFeature =
      requestedRuntimeCapabilities(sendOptions)[0] ??
      (hasUnsupportedStandalonePolicy(sendOptions) ? "tools.permission-policy" : undefined)
    if (unsupportedFeature) {
      await emit({
        type: "capability_error",
        sessionId,
        capability: unsupportedFeature,
        command: "send",
      })
      throw new Error(`Standalone browser runtime does not implement "${unsupportedFeature}".`)
    }
    const settings = useSettingsStore.getState().settings
    const fallbackEnabled = settings?.routingFallbackEnabled !== false
    const plan = sendOptions.routingPlan
    const maxFallbackAttempts = fallbackEnabled
      ? (settings?.routingConfig?.maxFallbackAttempts ?? DEFAULT_ROUTING_CONFIG.maxFallbackAttempts)
      : 0
    const controller = plan ? new RoutingAttemptController(plan, maxFallbackAttempts) : undefined
    const retryPolicy = sendOptions.aliasResolution?.retryPolicy ?? plan?.retryPolicy
    const isFallbackCandidateAllowed = (providerId: string) =>
      isProviderAllowedByDataPolicy(
        providerId,
        settings?.autoRouting?.dataPolicy,
        settings?.autoRouting?.excludedProviders,
        (id) => isLocalProviderName(id as Parameters<typeof isLocalProviderName>[0])
      )
    const advanceCandidate = () => {
      if (!controller || !fallbackEnabled) return null
      let next = controller.failAndAdvance()
      while (next && !isFallbackCandidateAllowed(next.providerId)) {
        next = controller.failAndAdvance()
      }
      return next
    }
    let candidate = controller?.begin()
    let lastError: unknown
    let fallbackAttempt = false
    let fallbackCount = 0
    // Same-provider retries on a non-answer finish (network_error / unknown /
    // other). Distinct from routing fallback: a retry never consumes a
    // candidate, and it only runs while nothing was committed to the UI —
    // a retry after committed output would duplicate visible content.
    let finishRetries = 0
    let retrySameCandidate = false
    // Every attempt's model calls, numbered across the turn.
    let attempt = 0
    const stepCounter = { steps: 0 }

    do {
      retrySameCandidate = false
      const providerId = candidate?.providerId ?? sendOptions.provider
      const resolution = resolveStandaloneProvider(settings, providerId)
      if (resolution.kind !== "resolved") {
        // Typed, not `new Error(reason)`: the resolver's code is what lets the
        // chat card offer "Open settings" instead of "Unexpected error".
        lastError = new ProviderResolutionError(resolution)
        candidate = advanceCandidate()
        fallbackAttempt = Boolean(candidate)
        if (fallbackAttempt) fallbackCount += 1
        continue
      }
      const modelId = candidate?.modelId ?? sendOptions.model ?? resolution.model
      const model = createFeatureProviderModel(
        { ...resolution, model: modelId },
        { fetch: getStreamingFetch(), headers: browserDirectHeaders(resolution.protocol) }
      )

      const system = composeSystem(sendOptions.systemPrompt, sendOptions.appendSystemPrompt)
      const resolvedTools = buildStandaloneTools(sendOptions, sessionId, { emit, signal })
      const modelNames = new Map(
        [...(resolvedTools?.aliases ?? [])].map(([safe, original]) => [original, safe])
      )
      const modelToolName = (name: string) =>
        modelNames.get(name) ?? sanitizeStandaloneToolName(name)
      // Provider selection and message conversion may yield after the caller's
      // preparation. Only the live Host root decides this attempt's audience.
      const personalHistory = await preparePersonalHistory(sessionId, messages, {
        executionRunId: params.executionRunId,
      })
      const modelMessages = (await convertToModelMessages(personalHistory.messages)).map(
        (message) => {
          if (message.role === "assistant" && Array.isArray(message.content)) {
            return {
              ...message,
              content: message.content.map((part) =>
                part.type === "tool-call"
                  ? { ...part, toolName: modelToolName(part.toolName) }
                  : part
              ),
            }
          }
          if (message.role === "tool") {
            return {
              ...message,
              content: message.content.map((part) =>
                part.type === "tool-result"
                  ? { ...part, toolName: modelToolName(part.toolName) }
                  : part
              ),
            }
          }
          return message
        }
      )
      const assertCurrentAudience = async () => {
        if (sendOptions.personalContextReadersDigest !== undefined) {
          const readers = await preparePersonalHistory(sessionId, [], {
            executionRunId: params.executionRunId,
          })
          if (readers.visibilityDigest !== sendOptions.personalContextReadersDigest) {
            const error = new Error("personal_history_context_changed")
            turnController.abort(error)
            throw error
          }
        }
        const current = await preparePersonalHistory(sessionId, messages, {
          executionRunId: params.executionRunId,
        })
        if (current.visibilityDigest !== personalHistory.visibilityDigest) {
          const error = new Error("personal_visibility_changed")
          turnController.abort(error)
          throw error
        }
      }
      // System content travels in the top-level instructions option — AI SDK 7
      // rejects `{ role: "system" }` inside `messages`. Gate the partitioned
      // payload rather than the pre-split pair so the PII check covers exactly
      // what is handed to the provider.
      const partitioned = partitionPrompt(modelMessages, system)
      const derivedSystemPayload = {
        instructions: partitioned.instructions,
        derivedMessages: partitioned.messages.filter((message) => message.role !== "user"),
      }
      if (!hasNoLeakingPiiDeep(derivedSystemPayload)) {
        throw new Error(
          "The standalone request was blocked because derived context contains private data."
        )
      }
      if (fallbackAttempt && !hasNoLeakingPiiDeep(partitioned)) {
        throw new Error(
          "Provider fallback was blocked because the full conversation contains private data."
        )
      }
      const mapper = createSdkEventMapper({
        sessionId,
        sdkSessionId: globalThis.crypto.randomUUID(),
        model: modelId,
        provider: resolution.providerId,
        maxSteps: standaloneStepBudget(sendOptions),
        toolNameAliases: resolvedTools?.aliases,
      })
      mapper.reset()
      const attemptStartedAt = Date.now()
      attempt += 1
      const steps = createStandaloneStepSpans(
        {
          sessionId,
          traceId: sendOptions.traceId,
          parentSpanId: sendOptions.spanId,
          providerId: resolution.providerId,
          requestModel: modelId ?? "",
          attempt,
          fallback: fallbackAttempt,
        },
        stepCounter
      )

      try {
        await assertCurrentAudience()
        const result = stream({
          model,
          ...partitioned,
          abortSignal: signal,
          // Telemetry off is what keeps a failed or stopped turn from leaking an
          // unhandled rejection. With a dispatcher, `streamText` derives a
          // tracing `completion` promise from the result's usage. On a
          // non-Node runtime (this webview) ai@7 returns before it ever
          // observes that promise. So a provider error (NoOutputGeneratedError)
          // or a user Stop (the abort reason) rejects an orphan nobody can
          // catch. Nothing is lost: the renderer registers no AI SDK telemetry
          // integration, tracing channels are Node-only, and the failure still
          // reaches the turn through the stream's error part / abort signal.
          telemetry: { isEnabled: false },
          prepareStep: async ({ stepNumber }) => {
            signal.throwIfAborted()
            await decideAgentTurn(
              { sessionId, step: stepNumber },
              {
                sessionId,
                operationId,
                signal,
                credentialContext: { sessionId, executionRunId: params.executionRunId },
              },
              (verdict) =>
                requestLocalToolApproval({
                  sessionId,
                  step: stepNumber,
                  reason: verdict.reason,
                  signal,
                  ttlMs: sendOptions.approvalTtlMs,
                  emit,
                })
            )
            await assertCurrentAudience()
            return undefined
          },
          ...(resolvedTools
            ? {
                tools: resolvedTools.tools,
                stopWhen: isStepCount(standaloneStepBudget(sendOptions)),
              }
            : {}),
        })

        let committedOutput = false
        for await (const part of result.stream) {
          if (signal.aborted) break
          steps.observe(part)
          throwStreamPartError(part)
          if (commitsRoutingAttempt(part)) {
            committedOutput = true
            controller?.commit()
          }
          const projected = await transformModelStreamPart(part, {
            sessionId,
            operationId,
            signal,
            credentialContext: { sessionId, executionRunId: params.executionRunId },
          })
          for (const env of mapper.handle(projected)) {
            await emit({ type: "event", sessionId, event: env })
          }
        }
        steps.settle(signal.aborted ? "stopped" : "ended")

        if (signal.aborted) {
          // Stopped mid-stream. Seal the partial reply and report what the
          // provider already spent, but as a stop (`aborted_streaming`), never
          // as a finished answer, then end through the abort path. Falling
          // through used to emit a `success` result and a plain
          // `session_ended`, so a Stop read as a completed turn.
          for (const env of mapper.sealAssistant()) {
            await emit({ type: "event", sessionId, event: env })
          }
          const spent = await Promise.resolve(result.totalUsage ?? result.usage).catch(
            () => undefined
          )
          for (const env of mapper.finish({
            ...(spent ? { usage: spent } : {}),
            terminalReason: "aborted_streaming",
            ...(modelId ? { servedBy: { providerId: resolution.providerId, modelId } } : {}),
          })) {
            await emit({ type: "event", sessionId, event: env })
          }
          controller?.cancel()
          throw abortReasonOf(signal)
        }

        // Non-answer finish reasons (network_error, error, and the SDK's
        // catch-all other/unknown where novel vendor values land) mean the
        // provider never gave a definitive stop. With nothing committed, a
        // bounded same-provider retry is safe; once retries are spent the
        // error path below can still advance to the next routing candidate.
        const finishReason = await Promise.resolve(result.finishReason).catch(() => undefined)
        if (!committedOutput && !signal.aborted && isRetryableFinishReason(finishReason)) {
          if (finishRetries < FINISH_RETRY_MAX_ATTEMPTS) {
            finishRetries += 1
            await new Promise((resolve) => setTimeout(resolve, finishRetryDelayMs(finishRetries)))
            retrySameCandidate = true
            continue
          }
          throw Object.assign(
            new Error(
              `Provider stream ended with finish reason "${finishReason ?? "unknown"}" and produced no output.`
            ),
            { retryableFinishFailure: true as const }
          )
        }

        // The result promise also covers providers that omit a finish part.
        mapper.handle({ type: "finish", finishReason })
        for (const env of mapper.sealAssistant()) {
          await emit({ type: "event", sessionId, event: env })
        }

        const usage = await Promise.resolve(result.totalUsage ?? result.usage).catch(
          () => undefined
        )
        const finished = mapper.finish({
          ...(usage ? { usage } : {}),
          // The candidate that actually answered, which after a fallback is
          // not the provider the send preferred. A routed candidate always
          // names its model; only an unrouted send can leave it to the
          // provider's default, and that send cannot have fallen back.
          ...(modelId ? { servedBy: { providerId: resolution.providerId, modelId } } : {}),
        })
        for (const env of finished) {
          await emit({ type: "event", sessionId, event: env })
        }
        controller?.complete()
        // The turn's end carries its `result`, as both sidecar rails' do, so
        // a ceiling (`error_max_turns`) settles as unfinished rather than as a
        // completed turn (`unfinishedSessionEnd`).
        const resultFrame = finished.find(
          (message): message is SDKResultMessage => message.type === "result"
        )
        await emit({
          type: "session_ended",
          sessionId,
          ...(resultFrame ? { result: resultFrame } : {}),
        })
        return
      } catch (error) {
        steps.settle(
          signal.aborted ? "stopped" : isPluginInterceptorRefusal(error) ? "refused" : "failed"
        )
        lastError = error
        if (signal.aborted) throw error
        if (isPluginInterceptorRefusal(error)) {
          turnController.abort(error)
          throw error
        }
        const errorMessage = error instanceof Error ? error.message : String(error)
        const httpMeta = providerHttpMetaOf(error)
        // This attempt's provider failed — record it against the candidate it
        // went to, before the next one is tried.
        recordProviderOutcome({
          providerId: resolution.providerId,
          ok: false,
          latencyMs: Math.max(0, Date.now() - attemptStartedAt),
          errorMessage,
          ...httpMeta,
          modelId,
          sessionId,
          ...(sendOptions.traceId ? { traceId: sendOptions.traceId } : {}),
          ...(sendOptions.spanId ? { parentSpanId: sendOptions.spanId } : {}),
          surface: "chat",
        })
        // Enforce the same fallback policy as the desktop renderer: honor the
        // global fallback toggle, never fail over on permanent errors (401/403/
        // 400), and respect per-error-class retry budgets (0 disables the class).
        const isRetryableFinish =
          typeof error === "object" &&
          error !== null &&
          (error as { retryableFinishFailure?: unknown }).retryableFinishFailure === true
        const errorClass = isRetryableFinish
          ? ("network" as const)
          : classifyProviderErrorInfo(errorMessage, httpMeta).errorClass
        const classBudget = retryPolicy?.[errorClass]?.maxRetries
        const nextFallbackIndex = fallbackCount + 1
        const canFallback =
          fallbackEnabled &&
          isTransientErrorClass(errorClass) &&
          (classBudget === undefined || nextFallbackIndex <= classBudget)
        candidate = canFallback ? advanceCandidate() : null
        fallbackAttempt = Boolean(candidate)
        if (fallbackAttempt) {
          fallbackCount = nextFallbackIndex
          finishRetries = 0 // a fresh candidate gets a fresh budget
        }
      }
    } while (candidate || retrySameCandidate)

    throw (
      lastError ??
      new Error(
        plan ? "No routed standalone provider is configured." : "No model provider is configured."
      )
    )
  } catch (err) {
    // An abort is a user Stop, not a failure — seal the partial cleanly, and
    // say it was a Stop so the turn settles as cancelled.
    if (callerSignal.aborted) {
      await emit(stoppedSessionEnd(sessionId))
      return
    }
    const message = err instanceof Error ? err.message : String(err)
    await emit({
      type: "session_ended",
      sessionId,
      error: message,
      ...(isPluginInterceptorRefusal(err) ? { code: PLUGIN_INTERCEPTOR_REFUSED } : {}),
      ...providerHttpMetaOf(err),
      ...(err instanceof ProviderResolutionError
        ? {
            providerUnresolved: {
              ...(err.code ? { code: err.code } : {}),
              ...(err.nextAction ? { nextAction: err.nextAction } : {}),
              ...(err.providerId ? { providerId: err.providerId } : {}),
            },
          }
        : {}),
    })
  } finally {
    turnController.abort()
  }
}
