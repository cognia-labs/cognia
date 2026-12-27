/**
 * The attempts of one routed turn, driven to an answer. Agents, squads, rooms
 * and workflow prompts all run theirs here; chat, whose turns end in events
 * rather than in a promise, asks the same controller and the same rules from
 * `lib/claude/routing-fallback.ts`.
 */

import { recordEvent } from "@cognia/agent-trace/emitter"
import type {
  AppSettings,
  BuiltinEngine,
  Character,
  ChatSession,
  SendOptions,
} from "@cognia/agent-config-types"
import type { AgentExecutionSurface } from "@cognia/agent-config-types/agent-execution"
import {
  fallbackReasonOf,
  RoutingAttemptController,
  type RoutingAttemptPolicy,
} from "@cognia/provider-routing/routing-attempt-controller"
import type { RouteCandidate, RoutingPlan } from "@cognia/provider-types/auto-router"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"

import type {
  CaptureStreamEvent,
  RunAndCaptureOptions,
  RunAndCaptureResult,
} from "@/lib/ai/agent/execution/capture-types"
import { attemptFailureOf, type AttemptFailure } from "@/lib/ai/routing/attempt-failure"
import { routingAttemptPolicy } from "@/lib/ai/routing/attempt-policy"
import { routingPlanTraceAttributes } from "@/lib/ai/routing/plan-trace-attributes"
import { prepareRoutedAttempt } from "@/lib/ai/routing/prepare-attempt"
import type { UsedCredential } from "@/lib/ai/routing/provider-credential"
import {
  announceBillingStart,
  announceKeptPlan,
  announceRefusedChoice,
} from "@/lib/ai/routing/route-notices"
import {
  beginProviderAttempt,
  type AttemptUsage,
  type ProviderAttemptIdentity,
} from "@/lib/claude/provider-telemetry"

export type FallbackReason = ReturnType<typeof fallbackReasonOf>

export interface RoutedAttempt {
  /** Attempts already sent before this one. */
  fallbacks: number
  /** What the last provider that failed was left for. */
  reason?: FallbackReason
  /** Output or a tool call reached the user: whatever happens now, the turn is not repeated. */
  commit(trigger: string): void
  /** What the request signs in with, once that is known. */
  signsInWith(credential: UsedCredential | undefined): void
  /** Called before a request that keeps its own record, as a sidecar capture does. */
  recordedElsewhere(): void
}

/** Who the requests belong to, for a surface that sends them itself. A sidecar capture records its own. */
export interface AttemptRecord<T> extends Omit<ProviderAttemptIdentity, "providerId" | "modelId"> {
  usageOf(value: T): AttemptUsage | undefined
}

export interface RoutedAttemptsInput<T> {
  plan: RoutingPlan
  policy: RoutingAttemptPolicy
  /** Throws when the candidate failed or could not be asked. */
  attempt(candidate: RouteCandidate, attempt: RoutedAttempt): Promise<T>
  signal?: AbortSignal
  /** The conversation the user would look for the turn in. */
  sessionId?: string
  /** The span of the turn that carries its routing events. */
  spanId?: string
  record?: AttemptRecord<T>
  onFailure?(candidate: RouteCandidate, failure: AttemptFailure): void
  /** Asked after a failure and before the next candidate. False ends the turn. */
  mayContinue?(): Promise<boolean>
}

/** Resolves with the first answer. Rejects with what the last provider that was asked said. */
export async function runRoutedAttempts<T>({
  plan,
  policy,
  attempt,
  signal,
  sessionId,
  spanId,
  record,
  onFailure,
  mayContinue,
}: RoutedAttemptsInput<T>): Promise<T> {
  const controller = new RoutingAttemptController(plan, policy)
  const trace = (name: string, attributes: Record<string, unknown>) => {
    if (spanId) {
      recordEvent(spanId, {
        name,
        at: Date.now(),
        attributes: {
          decisionId: plan.decisionId,
          attemptIndex: controller.fallbacksSent,
          ...attributes,
        },
      })
    }
  }
  let candidate = controller.begin()
  if (!candidate) throw new Error("No model is available for this request.")
  announceRefusedChoice(plan)
  if (spanId) {
    recordEvent(spanId, {
      name: "routing.plan",
      at: Date.now(),
      attributes: routingPlanTraceAttributes(plan),
    })
  }
  let providerError: unknown
  let reason: FallbackReason | undefined
  let lastAsked: ModelMappingEntry = plan.passedOver ?? plan.selected
  /** Tells of a key that takes over from the plan the route starts on, once it is really asked. */
  const wasAsked = (asked: RouteCandidate) => {
    if (policy.startsBilling?.(asked, lastAsked)) {
      announceBillingStart(lastAsked.providerId, asked.providerId, sessionId)
    }
    lastAsked = asked
  }
  for (;;) {
    const current: RouteCandidate = candidate
    const { providerId, modelId } = current
    trace("routing.attempt", { providerId, modelId })
    const request = record && beginProviderAttempt({ ...record, providerId, modelId })
    try {
      const value = await attempt(current, {
        fallbacks: controller.fallbacksSent,
        ...(reason ? { reason } : {}),
        commit: (trigger) => {
          if (controller.isCommitted) return
          controller.commit()
          wasAsked(current)
          trace("routing.commit", { trigger })
        },
        signsInWith: (credential) => request?.signsInWith(credential),
        recordedElsewhere: () => request?.handedOver(),
      })
      wasAsked(current)
      request?.succeeded(record?.usageOf(value))
      return value
    } catch (error) {
      const failure = attemptFailureOf(error, { aborted: signal?.aborted })
      if (failure.kind !== "unsent") wasAsked(current)
      request?.failed(failure)
      onFailure?.(current, failure)
      if (failure.kind === "provider") {
        providerError = error
        reason = fallbackReasonOf(failure.errorClass)
      }
      const next =
        failure.kind === "provider"
          ? controller.fail(failure.errorClass)
          : failure.kind === "unsent"
            ? controller.skip()
            : controller.end()
      if (!next && failure.kind !== "ended" && policy.keptOnPlan?.()) {
        announceKeptPlan(providerId, sessionId)
      }
      if (!next || (mayContinue && !(await mayContinue()))) {
        // A candidate that could not be asked says less than the provider that failed.
        throw failure.kind === "unsent" ? (providerError ?? error) : error
      }
      candidate = next
      trace("routing.fallback", { providerId: next.providerId, modelId: next.modelId })
    }
  }
}

