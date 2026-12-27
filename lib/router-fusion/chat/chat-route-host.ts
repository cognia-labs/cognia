/**
 * The app side of a chat route (ADR-0188): every fact `route-chat-turn` needs,
 * read from where the app already keeps it — the routing engine the send
 * built, the pricing layers, the subscription registry, the provider catalog
 * and the live settings store.
 *
 * The same host routes Run API requests (`api/run-api-host.ts`). It carries
 * the opt-in LLM classifier while the user has it on, so both
 * entry points classify Auto requests the same way, and the routing surface
 * its creator names (chat's send path passes `chat`).
 */

import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"
import { resolveModelPricingUsd } from "@cognia/provider-core/providers/model-pricing"
import type { ProviderRoutingEngine } from "@cognia/provider-routing"
import { buildRoutingEngine } from "@cognia/provider-routing/build-preview-engine"
import { getAllProviders } from "@cognia/provider-types/provider"
import { normalizeRouterFusionSettings } from "@cognia/router-fusion/settings/settings"
import type { RouterFusionSurface } from "@cognia/router-fusion/settings/switches"
import {
  credentialState,
  isPlanPaid,
  type CredentialTurn,
} from "@/lib/ai/routing/provider-credential"
import { routingPolicy } from "@/lib/ai/routing/routing-policy"
import { getSubscriptionProvider } from "@/lib/subscription/core/provider-registry"
import { useSettingsStore } from "@/stores/settings/settings-store"

import type { EngineLane } from "../engine/engine-lane"
import type { ThreadEngineLane } from "../gate/thread-engine-lane"
import { createRouteClassifier, type RouteClassifierHostDeps } from "../routing/llm-classifier"
import type { ChatRouteHost, SessionRunDeployments } from "./route-chat-turn"

/** Credential modes whose accounts can be a plan's quota rather than a metered key. */
const SUBSCRIPTION_AUTH_MODES: ReadonlySet<string> = new Set(["anthropic-oauth", "codex-oauth"])

export function runtimeEnvironment(): ChatRouteHost["environment"] {
  if (process.env.NODE_ENV === "test") return "test"
  return process.env.NODE_ENV === "production" ? "production" : "development"
}

export function createChatRouteHost(input: {
  appSettings: AppSettings
  /** The turn's conversation and agent, each of which can name the account that pays. */
  session?: ChatSession | null
  character?: Character | null
  /** The engine the send already built; without it, one over `appSettings`. */
  engine?: Pick<ProviderRoutingEngine, "planRoute" | "deps">
  /** The surface this host routes for; chat's send path passes `chat`. */
  surface?: RouterFusionSurface
  /** Test seam for the classifier's ledger, client and cache. */
  classifierDeps?: RouteClassifierHostDeps
  /** Test seam for the session's previous run; production reads the fusion database. */
  lastSessionRun?: ChatRouteHost["lastSessionRun"]
  /**
   * The engine the thread runs (`threadEngineLane`): a Cascade or Panel from a
   * Claude Code or Codex thread runs its roles there (ADR-0268 R4).
   */
  engineLane?: ThreadEngineLane
}): ChatRouteHost {
  const { appSettings } = input
  // Router + Fusion runs its own turns on the Cognia loop.
  const turn: CredentialTurn = {
    session: input.session,
    character: input.character,
    engine: "ai-sdk",
  }
  const engine =
    input.engine ??
    buildRoutingEngine(appSettings, {
      overrides: { getCredential: (id) => credentialState(appSettings, id, turn) },
    })
  const classify = createRouteClassifier(appSettings, input.classifierDeps)
  // An official engine signs in with its own account, whatever key is saved here.
  const engineLane = engineLaneOf(input.engineLane, (providerId) => {
    const definition = getSubscriptionProvider(providerId, appSettings.customProviders ?? [])
    return definition !== undefined && SUBSCRIPTION_AUTH_MODES.has(definition.authMode)
  })
  return {
    settings: normalizeRouterFusionSettings(appSettings.routerFusion),
    engineDeps: engine.deps,
    // A caller that knows nothing of the user's policy still plans under it.
    planRoute: (request) => engine.planRoute({ ...routingPolicy(appSettings), ...request }),
    pricingOf: (providerId, modelId) =>
      resolveModelPricingUsd(providerId, modelId, { settings: appSettings }),
    subscriptionCapable: (providerId) => isPlanPaid(appSettings, providerId, turn),
    // A user-defined endpoint's destination cannot be proven any more than an
    // aggregator's: neither may receive restricted data without a grant.
    isAggregator: (providerId) =>
      getAllProviders()[providerId]?.category === "aggregator" ||
      (appSettings.customProviders ?? []).some((provider) => provider.id === providerId),
    currentSettings: () => useSettingsStore.getState().settings ?? undefined,
    environment: runtimeEnvironment(),
    now: () => Date.now(),
    newId: () => globalThis.crypto.randomUUID(),
    ...(input.surface ? { surface: input.surface } : {}),
    ...(classify ? { classify } : {}),
    lastSessionRun: input.lastSessionRun ?? lastSucceededSessionRun,
    ...(engineLane ? { engineLane } : {}),
  }
}

/**
 * A thread lane with its billing: Claude Code bills the Anthropic account the
 * thread signed in with, Codex its own sign-in (a Claude Code thread's Codex
 * peer too), each a plan's quota when the registry says that account can be one.
 */
export function engineLaneOf(
  lane: ThreadEngineLane | undefined,
  subscriptionCapable: (providerId: string) => boolean
): EngineLane | undefined {
  if (!lane) return undefined
  if (lane.kind === "codex") return { ...lane, subscription: subscriptionCapable("codex") }
  return {
    kind: "claude-code",
    subscription: subscriptionCapable("anthropic"),
    ...(lane.codexPeerAgentId
      ? {
          codexPeer: {
            agentId: lane.codexPeerAgentId,
            subscription: subscriptionCapable("codex"),
          },
        }
      : {}),
  }
}

/**
 * The session's last successful run, read from the fusion database. Affinity
 * only saves money and keeps a session on the model it was answered by, so a
 * database that cannot be read routes fresh rather than refusing the turn.
 */
async function lastSucceededSessionRun(
  sessionId: string
): Promise<SessionRunDeployments | undefined> {
  try {
    const { currentFusionStore } = await import("./store-provider")
    const run = await (await currentFusionStore()).lastSucceededSessionRun(sessionId)
    return run ? { actionId: run.actionId, roleDeployments: run.roleDeployments } : undefined
  } catch {
    return undefined
  }
}
