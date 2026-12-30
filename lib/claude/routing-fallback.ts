"use client"

/**
 * The next attempt of a chat turn whose provider failed. A chat turn ends in an
 * event rather than in a promise, so its attempts cannot run in
 * `runRoutedAttempts`. They follow the same controller, rules and preparation;
 * where the turn stands between two events is kept in
 * `useChatStore.lastSendBySession`.
 */

import type { SendOptions } from "@cognia/agent-config-types"
import { recordEvent } from "@cognia/agent-trace/emitter"
import { createDiagnostic } from "@cognia/diagnostics"
import {
  fallbackReasonOf,
  RoutingAttemptController,
  type RoutingAttemptCursor,
} from "@cognia/provider-routing/routing-attempt-controller"
import type { RouteCandidate } from "@cognia/provider-types/auto-router"
import type { ProviderErrorClass } from "@cognia/provider-types/error-class"

import { closeSession, sendPrompt } from "@/lib/ai/agent/execution/sidecar-client"
import { builtinEngineOf } from "@/lib/ai/agent/runtime-catalog/types"
import { resolveAccountId } from "@/lib/ai/agent/execution/account-environment"
import { attemptFailureOf } from "@/lib/ai/routing/attempt-failure"
import { routingAttemptPolicy, staysOnBilling } from "@/lib/ai/routing/attempt-policy"
import { prepareRoutedAttempt } from "@/lib/ai/routing/prepare-attempt"
import type { CredentialTurn } from "@/lib/ai/routing/provider-credential"
import { announceBillingStart, announceKeptPlan } from "@/lib/ai/routing/route-notices"
import { resolveCharacterById } from "@/lib/db/characters"
import { getSession } from "@/lib/db/sessions"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { switchChatLeaseProvider } from "@/lib/execution/chat-lease"
import { sessionPersonalSinkContext } from "@/lib/execution/personal-sink"
import {
  abortRouterFusionSend,
  isRouterFusionRouted,
  MAX_LEDGERED_REROUTES,
  rerouteRouterFusionSend,
} from "@/lib/router-fusion/gate/chat-send"
import { RouterFusionRefusalError } from "@/lib/router-fusion/gate/faults"
import {
  budgetInputOf,
  enforceCostBudget,
  enforceOfficialQuotaProtection,
  isCostBudgetConfigured,
} from "@/lib/usage/cost-budget-gate"
import { useChatStore, type LastSendCacheEntry } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import { useInFlightStore } from "@/stores/settings/in-flight-store"

/**
 * Sends a turn whose provider failed with `errorClass` to its next candidate. False means no other
 * attempt is on its way and the failure stands.
 */
export async function attemptRoutingFallback(
  sessionId: string,
  errorClass: ProviderErrorClass
): Promise<boolean> {
  const { settings } = useSettingsStore.getState()
  const cached = useChatStore.getState().lastSendBySession[sessionId]
  const plan = cached?.options.routingPlan
  if (!cached || !plan || !settings) return false
  let turn: CredentialTurn
  try {
    turn = await turnOf(sessionId, cached.options)
  } catch (error) {
    console.warn("the account of a failed turn could not be read", error)
    return false
  }
  const policy = routingAttemptPolicy({
    settings,
    plan,
    alias: cached.options.aliasResolution,
    ...turn,
    ...(cached.options.routerFusion ? { ledgeredReroutes: MAX_LEDGERED_REROUTES } : {}),
  })
  const controller = new RoutingAttemptController(plan, policy, {
    fallbacksSent: cached.attemptIndex,
    cursor: cached.attemptCursor,
    committed: cached.routingCommitted,
  })
  const failed = controller.current()
  const send = async (attempt: PlannedFallback, ask: boolean): Promise<boolean> => {
    const options = await prepareFallback(sessionId, cached, attempt.candidate, turn, ask)
    const next = { providerId: options.provider!, modelId: options.model! }
    const leavesPlan = failed && policy.startsBilling?.(next, failed)
    const entry: LastSendCacheEntry = {
      startedAt: Date.now(),
      content: cached.content,
      options,
      attemptIndex: attempt.fallbacksSent,
      attemptCursor: attempt.cursor,
      // An addressed turn stays addressed: the seal still names the route the
      // user typed.
      ...(cached.routeStamp ? { routeStamp: cached.routeStamp } : {}),
      requestedProviderId: cached.requestedProviderId ?? cached.options.provider,
      requestedModelId: cached.requestedModelId ?? cached.options.model,
      fallbackReason: fallbackReasonOf(errorClass),
    }
    return sendFallback(sessionId, entry, leavesPlan ? failed.providerId : undefined)
  }
  let overLimit: PlannedFallback | undefined
  for (let candidate = controller.fail(errorClass); candidate; candidate = controller.skip()) {
    const attempt: PlannedFallback = {
      candidate,
      fallbacksSent: controller.fallbacksSent,
      cursor: controller.snapshot(),
    }
    try {
      return await send(attempt, false)
    } catch (error) {
      if (error instanceof OverLimitError) {
        if (error.approvable) overLimit ??= attempt
        continue
      }
      console.warn("routing fallback could not be sent", error)
      if (attemptFailureOf(error).kind !== "unsent") return false
    }
  }
  // Everyone left is over a spending limit. One question, about the first of them.
  if (overLimit) {
    try {
      return await send(overLimit, true)
    } catch (error) {
      if (!(error instanceof OverLimitError)) {
        console.warn("routing fallback could not be sent", error)
      }
      return false
    }
  }
  if (failed && policy.keptOnPlan?.()) announceKeptPlan(failed.providerId, sessionId)
  return false
}

