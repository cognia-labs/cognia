"use client"
import { sessionPersonalSinkContext } from "@/lib/execution/personal-sink"

import { PLUGIN_INTERCEPTOR_REFUSED } from "@cognia/agent-config-types/plugin-interception"

// Renderer-side routing fallback retry — when a turn fails with a transient
// error and the original send carried `aliasResolution.fallbackEntries`,
// re-issue the turn against the next entry in the chain instead of bubbling
// the error up. The cache (`useChatStore.lastSendBySession`) holds the
// SendOptions verbatim so we don't re-run the full `resolveSendOptions`
// pipeline; we trust the upstream resolution and only swap provider/model.
//
// This is the implementation of the P4 follow-up TODO that previously
// lived in `hooks/chat/use-agent-chat.ts`.

import { closeSession, sendPrompt } from "@/lib/ai/agent/execution/sidecar-client"
import { createDiagnostic } from "@cognia/diagnostics"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import { useChatStore, type LastSendCacheEntry } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings"
import type { SendOptions } from "@cognia/agent-config-types"
import {
  DEFAULT_ROUTING_CONFIG,
  type ModelMappingEntry,
} from "@cognia/provider-types/model-mapping"
import { getAllProviders } from "@cognia/provider-types/provider"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { recordEvent } from "@cognia/agent-trace/emitter"
import { RoutingAttemptController } from "@cognia/provider-routing/routing-attempt-controller"
import { isProviderAllowedByDataPolicy } from "@cognia/provider-routing/provider-routing-engine"
import { isSiwcRoutingProvider } from "@cognia/provider-routing/build-preview-engine"
import {
  applyProviderAttemptLimits,
  resolveProviderAttemptOptions,
} from "@/lib/ai/providers/provider-attempt-options"
import {
  resolveAccountEnv,
  resolveAccountId,
  subscriptionAccountProviderFor,
} from "@/lib/ai/agent/execution/account-environment"
import { getAgentExecutionFlags } from "@/lib/ai/agent/execution/feature-flags"
import { builtinEngineOf, claudeCodeServesNatively } from "@/lib/ai/agent/runtime-catalog/types"
import { resolveAgentExecutionEnvironment } from "@/lib/ai/agent/execution/host-environment"
import {
  resolveAgentExecutionSpec,
  sendSpecFromResolved,
} from "@/lib/ai/agent/execution/resolve-agent-execution-spec"
import { requestedRuntimeCapabilities } from "@cognia/agent-contracts/session-operations"
import { switchChatLeaseProvider } from "@/lib/execution/chat-lease"
import {
  abortRouterFusionSend,
  MAX_LEDGERED_REROUTES,
  rerouteRouterFusionSend,
} from "@/lib/router-fusion/gate/chat-send"
import {
  classifyProviderErrorInfo,
  isTransientErrorClass,
  type ProviderErrorMeta,
} from "@cognia/provider-routing/error-classifier"

/**
 * Substring/regex set we treat as worth retrying. Real-world error strings
 * are noisy ("HTTPError 429: …" vs "rate_limit_error" vs "rate limit
 * exceeded") so the matcher is permissive.
 *
 * Keep these patterns deliberately narrow — biasing toward `permanent`
 * (no retry) prevents the renderer from silently masking real bugs by
 * grinding through the entire fallback chain.
 */
const TRANSIENT_PATTERNS: ReadonlyArray<RegExp> = [
  /timeout/i,
  /\b(rate[_ -]?limit|429)\b/i,
  /\bnetwork\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND/i,
  /\b5\d\d\b/,
  /provider[_ ]error/i,
  /overloaded|service[_ ]unavailable|unavailable/i,
]

const PERMANENT_PATTERNS: ReadonlyArray<RegExp> = [
  /unauthori[sz]ed|invalid[_ ]?api[_ ]?key|\b40[13]\b/i,
  /invalid[_ ]request|\b400\b/i,
  /missing[_ ]credential/i,
]

export type ErrorClass = "transient" | "permanent"