/** Whether the event is something the user can see or a tool can have acted on. */
export function commitsAttempt(event: CaptureStreamEvent): boolean {
  return (event.type === "text-delta" && event.delta.length > 0) || event.type === "tool-call"
}

export interface RoutedCaptureInput {
  sessionId: string
  /** The turn as it was resolved. Its `routingPlan` says what else may answer it. */
  options: SendOptions
  settings: AppSettings | null | undefined
  surface: AgentExecutionSurface
  /** Whose account choices the turn follows. */
  session?: ChatSession | null
  character?: Character | null
  engine?: BuiltinEngine
  temperature?: number
  /** The span that carries the routing events, when it is not the turn's own. */
  spanId?: string
  capture: RunAndCaptureOptions
  /** Sends one attempt. The capture options are complete; pass them on. */
  send(options: SendOptions, capture: RunAndCaptureOptions): Promise<RunAndCaptureResult>
}

export interface RoutedCaptureResult extends Pick<RoutedAttempt, "fallbacks" | "reason"> {
  result: RunAndCaptureResult
  /** The options of the attempt that answered. */
  options: SendOptions
}

/** How long the runtime of a failed attempt may take to prove that it stopped. */
const EXECUTOR_STOP_TIMEOUT_MS = 2_000

/** A turn through the sidecar, its routing fallbacks included. */
export async function runRoutedCapture({
  sessionId,
  options: resolved,
  settings,
  surface,
  session,
  character,
  engine,
  temperature,
  spanId = resolved.spanId,
  capture,
  send,
}: RoutedCaptureInput): Promise<RoutedCaptureResult> {
  const plan = resolved.routingPlan
  if (!plan || !settings) {
    return { result: await send(resolved, capture), options: resolved, fallbacks: 0 }
  }
  let options = resolved
  let first = true
  let executorStopped: Promise<void> | undefined
  return runRoutedAttempts({
    plan,
    policy: routingAttemptPolicy({
      settings,
      plan,
      alias: resolved.aliasResolution,
      engine,
      session,
      character,
    }),
    signal: capture.signal,
    sessionId,
    spanId,
    // Two attempts share one session and one working folder. The next starts
    // only after the runtime of the last one is gone.
    mayContinue: () => retireExecutor(sessionId, executorStopped),
    attempt: async (candidate, { fallbacks, reason, commit }) => {
      if (!first) {
        options = await prepareRoutedAttempt({
          candidate,
          previous: options,
          settings,
          surface,
          sessionId,
          session,
          character,
          engine,
          temperature,
        })
      }
      first = false
      executorStopped = undefined
      const result = await send(options, {
        ...capture,
        ...(capture.onExecutorStarted
          ? {
              onExecutorStarted: (stopped: Promise<void>) => {
                executorStopped = stopped
                capture.onExecutorStarted?.(stopped)
              },
            }
          : {}),
        onEvent: (event) => {
          if (commitsAttempt(event)) commit(event.type)
          capture.onEvent?.(event)
        },
      })
      return { result, options, fallbacks, ...(reason ? { reason } : {}) }
    },
  })
}

async function retireExecutor(
  sessionId: string,
  stopped: Promise<void> | undefined
): Promise<boolean> {
  const { closeSession } = await import("@/lib/ai/agent/execution/sidecar-client")
  try {
    await closeSession(sessionId)
  } catch {
    // A runtime nobody tracks owes no proof; a tracked one is asked for it below.
  }
  if (!stopped) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      stopped.then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), EXECUTOR_STOP_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