/** A candidate and where the turn stands in its lists when it is that candidate's go. */
interface PlannedFallback {
  candidate: RouteCandidate
  fallbacksSent: number
  cursor: RoutingAttemptCursor
}

/** The candidate's own spending limit or plan quota does not let the turn go to it. */
class OverLimitError extends Error {
  override readonly name = "OverLimitError"

  /** `approvable`: a person may let it through, which a plan's quota protection never asks. */
  constructor(readonly approvable: boolean) {
    super("The fallback is over its spending limit.")
  }
}

/**
 * Whose account choices the turn follows, on the engine its thread names. A
 * fallback never moves it to another one (ADR-0268 §9).
 */
async function turnOf(sessionId: string, { execution }: SendOptions): Promise<CredentialTurn> {
  const session = await getSession(sessionId)
  const character = session?.characterId
    ? await resolveCharacterById(session.characterId)
    : undefined
  return { session, character, engine: builtinEngineOf(execution?.runtimeAdapter) }
}

/** The next candidate's options, with a Router + Fusion run of its own when the turn is ledgered. */
async function prepareFallback(
  sessionId: string,
  { options: previous }: LastSendCacheEntry,
  candidate: RouteCandidate,
  turn: CredentialTurn,
  /** Whether a person is asked when the candidate is over a spending limit. */
  ask: boolean
): Promise<SendOptions> {
  const settings = useSettingsStore.getState().settings!
  let options = await prepareRoutedAttempt({
    candidate,
    previous,
    settings,
    surface: "chat",
    sessionId,
    ...turn,
  })
  // The failed turn's run was sealed when it ended. The retry of a routed turn
  // is a visible reroute (ADR-0188): it passes the hard filters and is budgeted
  // anew, or it does not happen.
  if (isRouterFusionRouted(previous)) {
    const rerouted = await rerouteRouterFusionSend({
      sessionId,
      options,
      workspaceId: turn.session?.projectId ?? null,
      settings,
    })
    if (rerouted.kind === "refused") {
      throw new RouterFusionRefusalError(
        rerouted.code,
        "Router + Fusion refused the fallback of this turn."
      )
    }
    options = rerouted.options
  }
  // What the first attempt was allowed to spend says nothing about this one:
  // another provider has its own limits, and an approval covers one request.
  if (isCostBudgetConfigured()) {
    const accountId = resolveAccountId(options.provider!, turn.session, turn.character, settings)
    const input = {
      ...budgetInputOf(options),
      ...(accountId ? { providerAccountId: accountId } : {}),
      ...(turn.session?.projectId ? { projectId: turn.session.projectId } : {}),
      ...(options.turnId ? { runId: options.turnId } : {}),
      sessionId,
      ask,
    }
    // A ledgered run holds the budget itself (ADR-0188 D35).
    const budget = options.routerFusion
      ? await enforceOfficialQuotaProtection(input)
      : await enforceCostBudget(input)
    if (!budget.allowed) {
      await abortRouterFusionSend(sessionId, options, "The fallback is over its limit.")
      throw new OverLimitError(!budget.quotaProtection?.blocked)
    }
  }
  // All of this took time and Router + Fusion may have picked another
  // provider: a plugin can be gone, and the user can have moved on.
  const current = useChatStore.getState().lastSendBySession[sessionId]
  const billingChanged = !staysOnBilling(
    settings,
    previous.provider ?? "anthropic",
    options.provider!,
    { ...turn, mayChangePayer: previous.routingPlan?.mayChangePayer }
  )
  if (billingChanged || current?.options !== previous) {
    const reason = billingChanged
      ? "The fallback would change who pays for the turn."
      : "The turn is over."
    await abortRouterFusionSend(sessionId, options, reason)
    throw new DOMException(reason, "AbortError")
  }
  return options
}

async function sendFallback(
  sessionId: string,
  entry: LastSendCacheEntry,
  /** The plan that paid until now, when a metered key takes over. */
  leftPlan?: string
): Promise<boolean> {
  const { options, content, attemptIndex } = entry
  const providerId = options.provider!
  const previous = useChatStore.getState().lastSendBySession[sessionId]?.options
  // Everything the turn's own events read is in place before it can answer.
  useChatStore.getState().setLastSend(sessionId, entry)
  useInFlightStore.getState().begin(sessionId, providerId, { modelId: options.model })
  try {
    await switchChatLeaseProvider(sessionId, providerId, options.providerConcurrencyLimit)
    if (previous?.provider !== providerId) await closeSession(sessionId).catch(() => undefined)
    await sendPrompt(sessionId, content, options)
  } catch (error) {
    useInFlightStore.getState().settle(sessionId)
    await abortRouterFusionSend(
      sessionId,
      options,
      error instanceof Error ? error.message : String(error)
    )
    console.warn("routing fallback could not be sent", error)
    return false
  }
  // The turn now runs on a model the user did not choose, which changes its
  // cost and its answer. A key that takes over from a plan is the bigger news.
  if (!leftPlan || !announceBillingStart(leftPlan, providerId, sessionId)) {
    dispatchDiagnostic(
      createDiagnostic("degradedFallback", {
        source: "provider",
        meta: { sessionId, providerId, modelId: options.model, attempts: attemptIndex },
      }),
      undefined,
      sessionPersonalSinkContext(sessionId)
    )
  }
  if (options.spanId) {
    const attributes = {
      decisionId: options.routingPlan?.decisionId,
      attemptIndex,
      providerId,
      modelId: options.model,
    }
    for (const name of ["routing.fallback", "routing.attempt"]) {
      recordEvent(options.spanId, { name, at: Date.now(), attributes })
    }
  }
  return true
}
