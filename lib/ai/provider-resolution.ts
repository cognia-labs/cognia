/**
 * Synchronous provider selection for settings, onboarding and credential
 * checks. Keep SDK constructors in provider-consumption so these checks can
 * run without initializing the network clients.
 */

import { overlayHostProviderKeys } from "@/lib/host-secrets/provider-key-store"
import {
  LOCAL_PROVIDER_URLS,
  getOpenAICompatibleURL,
  type LocalProviderName,
} from "@cognia/provider-types/local-provider"
import {
  SDK_DEFAULT_BASE_URLS,
  getBuiltInProviderCatalogEntry,
  getBuiltInProviderDefaultBaseURL,
} from "@cognia/provider-types/built-in-provider-catalog"
import type {
  ResolutionFailureNextAction,
  ApiFlavor,
  BedrockConnectionSettings,
  ResolverProtocol,
  ProviderModelDiscoveryEntry,
  CustomModelMetadata,
  CustomProviderSettings,
  UserProviderSettings,
} from "@cognia/provider-types"
import { validateBedrockConnectionSettings } from "@cognia/provider-types"
import { openRouterHeaders } from "@cognia/provider-types/openrouter-request"
import { pooledCredential } from "@cognia/provider-types/provider-secrets"
import { getProviderDefinition } from "@cognia/provider-core/providers/provider-loader"
import { decodeSiwcReference, SIWC_PROTOCOL } from "../../sidecar/src/providers/siwc-fetch"
// Single source of truth for provider→protocol (shared with the sidecar; the
// sidecar can't import `lib/`, so the file lives under `sidecar/` and TS imports
// it — see @cognia/provider-types/provider-protocol).
import {
  isBuiltInProtocol,
  resolveProviderProtocol,
  normalizeProtocol,
} from "@cognia/provider-types/provider-protocol"
import type {
  CustomProviderDefinition,
  FeatureRouteProfile,
  ProviderSettingsEntry,
  ProviderSettingsSnapshot,
  ResolvedProvider,
} from "@cognia/plugin-contract/lib/ai/provider-consumption"
export type {
  CustomProviderDefinition,
  FeatureRouteProfile,
  ProviderSettingsEntry,
  ProviderSettingsSnapshot,
  ResolvedProvider,
} from "@cognia/plugin-contract/lib/ai/provider-consumption"

// =============================================================================
// Types
// =============================================================================

/**
 * Custom (user-defined) provider, e.g., a self-hosted OpenAI-compatible
 * server. Stored in `AppSettings.customProviders`.
 */
/**
 * Wire protocol the resolver hands downstream. One of the five AI SDK
 * families, or a plugin-contributed protocol-adapter id
 * (`${pluginId}:${id}`) — the sidecar resolves those against the
 * declarative adapter spec; renderer-side feature clients fall back to the
 * openai-compatible client for unknown ids. `(string & {})` keeps literal
 * autocompletion.
 */
// Single definition lives in `@cognia/provider-types` (imported at the top);
// re-exported here so existing importers of this module keep working.
export type { ResolverProtocol }

/** Convert a rich custom-provider row to the resolver-facing shape. */
function richToDefinition(rich: RichCustomProviderEntry): CustomProviderDefinition {
  // `apiProtocol` uses the renderer name 'gemini'; the resolver wants 'google'.
  // normalizeProtocol is the single gemini→google bridge (provider-protocol.ts).
  let protocol: CustomProviderDefinition["protocol"] | undefined = rich.protocol
  if (!protocol && rich.apiProtocol) {
    protocol = normalizeProtocol(rich.apiProtocol) as CustomProviderDefinition["protocol"]
  }
  return {
    id: rich.id,
    name: (rich as { name?: string }).name ?? rich.id,
    enabled: rich.enabled,
    protocol,
    apiFlavor: rich.apiFlavor,
    baseURL: rich.baseURL,
    apiKey: pickNonEmpty(rich.apiKey) ?? pooledCredential(rich),
    defaultModel: rich.defaultModel,
    customHeaders: rich.customHeaders,
    ...(rich.subscription ? { subscription: rich.subscription } : {}),
    ...((rich.customModels ?? rich.models)
      ? {
          models: (rich.customModels ?? rich.models ?? []).map((entry) => {
            const id = typeof entry === "string" ? entry : entry.id
            const { capabilities, ...metadata } = rich.customModelMetadata?.[id] ?? { id }
            const model = { ...(typeof entry === "string" ? { id } : entry), ...metadata }
            return {
              ...model,
              supportsTools: model.supportsTools ?? capabilities?.functionCalling,
              supportsVision: model.supportsVision ?? capabilities?.vision,
              supportsStreaming: model.supportsStreaming ?? capabilities?.streaming,
            }
          }),
        }
      : {}),
  }
}

