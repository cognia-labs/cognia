/**
 * Shared renderer-side `LlmClient` factory for direct (non-sidecar) provider
 * calls.
 *
 * Some features run a provider call straight from the renderer instead of
 * through the Claude sidecar: the `/goal` judge (`lib/goal/judge-client.ts`)
 * and the background "utility model" tasks — conversation-title + timeline
 * label (`lib/ai/generation/utility-client.ts`). Which model they run on, with
 * which key and address, is `resolveBackgroundConnection`'s answer
 * (`lib/ai/background-model.ts`); this module turns it into a client.
 *
 * Returns `null` (a signal, not an error) when nothing may or can serve the
 * call: no key in the renderer (a legacy `ANTHROPIC_API_KEY`-env-only setup
 * keeps it in the sidecar), no model, or a data policy that leaves no provider.
 * `backgroundCallRefusal` says which, for a feature that reports failures.
 */

import type {
  AgentModelRole,
  AppSettings,
  Character,
  ChatSession,
} from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"
import { ledgerUtilityCalls, type UtilityRunOrigin } from "@/lib/router-fusion/gate/utility-ledger"
import type { RouterFusionSurface } from "@cognia/router-fusion/settings/switches"
import { createLlmClient, type LlmClient } from "@/lib/twin/distill/llm"
import {
  announceBackgroundBilling,
  canSignIn,
  resolveBackgroundConnection,
  type BackgroundConnectionResult,
  type BackgroundModelRefusal,
} from "@/lib/ai/background-model"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  type ProviderSettingsEntry,
  type RichCustomProviderEntry,
} from "@/lib/ai/provider-resolution"
import { sessionWorkspaceId } from "@/lib/workspace/session-workspace"
import { createHostLlmClient, shouldUseHostLlmClient } from "./host-llm-client"

export interface BuildRendererLlmClientArgs {
  session: ChatSession | null | undefined
  appSettings: AppSettings | null | undefined
  /** Telemetry-only feature id forwarded to the resolver. */
  featureId: string
  /** Explicit per-feature provider id override (highest priority). */
  providerOverride?: string
  /**
   * Explicit per-feature model id override (highest priority). Without a
   * provider it runs on the one that offers it.
   */
  modelOverride?: string
  /** The conversation's agent, when the caller has it. */
  agent?: Character | null
  /** `utility` runs on the provider's cheapest current model. */
  role?: AgentModelRole
  /** The call is a step of the conversation's own turn; see `background-model`. */
  ownTurn?: boolean
  /**
   * Which Router + Fusion surface owns this call (ADR-0188 D27/D36). Background
   * utilities — titles, labels, judges — are `utilityLedger`; a call a workflow
   * node or an agent makes is `agentsWorkflows`. With that surface's switch off
   * (the default) the client comes back exactly as it is built here.
   */
  ledgerSurface?: Extract<RouterFusionSurface, "utilityLedger" | "agentsWorkflows">
  /** Where the run came from, for the run list. Defaults to the surface's own kind. */
  ledgerOrigin?: UtilityRunOrigin
  /**
   * Workspace the call belongs to, for the data-class policy (D30). Omitted,
   * it is the session's own workspace (`sessionWorkspaceId`), and none without a
   * session. Pass it explicitly when the call's data belongs somewhere the
   * session does not say — a workflow step, a team's workspace — or `null` to
   * attribute none.
   */
  workspaceId?: string | null
}

function connectionFor(
  args: BuildRendererLlmClientArgs,
  viaPairedHost: boolean
): BackgroundConnectionResult {
  const { providerOverride: provider, modelOverride: model } = args
  return resolveBackgroundConnection({
    settings: args.appSettings,
    session: args.session,
    agent: args.agent,
    override: { provider, model },
    role: args.role,
    ownTurn: args.ownTurn,
    featureId: args.featureId,
    viaPairedHost,
  })
}

/**
 * Why `buildRendererLlmClient` returns `null` for these arguments, or `null`
 * when it builds a client.
 */
export function backgroundCallRefusal(
  args: BuildRendererLlmClientArgs
): BackgroundModelRefusal | null {
  const connection = connectionFor(args, shouldUseHostLlmClient())
  if (connection.kind === "refused") return connection.reason
  return isRendererExecutableProtocol(connection.protocol) ? null : "not-configured"
}