/**
 * Classify a sidecar-surfaced error string into the historical binary.
 * Permanent wins ties; unknown also maps to permanent so a logic bug
 * isn't silently retried across every provider in the chain.
 *
 * Kept for back-compat callers; the retry path below uses the richer
 * `classifyProviderError` taxonomy directly (special classes route
 * through their dedicated chains).
 */
export function classifyError(message: string): ErrorClass {
  if (PERMANENT_PATTERNS.some((p) => p.test(message))) return "permanent"
  if (TRANSIENT_PATTERNS.some((p) => p.test(message))) return "transient"
  return "permanent"
}

/**
 * Whether a candidate provider can carry the thread's engine on a retry. The
 * engine never moves with the provider (ADR-0268 §9). Claude Code reaches a
 * provider other than Anthropic through a gateway lease or with that
 * endpoint's own key and URL, both settled by the send resolver, which a
 * replay of the frozen options does not run again; only Anthropic qualifies.
 */
function servesEngine(options: SendOptions, providerId: string): boolean {
  return (
    builtinEngineOf(options.execution?.runtimeAdapter) !== "claude-agent-sdk" ||
    claudeCodeServesNatively(providerId)
  )
}

/** Re-issue the cached turn against `nextEntry`, updating the cache first. */
async function issueRetry(
  sessionId: string,
  cached: LastSendCacheEntry,
  nextEntry: ModelMappingEntry,
  cacheUpdate: Pick<LastSendCacheEntry, "attemptIndex" | "specialAttempts" | "retriesByClass"> & {
    fallbackReason?: string
  }
): Promise<boolean> {
  const settings = useSettingsStore.getState().settings
  const providerChanged = nextEntry.providerId !== cached.options.provider
  const currentDefinition = getSubscriptionProvider(
    cached.options.provider ?? "",
    settings?.customProviders
  )
  const nextDefinition = getSubscriptionProvider(nextEntry.providerId, settings?.customProviders)
  // A subscription failure cannot implicitly opt the user into metered billing.
  if (
    currentDefinition?.billingMode === "subscription" &&
    nextDefinition?.billingMode !== "subscription"
  )
    return false
  if (
    settings &&
    (isSiwcRoutingProvider(settings, nextEntry.providerId) ||
      isSiwcRoutingProvider(settings, cached.options.provider ?? ""))
  )
    return false
  let attemptOptions: Awaited<ReturnType<typeof resolveProviderAttemptOptions>> = {}
  let refreshedAccountEnv: Record<string, string> | undefined
  try {
    if (settings) {
      const nextAccountProvider = subscriptionAccountProviderFor(
        nextEntry.providerId,
        settings.customProviders
      )
      const sameAccountProvider =
        nextAccountProvider &&
        nextAccountProvider ===
          subscriptionAccountProviderFor(cached.options.provider ?? "", settings.customProviders)
      if (sameAccountProvider) {
        const { getSession } = await import("@/lib/db/sessions")
        const session = await getSession(sessionId)
        const character = session?.characterId
          ? await (await import("@/lib/db/characters")).resolveCharacterById(session.characterId)
          : undefined
        // After a cross-provider fallback the cache belongs to the new family,
        // while session/character pins still belong to their configured provider.
        const cleanSessionProvider = isExternalAgentProviderId(session?.providerOverride)
          ? undefined
          : session?.providerOverride
        const cleanDefaultProvider = isExternalAgentProviderId(settings.defaultProvider)
          ? undefined
          : settings.defaultProvider
        const selectionProvider =
          cleanSessionProvider ?? character?.providerId ?? cleanDefaultProvider ?? "anthropic"
        const sameSelectionFamily =
          subscriptionAccountProviderFor(selectionProvider ?? "", settings.customProviders) ===
          nextAccountProvider
        const providerAccountId = resolveAccountId(
          nextEntry.providerId,
          sameSelectionFamily ? session : null,
          sameSelectionFamily ? character : null,
          settings
        )
        const explicitAccount =
          sameSelectionFamily && Boolean(session?.accountId || character?.accountIdOverride)
        attemptOptions = await resolveProviderAttemptOptions(
          nextEntry.providerId,
          settings,
          providerAccountId,
          explicitAccount,
          nextEntry.modelId
        )
        if (
          explicitAccount &&
          nextAccountProvider !== "anthropic" &&
          !attemptOptions.providerCredentials
        )
          return false
      } else {
        const nextProviderAccountId = nextAccountProvider
          ? resolveAccountId(nextEntry.providerId, null, null, settings)
          : null
        if (providerChanged && nextAccountProvider) {
          refreshedAccountEnv = await resolveAccountEnv(
            nextEntry.providerId,
            nextProviderAccountId
          ).catch(() => undefined)
        }
        attemptOptions = await resolveProviderAttemptOptions(
          nextEntry.providerId,
          settings,
          nextProviderAccountId,
          false,
          nextEntry.modelId
        )
      }
    }
  } catch (error) {
    console.warn("routing-fallback credential resolution failed", error)
    return false
  }
  if (nextDefinition?.billingMode === "subscription" && !attemptOptions.providerCredentials?.apiKey)
    return false

  // Re-resolve the frozen execution spec when switching providers so the
  // sidecar drops the failed provider's retained runtime session expectation.
  // The engine stays the thread's (ADR-0268 §9): a fallback never moves a
  // Claude Code turn to the Cognia loop (`servesEngine` kept the candidates
  // it cannot reach off the chain).
  let nextExecution = cached.options.execution
  if (providerChanged && cached.options.execution) {
    const engine = builtinEngineOf(cached.options.execution.runtimeAdapter)
    const baseRetryForCaps: SendOptions = {
      ...cached.options,
      provider: nextEntry.providerId,
      model: nextEntry.modelId,
      expectedRuntimeSessionId: undefined,
      resumeSessionId: undefined,
      forkFromSessionId: undefined,
      initialConversation: undefined,
    }
    const { spec } = resolveAgentExecutionSpec({
      surface: "chat",
      environment: resolveAgentExecutionEnvironment(),
      flags: getAgentExecutionFlags(),
      policy: {
        executionKind: cached.options.execution.executionKind ?? "agent",
        requires: requestedRuntimeCapabilities(baseRetryForCaps),
        ...(engine ? { runtimePolicy: engine } : {}),
      },
      legacy: {
        providerId: nextEntry.providerId,
        modelId: nextEntry.modelId,
      },
      identity: {
        sessionId,
        ...(cached.options.execution.identity?.runId
          ? { runId: cached.options.execution.identity.runId }
          : {}),
        ...(cached.options.turnId ? { turnId: cached.options.turnId } : {}),
      },
    })
    nextExecution = sendSpecFromResolved(spec)
  }

  let nextEnv = cached.options.env
  if (providerChanged && (cached.options.env || refreshedAccountEnv)) {
    const cleaned: Record<string, string> = { ...(cached.options.env ?? {}) }
    for (const key of Object.keys(cleaned)) {
      if (
        key === "CLAUDE_CONFIG_DIR" ||
        key === "CLAUDE_CODE_OAUTH_TOKEN" ||
        key === "ANTHROPIC_AUTH_TOKEN" ||
        key === "ANTHROPIC_BASE_URL" ||
        key === "ANTHROPIC_API_KEY" ||
        key === "ANTHROPIC_CUSTOM_HEADERS" ||
        key.startsWith("ANTHROPIC_CUSTOM_HEADER_")
      ) {
        delete cleaned[key]
      }
    }
    const merged = { ...cleaned, ...(refreshedAccountEnv ?? {}) }
    nextEnv = Object.keys(merged).length > 0 ? merged : undefined
  }

  const retryOptions: SendOptions = {
    ...cached.options,
    provider: nextEntry.providerId,
    model: nextEntry.modelId,
    providerCredentials: attemptOptions.providerCredentials,
    protocolAdapterSpec: attemptOptions.protocolAdapterSpec,
    modelParams: attemptOptions.modelParams,
    providerConcurrencyLimit: attemptOptions.concurrentLimit,
    fallbackModel: undefined,
    ...(providerChanged
      ? {
          execution: nextExecution,
          expectedRuntimeSessionId: undefined,
          resumeSessionId: undefined,
          forkFromSessionId: undefined,
          initialConversation: undefined,
          env: nextEnv,
        }
      : {}),
    aliasResolution: cached.options.aliasResolution
      ? {
          ...cached.options.aliasResolution,
          resolvedTo: {
            providerId: nextEntry.providerId,
            modelId: nextEntry.modelId,
          },
        }
      : undefined,
  }
  Object.assign(
    retryOptions,
    applyProviderAttemptLimits(
      retryOptions,
      settings ?? undefined,
      cached.options.modelParams?.maxOutputTokens
    )
  )

  // Router + Fusion (ADR-0188 D5): a ledgered turn's retry is a visible reroute
  // — the next candidate is routed through the hard filters and gets a run of
  // its own before anything is sent, or the retry does not happen.
  let dispatchOptions = retryOptions
  let routerFusionRunStarted = false
  if (cached.options.routerFusion) {
    try {
      const { getSession } = await import("@/lib/db/sessions")
      const session = await getSession(sessionId)
      const rerouted = await rerouteRouterFusionSend({
        sessionId,
        options: retryOptions,
        workspaceId: session?.projectId ?? null,
        settings,
      })
      if (rerouted.kind === "refused") {
        console.warn("routing-fallback reroute refused by Router + Fusion", rerouted.code)
        return false
      }
      dispatchOptions = rerouted.options
      routerFusionRunStarted = Boolean(dispatchOptions.routerFusion)
    } catch (error) {
      console.warn("routing-fallback reroute failed", error)
      return false
    }
  }

  // Recheck after asynchronous vault and routing work: plugin unload or a
  // Router + Fusion substitution must not bypass the billing boundary.
  if (
    (currentDefinition?.billingMode === "subscription" &&
      getSubscriptionProvider(cached.options.provider ?? "", settings?.customProviders) !==
        currentDefinition) ||
    ((currentDefinition?.billingMode === "subscription" ||
      nextDefinition?.billingMode === "subscription") &&
      (getSubscriptionProvider(dispatchOptions.provider ?? "", settings?.customProviders)
        ?.billingMode !== "subscription" ||
        !dispatchOptions.providerCredentials?.apiKey))
  ) {
    if (routerFusionRunStarted)
      await abortRouterFusionSend(
        sessionId,
        dispatchOptions,
        "Subscription billing boundary changed"
      )
    return false
  }

  // Bump the cache *before* the IPC so a second consecutive failure
  // increments cleanly and a concurrent read sees the post-bump state.
  useChatStore.getState().setLastSend(sessionId, {
    startedAt: Date.now(),
    content: cached.content,
    options: dispatchOptions,
    attemptIndex: cacheUpdate.attemptIndex,
    ...(cacheUpdate.specialAttempts ? { specialAttempts: cacheUpdate.specialAttempts } : {}),
    retriesByClass: cacheUpdate.retriesByClass ?? cached.retriesByClass,
    ...(cached.options.routerFusion
      ? { routerFusionReroutes: (cached.routerFusionReroutes ?? 0) + 1 }
      : {}),
    // An addressed turn stays addressed across a provider fallback: the seal
    // still names the route the user typed.
    ...(cached.routeStamp ? { routeStamp: cached.routeStamp } : {}),
    requestedProviderId: cached.requestedProviderId ?? cached.options.provider,
    requestedModelId: cached.requestedModelId ?? cached.options.model,
    ...(cacheUpdate.fallbackReason ? { fallbackReason: cacheUpdate.fallbackReason } : {}),
  })

  try {
    await switchChatLeaseProvider(sessionId, nextEntry.providerId, attemptOptions.concurrentLimit)
    if (providerChanged && typeof closeSession === "function") {
      await closeSession(sessionId).catch(() => undefined)
    }
    await sendPrompt(sessionId, cached.content, dispatchOptions)
    // Least-busy signal: the retry is now in flight against the next
    // provider (the failed attempt was settled by `session_ended`).
    const { useInFlightStore } = await import("@/stores/settings/in-flight-store")
    useInFlightStore.getState().begin(sessionId, nextEntry.providerId)
    // Disclose the substitution. This turn is now running on a provider the
    // user did not choose, which changes cost and output quality — not
    // something to leave unsaid.
    //
    // Replaces a hard-coded English `toast.message(...)` that fired *before*
    // the retry was issued: it promised a provider swap that could still fail,
    // and being built in `lib/` it could never be shown in another language.
    dispatchDiagnostic(
      createDiagnostic("degradedFallback", {
        source: "provider",
        meta: {
          sessionId,
          providerId: nextEntry.providerId,
          modelId: nextEntry.modelId,
          attempts: cacheUpdate.attemptIndex,
        },
      }),
      undefined,
      sessionPersonalSinkContext(sessionId)
    )
    if (dispatchOptions.spanId) {
      const attributes = {
        attemptIndex: cacheUpdate.attemptIndex,
        providerId: nextEntry.providerId,
        modelId: nextEntry.modelId,
      }
      recordEvent(dispatchOptions.spanId, {
        name: "routing.fallback",
        at: Date.now(),
        attributes,
      })
      recordEvent(dispatchOptions.spanId, {
        name: "routing.attempt",
        at: Date.now(),
        attributes,
      })
    }
    return true
  } catch (err) {
    // The next `session_ended` event will route through this function
    // again. Treat the IPC throw as "no retry scheduled" so the caller
    // surfaces the original error if no further retry happens.
    console.warn("routing-fallback retry sendPrompt failed", err)
    if (routerFusionRunStarted) {
      await abortRouterFusionSend(
        sessionId,
        dispatchOptions,
        err instanceof Error ? err.message : String(err)
      )
    }
    return false
  }
}