/**
 * Looser shape for `customProviders` — accepts either the lean
 * `CustomProviderDefinition` or the rich `CustomProviderSettings` shape
 * stored in `AppSettings`. The resolver only reads `id`, `apiKey`,
 * `baseURL`, `defaultModel`, and `protocol`/`apiProtocol`, all of which
 * exist on both shapes.
 */
export interface RichCustomProviderEntry {
  id: string
  models?: Array<string | ProviderModelDiscoveryEntry>
  customModels?: string[]
  customModelMetadata?: Record<string, CustomModelMetadata>
  subscription?: CustomProviderSettings["subscription"]
  /** `false` = disabled in Settings; undefined counts as enabled. */
  enabled?: boolean
  /** Either form of the protocol field — converted in `resolveOne`. */
  protocol?: ResolverProtocol
  apiProtocol?: "openai" | "anthropic" | "gemini" | (string & {})
  /** OpenAI endpoint family override (responses/chat/auto). */
  apiFlavor?: ApiFlavor
  baseURL?: string
  apiKey?: string
  defaultModel?: string
  /** Static transport headers (`CustomProviderSettings.customHeaders`). */
  customHeaders?: Record<string, string>
}

export interface ProviderSettingsSnapshotInput {
  defaultProvider: string | undefined
  providerSettings: Record<string, ProviderSettingsEntry> | undefined
  customProviders: RichCustomProviderEntry[] | undefined
}

export type FeatureSelectionMode = "explicit-provider" | "supported-providers" | "any"

export type FeatureFallbackMode = "none" | "ordered" | "first-eligible"

export interface ResolveFeatureProviderArgs {
  featureId: string
  routeProfile: FeatureRouteProfile
  selectionMode: FeatureSelectionMode
  /** When `selectionMode === 'explicit-provider'`. */
  providerId?: string
  /** A paired Host executes this request and can supply its own built-in provider key. */
  viaPairedHost?: boolean
  /** When `selectionMode === 'supported-providers'`. */
  supportedProviders?: string[]
  /** Deployment eligibility checked after resolving local configuration, before dispatch. */
  acceptsProvider?: (provider: ResolvedProvider) => boolean
  fallbackMode: FeatureFallbackMode
  fallbackProviderOrder?: string[]
  executionMode?: "direct-model" | "client"
  proxyMode?: "preferred" | "always" | "never"
}

// Moved to `@cognia/provider-types` (next to `ResolverProtocol`) so the
// operation contract can name it. Re-exported so importers are untouched.
export type { ResolutionFailureNextAction } from "@cognia/provider-types"

export interface UnresolvedProvider {
  kind: "unresolved" | "blocked"
  reason: string
  nextAction?: ResolutionFailureNextAction
  attemptedProviderIds: string[]
  /** Feature id mirroring the resolution arguments — useful for telemetry. */
  featureId?: string
  /** Route profile mirroring the resolution arguments. */
  routeProfile?: FeatureRouteProfile
  /** Provider id that the resolver tried last (when applicable). */
  providerId?: string
  /** Provider ids that would have been used as fallbacks. */
  fallbackProviderIds?: string[]
  /** Provider ids the request supports (helps the picker explain why). */
  supportedProviderIds?: string[]
  /** Machine-readable failure code, e.g., `"missing_credential"`. */
  code?:
    | "missing_credential"
    | "missing_base_url"
    | "provider_disabled"
    | "no_candidates"
    | "policy_blocked"
    | (string & {})
}

export type ProviderResolution = ResolvedProvider | UnresolvedProvider