/** Build the `LlmClient` for a renderer-side feature call. */
export function buildRendererLlmClient(args: BuildRendererLlmClientArgs): LlmClient | null {
  const { session, appSettings, featureId, ledgerSurface = "utilityLedger", ledgerOrigin } = args
  const viaHost = shouldUseHostLlmClient()
  const connection = connectionFor(args, viaHost)
  if (connection.kind === "refused") {
    if (connection.reason === "data-policy") {
      loggers.ai.info("Background call skipped by the data policy", {
        featureId,
        providerId: connection.providerId,
      })
    }
    return null
  }
  // Protocols without a renderer executor run only in the sidecar's adapters,
  // so utility features degrade gracefully to null.
  if (!isRendererExecutableProtocol(connection.protocol)) return null
  announceBackgroundBilling(connection)

  const client = viaHost
    ? createHostLlmClient(connection, featureId)
    : createLlmClient(llmConfigOf(connection, connection.model))
  // Every feature on this rail goes through one seam, so D27 ("every LLM
  // generation is reserved and settled") holds for all of them at once. Off —
  // the default — this hands `client` straight back.
  return ledgerUtilityCalls(client, {
    binding: {
      surface: ledgerSurface,
      origin: ledgerOrigin ?? (ledgerSurface === "agentsWorkflows" ? "workflow" : "utility"),
      featureId,
      // The app's own provider id, not the SDK protocol: pricing, data policy
      // and the circuit breakers are all keyed by it.
      providerId: connection.providerId,
      modelId: connection.model,
      workspaceId: args.workspaceId !== undefined ? args.workspaceId : sessionWorkspaceId(session),
    },
    settings: appSettings,
  })
}

/**
 * The `createLlmClient` config one resolved provider becomes. It carries the
 * same identity the main chat client receives — the provider id (so per-provider
 * decisions such as CommandCode's model-family protocol, Responses-vs-Chat and
 * Anthropic relay roots match), the resolved protocol (required for custom ids)
 * and the static headers.
 */
function llmConfigOf(
  resolution: {
    providerId: string
    protocol: string
    apiKey?: string
    baseURL?: string
    apiFlavor?: unknown
    headers?: Record<string, string>
  },
  model: string
): Parameters<typeof createLlmClient>[0] {
  return {
    provider: resolution.providerId as Parameters<typeof createLlmClient>[0]["provider"],
    protocol: resolution.protocol,
    model,
    ...(resolution.apiKey ? { apiKey: resolution.apiKey } : {}),
    baseURL: resolution.baseURL,
    apiFlavor: resolution.apiFlavor as Parameters<typeof createLlmClient>[0]["apiFlavor"],
    ...(resolution.headers ? { headers: { ...resolution.headers } } : {}),
  }
}

/**
 * Credentials for one concrete `providerId::modelId`, with no session or
 * default chain in the way — the deployment is already decided.
 *
 * Router + Fusion's role-call executor (ADR-0188 B2) resolves a deployment this
 * way: a run pinned its role to a deployment when it was routed, and a run must
 * call exactly that one or refuse. Returns null on the same terms as
 * `buildRendererLlmClient`: no renderer key, or a protocol only the sidecar can
 * execute.
 */
export function resolveDeploymentLlmConfig(
  appSettings: AppSettings,
  providerId: string,
  modelId: string,
  featureId: string
): Parameters<typeof createLlmClient>[0] | null {
  const snapshot = createProviderSettingsSnapshot({
    defaultProvider: undefined,
    providerSettings: appSettings.providerSettings as
      Record<string, ProviderSettingsEntry> | undefined,
    customProviders: appSettings.customProviders as RichCustomProviderEntry[] | undefined,
  })
  const resolution = resolveFeatureProvider(
    {
      featureId,
      routeProfile: "general-text",
      selectionMode: "explicit-provider",
      providerId,
      fallbackMode: "none",
    },
    snapshot
  )
  if (resolution.kind !== "resolved" || !canSignIn(resolution)) return null
  if (!isRendererExecutableProtocol(resolution.protocol)) return null
  return llmConfigOf(resolution, modelId)
}

const RENDERER_EXECUTABLE_PROTOCOLS = new Set([
  "anthropic",
  "openai",
  "azure",
  "google",
  "mistral",
  "cohere",
] as const)

function isRendererExecutableProtocol(
  protocol: string
): protocol is "anthropic" | "openai" | "azure" | "google" | "mistral" | "cohere" {
  return RENDERER_EXECUTABLE_PROTOCOLS.has(
    protocol as "anthropic" | "openai" | "azure" | "google" | "mistral" | "cohere"
  )
}