/**
 * Returns true when a retry was actually scheduled (caller must suppress
 * the error toast and keep the chat in `streaming`); false otherwise.
 *
 * The function is deliberately tolerant: any failure to read the cache or
 * call the IPC is treated as "no retry" and the caller surfaces the
 * original error.
 */
export async function attemptRoutingFallback(
  sessionId: string,
  errorMessage: string,
  meta: ProviderErrorMeta & { code?: string } = {}
): Promise<boolean> {
  if (meta.code === PLUGIN_INTERCEPTOR_REFUSED) return false
  const settings = useSettingsStore.getState().settings
  // Default-on: only `=== false` disables. `?? true` would also match the
  // intent but keeps an unrecognised falsy value in line with the type.
  if (settings?.routingFallbackEnabled === false) return false

  const cached = useChatStore.getState().lastSendBySession[sessionId]
  if (!cached) return false
  const currentProviderId = cached.options.provider ?? ""
  if (
    currentProviderId.includes(":") &&
    !getAllProviders()[currentProviderId] &&
    !settings?.customProviders?.some((provider) => provider.id === currentProviderId)
  )
    return false
  if (
    cached.options.providerCredentials?.protocol === "chatgpt-siwc" ||
    (settings && isSiwcRoutingProvider(settings, cached.options.provider ?? ""))
  )
    return false
  // Never replay after the first visible assistant frame or tool dispatch.
  if (cached.routingCommitted) return false
  // A ledgered turn reroutes at most MAX_LEDGERED_REROUTES times (ADR-0188 D5).
  const ledgered = Boolean(cached.options.routerFusion)
  if (ledgered && (cached.routerFusionReroutes ?? 0) >= MAX_LEDGERED_REROUTES) return false

  // Use the structured meta (real HTTP status) when the sidecar captured it so
  // an unclassifiable message ("upstream connect error" with a 429) still
  // routes correctly. No backoff is applied here: the fallback targets a
  // DIFFERENT provider, so the failed provider's Retry-After is irrelevant —
  // that delay is honoured by the breaker cooldown in `recordProviderOutcome`.
  const errorClass = classifyProviderErrorInfo(errorMessage, meta).errorClass

  const maxFallbackAttempts =
    settings?.routingConfig?.maxFallbackAttempts ?? DEFAULT_ROUTING_CONFIG.maxFallbackAttempts
  const totalSpecialAttempts = Object.values(cached.specialAttempts ?? {}).reduce(
    (sum, count) => sum + (count ?? 0),
    0
  )
  const totalFallbacksUsed = cached.attemptIndex + totalSpecialAttempts
  const isCandidateAllowedByPolicy = (entry: ModelMappingEntry) =>
    servesEngine(cached.options, entry.providerId) &&
    isProviderAllowedByDataPolicy(
      entry.providerId,
      settings?.autoRouting?.dataPolicy,
      settings?.autoRouting?.excludedProviders,
      (id) => isLocalProviderName(id as Parameters<typeof isLocalProviderName>[0])
    )

  // ── Special classes: dedicated chains (LiteLLM context_window /
  // content_policy fallbacks). A same-sized model fails a context overflow
  // the same way, so these NEVER grind the main chain — either the mapping
  // declared a dedicated chain or the error surfaces. Still bound by the same
  // global max-fallback budget and hard data-policy constraints as normal
  // retries.
  const specialKey =
    errorClass === "context-window-exceeded"
      ? ("contextWindowExceeded" as const)
      : errorClass === "content-policy"
        ? ("contentPolicy" as const)
        : undefined
  if (specialKey) {
    // A refusal is never answered by asking another model (D5): a ledgered
    // turn surfaces a content-policy failure as it is.
    if (ledgered && specialKey === "contentPolicy") {
      useChatStore.getState().clearLastSend(sessionId)
      return false
    }
    if (totalFallbacksUsed >= maxFallbackAttempts) {
      useChatStore.getState().clearLastSend(sessionId)
      return false
    }
    const chain = cached.options.aliasResolution?.specialFallbacks?.[specialKey] ?? []
    let cursor = cached.specialAttempts?.[specialKey] ?? 0
    while (cursor < chain.length && !isCandidateAllowedByPolicy(chain[cursor])) {
      cursor += 1
    }
    if (chain.length === 0 || cursor >= chain.length) {
      useChatStore.getState().clearLastSend(sessionId)
      return false
    }
    return issueRetry(sessionId, cached, chain[cursor], {
      attemptIndex: cached.attemptIndex,
      specialAttempts: { ...cached.specialAttempts, [specialKey]: cursor + 1 },
      fallbackReason:
        specialKey === "contextWindowExceeded" ? "fallback-context" : "fallback-content-policy",
    })
  }

  const fallbackEntries = cached.options.aliasResolution?.fallbackEntries ?? []
  let nextIndex = cached.attemptIndex + 1
  let nextEntry: ModelMappingEntry | undefined
  if (cached.options.routingPlan) {
    const controller = new RoutingAttemptController(
      cached.options.routingPlan,
      Math.max(0, maxFallbackAttempts - totalSpecialAttempts),
      undefined,
      {
        phase: cached.routingCommitted ? "committed" : "inFlight",
        candidateIndex: cached.attemptIndex,
      }
    )
    let advanced = controller.failAndAdvance()
    while (advanced && !isCandidateAllowedByPolicy(advanced)) {
      advanced = controller.failAndAdvance()
    }
    nextEntry = advanced ?? undefined
    nextIndex = controller.state.candidateIndex
  } else {
    while (
      nextIndex < fallbackEntries.length &&
      !isCandidateAllowedByPolicy(fallbackEntries[nextIndex])
    ) {
      nextIndex += 1
    }
    if (nextIndex + totalSpecialAttempts <= maxFallbackAttempts) {
      nextEntry = fallbackEntries[nextIndex]
    }
  }
  if (!nextEntry) {
    useChatStore.getState().clearLastSend(sessionId)
    return false
  }

  if (!isTransientErrorClass(errorClass)) return false

  // Per-error-class retry budget from the mapping (absent = the historical
  // retry-through-the-whole-chain behavior; 0 disables the class).
  const policy =
    cached.options.aliasResolution?.retryPolicy ?? cached.options.routingPlan?.retryPolicy
  const budget = policy?.[errorClass]?.maxRetries
  const used = cached.retriesByClass?.[errorClass] ?? 0
  if (budget !== undefined && used >= budget) return false

  return issueRetry(sessionId, cached, nextEntry, {
    attemptIndex: nextIndex,
    retriesByClass: { ...cached.retriesByClass, [errorClass]: used + 1 },
    specialAttempts: cached.specialAttempts,
    fallbackReason: `fallback-transient:${errorClass}`,
  })
}