export interface FeatureClientConfig {
  providerId: string
  apiKey: string | undefined
  baseURL: string | undefined
  bedrock?: BedrockConnectionSettings
  protocol: ResolvedProvider["protocol"]
  apiFlavor?: ApiFlavor
  isCustomProvider: boolean
  useProxy: boolean
  /**
   * Optional custom `fetch` threaded into the AI SDK provider client. The
   * standalone (BYOK) mobile chat path injects a streaming-capable native
   * WebView fetch here so token streaming survives Capacitor (whose patched
   * global `fetch` buffers the whole response — see lib/runtime/streaming-fetch).
   */
  fetch?: typeof globalThis.fetch
  /**
   * Optional extra request headers (e.g. the Anthropic browser-direct opt-in
   * `anthropic-dangerous-direct-browser-access`) merged by the provider client.
   */
  headers?: Record<string, string>
  /** Extra request fields for OpenRouter (`providerOptions.openrouter`). */
  openRouterBody?: Record<string, unknown>
}

// =============================================================================
// Snapshot construction
// =============================================================================

export function createProviderSettingsSnapshot(
  input: ProviderSettingsSnapshotInput
): ProviderSettingsSnapshot {
  return {
    defaultProvider: input.defaultProvider,
    // Keys a paired device sealed on this host fill providers that have none
    // of their own (ADR-0224 A6): an always-on host's unattended runs.
    providers: overlayHostProviderKeys({ ...(input.providerSettings ?? {}) }),
    customProviders: (input.customProviders ?? []).map(richToDefinition),
  }
}

// =============================================================================
// Resolution
// =============================================================================

/**
 * First non-empty string among `vals`. The settings UI persists cleared
 * fields as `""` (controlled inputs), and a stale `providerSettings` entry
 * can shadow a custom provider's real values through plain `??` — an empty
 * base URL that shadows the configured one silently re-routes an
 * openai-protocol turn to api.openai.com. Treat blank as unset everywhere.
 */
function pickNonEmpty(...vals: Array<string | undefined>): string | undefined {
  for (const v of vals) {
    if (typeof v === "string" && v.trim().length > 0) return v
  }
  return undefined
}

function resolveOne(
  providerId: string,
  snapshot: ProviderSettingsSnapshot,
  viaPairedHost: boolean,
  featureId: string
): ResolvedProvider | UnresolvedProvider {
  const custom = snapshot.customProviders.find((p) => p.id === providerId)
  const builtin = snapshot.providers[providerId]

  if (!custom && !builtin) {
    return {
      kind: "unresolved",
      reason: `Provider "${providerId}" is not configured. Set it up in Settings → Providers.`,
      nextAction: "open_provider_settings",
      attemptedProviderIds: [providerId],
      code: "no_candidates",
    }
  }

  // The enabled toggle for a custom provider lives on the custom row itself;
  // a same-id `providerSettings` shadow entry (parameter edits, legacy data)
  // must not override it — and vice versa a disabled custom provider must
  // actually be skipped (the Settings toggle was previously ignored here).
  if (custom ? custom.enabled === false : builtin && builtin.enabled === false) {
    return {
      kind: "unresolved",
      reason: `Provider "${providerId}" is disabled.`,
      nextAction: "enable_provider",
      attemptedProviderIds: [providerId],
      code: "provider_disabled",
    }
  }

  // Azure's OpenAI wire compatibility still requires its SDK's auth and URL
  // handling. Other catalog entries keep their configured wire adapter (e.g.
  // Cohere's default URL is its OpenAI compatibility endpoint, not native v2).
  const catalogEntry = getBuiltInProviderCatalogEntry(providerId)
  const catalogProtocol = catalogEntry?.protocol
  const sdkProtocol = resolveProviderProtocol(providerId)
  const defaultProtocol =
    catalogProtocol === "openai" && sdkProtocol === "azure"
      ? sdkProtocol
      : (catalogProtocol ?? sdkProtocol ?? "openai")
  // A plugin says how its provider is called; the row only switches it on.
  const plugin = custom || catalogEntry ? undefined : getProviderDefinition(providerId)
  let protocol: ResolvedProvider["protocol"] = normalizeProtocol(
    plugin?.protocol ??
      (custom ? (custom.protocol ?? builtin?.apiProtocol) : builtin?.apiProtocol) ??
      defaultProtocol
  ) as ResolvedProvider["protocol"]
  const runsInPlugin = plugin !== undefined && !isBuiltInProtocol(protocol)

  // A custom provider's key, address and headers come from its own row. A
  // same-id `providerSettings` entry can hold the key when it names no other
  // address (the CLI's token, a key sealed on this Host) but never an address:
  // a stale one there would receive the custom row's key. Blank strings count
  // as unset (see pickNonEmpty), and a provider configured only with a key pool
  // (`apiKeys`) is served by the pool's active key.
  const shadowUrl = pickNonEmpty(builtin?.baseURL)
  const keyRow =
    !custom || !shadowUrl || shadowUrl === pickNonEmpty(custom.baseURL) ? builtin : undefined
  const apiKey = pickNonEmpty(custom?.apiKey, keyRow?.apiKey, pooledCredential(keyRow))
  let baseURL = custom
    ? pickNonEmpty(custom.baseURL)
    : pickNonEmpty(builtin?.baseURL, plugin?.defaultBaseURL)
  const model = custom
    ? pickNonEmpty(custom.defaultModel, builtin?.defaultModel)
    : pickNonEmpty(builtin?.defaultModel)
  // Explicit Responses/Chat override (built-in or custom), forwarded to the
  // sidecar so the user can opt a gateway / Azure / custom URL into /responses.
  const apiFlavor = custom
    ? (custom.apiFlavor ?? builtin?.apiFlavor)
    : (builtin?.apiFlavor ?? plugin?.apiFlavor)
  const bedrock = !custom ? builtin?.bedrock : undefined
  // The policy-validated static headers the settings UI persists
  // (`customHeaders`). Editable for built-in, custom and local providers, read
  // by the connection test and by the chat path.
  const headersSource = custom ? custom.customHeaders : builtin?.customHeaders
  const headers =
    headersSource && Object.keys(headersSource).length > 0 ? { ...headersSource } : undefined

  if (protocol === SIWC_PROTOCOL) {
    try {
      decodeSiwcReference(baseURL)
      if (apiKey || headers || apiFlavor === "chat" || !model) throw new Error()
    } catch {
      return {
        kind: "blocked",
        reason:
          "SIWC requires an explicit native connection and model without API keys or relay headers.",
        nextAction: "open_provider_settings",
        attemptedProviderIds: [providerId],
        code: "policy_blocked",
      }
    }
  }

  // Local inference engines (Ollama, LM Studio, llama.cpp, vLLM, …) listen on
  // a well-known localhost port and need no API key. When the user enabled a
  // built-in local provider without typing a base URL, fall back to the
  // catalog default — normalised to the OpenAI-compatible `/v1` surface the
  // AI SDK's openai client expects — so the turn can actually dispatch.
  if (!baseURL && !custom && providerId in LOCAL_PROVIDER_URLS) {
    baseURL = getOpenAICompatibleURL(LOCAL_PROVIDER_URLS[providerId as LocalProviderName])
  } else if (baseURL && !custom && providerId in LOCAL_PROVIDER_URLS) {
    // The local engine panel probes and lists models from the engine ROOT
    // (it strips `/v1` itself), so the root is what users paste. Give an
    // explicit root the same OpenAI-compatible `/v1` surface the default
    // gets; a URL that already names a path (a reverse proxy, `/v1`) is the
    // user's choice and stays as typed.
    baseURL = localEngineInferenceURL(baseURL)
  }

  const hostCanSupplyKey =
    viaPairedHost &&
    !custom &&
    builtin?.enabled === true &&
    catalogEntry?.type === "cloud" &&
    catalogEntry.apiKeyRequired &&
    !catalogEntry.baseURLRequired

  // Built-in cloud aggregators (OpenRouter, DeepSeek, Groq, xAI, TogetherAI, …)
  // map to the "openai" protocol but live on their OWN host. Their catalog entry
  // has `baseURLRequired: false`, so `buildDefaultBuiltInProviderSettings` never
  // stores a base URL — the user only pastes a key. Without a fallback the
  // openai client silently defaults to api.openai.com, so e.g. an OpenRouter key
  // (sk-or-…) gets sent to OpenAI and rejected. Fall back to the catalog default
  // base URL so the request reaches the provider the user actually selected.
  if (!baseURL && !custom && (apiKey || headers || bedrock || hostCanSupplyKey)) {
    baseURL = getBuiltInProviderDefaultBaseURL(providerId)
  }

  // The Mistral catalog uses OpenAI-compatible chat, but its audio
  // endpoints require the native SDK. Pin the same URL for the consent
  // display and the operation, including when only an API key was saved.
  if (
    featureId === "transcription.create" &&
    !custom &&
    (providerId === "openai" || providerId === "mistral") &&
    (protocol === "openai" || protocol === sdkProtocol)
  ) {
    protocol = providerId
    if (!baseURL && (apiKey || headers || hostCanSupplyKey))
      baseURL = SDK_DEFAULT_BASE_URLS[providerId]
  }

  // Only a provider this app ships has an address of its own. Any other one on
  // a vendor protocol would let the SDK fall back to that vendor's API and hand
  // it this provider's key.
  if (!baseURL && (custom || (apiKey && !runsInPlugin && !catalogEntry && !sdkProtocol))) {
    return {
      kind: "unresolved",
      reason: `Provider "${providerId}" has no base URL.`,
      nextAction: "configure_base_url",
      attemptedProviderIds: [providerId],
      code: "missing_base_url",
    }
  }

  const validBedrockCredentials =
    protocol === "bedrock" && bedrock ? validateBedrockConnectionSettings(bedrock).valid : false

  // A plugin's own code signs its requests in, so it needs neither.
  if (!apiKey && !baseURL && !validBedrockCredentials && !hostCanSupplyKey && !runsInPlugin) {
    return {
      kind: "unresolved",
      reason: `Provider "${providerId}" is missing both an API key and a base URL.`,
      nextAction: "add_api_key",
      attemptedProviderIds: [providerId],
      code: "missing_credential",
    }
  }

  // Not among `headers` above: a header there can stand in for a missing key.
  const attribution =
    providerId === "openrouter" && !custom
      ? openRouterHeaders((builtin as Partial<UserProviderSettings>)?.openRouterSettings, baseURL)
      : {}

  return {
    kind: "resolved",
    providerId,
    protocol,
    apiFlavor,
    apiKey,
    baseURL,
    bedrock,
    model,
    ...(headers || Object.keys(attribution).length > 0
      ? { headers: { ...attribution, ...headers } }
      : {}),
    isCustomProvider: Boolean(custom),
    useProxy: false,
  }
}

/**
 * An explicit local-engine URL that is only an origin (`http://engine:11434`,
 * optionally with a trailing slash) becomes its `/v1` surface; any other path
 * is kept verbatim.
 */
export function localEngineInferenceURL(baseURL: string): string {
  const trimmed = baseURL.trim()
  try {
    const parsed = new URL(trimmed)
    if (parsed.pathname === "" || parsed.pathname === "/") {
      if (parsed.search || parsed.hash) return trimmed
      return getOpenAICompatibleURL(trimmed)
    }
  } catch {
    // Not a parseable URL: leave it for the request layer to reject.
  }
  return trimmed
}

export function resolveFeatureProvider(
  args: ResolveFeatureProviderArgs,
  snapshot: ProviderSettingsSnapshot
): ProviderResolution {
  const attempted: string[] = []
  const candidates: string[] = []

  switch (args.selectionMode) {
    case "explicit-provider":
      if (args.providerId) candidates.push(args.providerId)
      break
    case "supported-providers":
      candidates.push(...(args.supportedProviders ?? []))
      break
    case "any":
      if (
        snapshot.defaultProvider &&
        (snapshot.customProviders.find((provider) => provider.id === snapshot.defaultProvider)
          ?.protocol ?? snapshot.providers[snapshot.defaultProvider]?.apiProtocol) === SIWC_PROTOCOL
      ) {
        return {
          kind: "blocked",
          code: "policy_blocked",
          reason:
            "SIWC requires explicit provider selection; automatic requests cannot switch to another provider.",
          nextAction: "open_provider_settings",
          attemptedProviderIds: [snapshot.defaultProvider],
          fallbackProviderIds: [],
        }
      }
      if (snapshot.defaultProvider) candidates.push(snapshot.defaultProvider)
      candidates.push(...Object.keys(snapshot.providers))
      // Custom providers are configured exclusively in `customProviders` —
      // without this they could never be picked implicitly, so a user whose
      // ONLY configured provider is a custom gateway resolved to nothing.
      candidates.push(...snapshot.customProviders.map((p) => p.id))
      break
  }

  if (args.fallbackMode === "ordered" && args.fallbackProviderOrder) {
    candidates.push(...args.fallbackProviderOrder)
  } else if (args.fallbackMode === "first-eligible") {
    candidates.push(...Object.keys(snapshot.providers))
    candidates.push(...snapshot.customProviders.map((p) => p.id))
  }

  // De-dupe while preserving order.
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const id of candidates) {
    const protocol =
      snapshot.customProviders.find((provider) => provider.id === id)?.protocol ??
      snapshot.providers[id]?.apiProtocol
    if (
      protocol === SIWC_PROTOCOL &&
      !(args.selectionMode === "explicit-provider" && args.providerId === id)
    )
      continue
    if (seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
  }

  let lastReason = "No candidate providers were available."
  let lastNextAction: ResolutionFailureNextAction | undefined = "open_provider_settings"
  let lastCode: UnresolvedProvider["code"] = "no_candidates"

  for (const providerId of ordered) {
    attempted.push(providerId)
    const catalogEntry = getBuiltInProviderCatalogEntry(providerId)
    if (args.routeProfile === "general-text" && catalogEntry?.supportsChat === false) {
      lastReason = `Provider "${providerId}" does not support chat completions.`
      lastNextAction = "open_provider_settings"
      lastCode = "no_candidates"
      continue
    }
    const resolution = resolveOne(
      providerId,
      snapshot,
      args.viaPairedHost === true &&
        args.selectionMode === "explicit-provider" &&
        args.providerId === providerId,
      args.featureId
    )
    const selectedProtocol =
      snapshot.customProviders.find((provider) => provider.id === providerId)?.protocol ??
      snapshot.providers[providerId]?.apiProtocol
    if (selectedProtocol === SIWC_PROTOCOL && resolution.kind !== "resolved") {
      return {
        ...resolution,
        kind: "blocked",
        attemptedProviderIds: [...attempted],
        fallbackProviderIds: [],
      }
    }
    if (resolution.kind === "blocked")
      return { ...resolution, attemptedProviderIds: [...attempted] }
    if (resolution.kind === "resolved") {
      if (args.acceptsProvider && !args.acceptsProvider(resolution)) {
        lastReason = `Provider "${providerId}" cannot serve ${args.featureId}.`
        lastNextAction = "open_provider_settings"
        lastCode = "no_candidates"
        continue
      }
      // The ledger fields. Declared on the type since the resolver was
      // written and never assigned (a three-axis dormancy: typed, read by
      // nobody, pinned by nothing). The operation executor's audit trail
      // needs them, so they are filled here, once, for every caller.
      return {
        ...resolution,
        featureId: args.featureId,
        routeProfile: args.routeProfile,
        ...(args.executionMode ? { executionMode: args.executionMode } : {}),
        attemptedProviderIds: [...attempted],
        fallbackProviderIds:
          resolution.protocol === SIWC_PROTOCOL ? [] : ordered.filter((id) => id !== providerId),
      }
    }
    lastReason = resolution.reason
    lastNextAction = resolution.nextAction
    lastCode = resolution.code ?? "no_candidates"
  }

  return {
    kind: "unresolved",
    reason: lastReason,
    nextAction: lastNextAction,
    attemptedProviderIds: attempted,
    featureId: args.featureId,
    routeProfile: args.routeProfile,
    code: lastCode,
    ...(attempted.length > 0 ? { providerId: attempted[attempted.length - 1] } : {}),
  }
}

/** Only the native audio clients can authenticate a realtime handshake.
 * A keyless HTTP relay cannot use the SDK's placeholder bearer on a socket. */
export function supportsLiveTranscriptionRoute(provider: ResolvedProvider): boolean {
  if (!provider.apiKey || provider.protocol !== provider.providerId || !provider.baseURL)
    return false
  try {
    const url = new URL(provider.baseURL)
    return url.protocol === "https:" && !url.username && !url.password
  } catch {
    return false
  }
}
