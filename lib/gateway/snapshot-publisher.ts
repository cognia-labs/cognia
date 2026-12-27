/**
 * Build the routing + credential snapshot the Rust gateway executes against.
 *
 * The gateway runs upstream calls in Rust from a renderer-pushed snapshot, so
 * this collects exactly what it needs: every enabled provider's protocol /
 * base URL / API key / model list, plus each enabled alias's pre-ordered
 * deployment chain (the model-mapping order the routing engine would walk).
 *
 * Pure + synchronous: pass the settings slice in, get a snapshot out. The
 * `gateway-provider` component supplies live settings and stamps
 * `generatedAtMs` (this module can't call Date.now under the workflow/test
 * constraints, and keeping it injected keeps the builder deterministic).
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { resolveModelDisplayName, resolveModelMeta } from "@/lib/ai/model-options"
import {
  getAllProviders,
  type CustomProviderSettings,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  type ProviderSettingsSnapshotInput,
} from "@/lib/ai/provider-resolution"
import { llmRequestUrl } from "@/lib/ai/llm-request-url"
import { credentialState, GATEWAY_TURN, isPlanPaid } from "@/lib/ai/routing/provider-credential"
import { routingPolicy } from "@/lib/ai/routing/routing-policy"
import type {
  GatewayAliasSnapshot,
  GatewayProviderSnapshot,
  GatewayModelMetadata,
  GatewaySnapshotModelMetadata,
  GatewayRotationStrategy,
  GatewayRouterFusionSwitches,
  GatewayRoutingPolicySnapshotV2,
  GatewayRoutingSnapshot,
  GatewaySnapshotEntry,
  GatewaySubscriptionAccountSnapshot,
  GatewaySubscriptionWindow,
  GatewayTransportSnapshot,
} from "@/types/gateway"
import type {
  AccountSummary,
  ProviderLimits,
} from "@cognia/plugin-contract/types/subscription/index"
import { DEFAULT_CIRCUIT_BREAKER_CONFIG } from "@cognia/provider-types/circuit-breaker"
import { deploymentKeyOfEntry } from "@cognia/provider-types/deployment"
import {
  DEFAULT_ROUTING_CONFIG,
  type ModelMappingEntry,
} from "@cognia/provider-types/model-mapping"
import { sameEndpointOrigin } from "@cognia/provider-core/providers/endpoint-origin"
import {
  buildRoutingEngineDeps,
  isSiwcRoutingProvider,
} from "@cognia/provider-routing/build-preview-engine"
import {
  isModelSetRestricted,
  listEnabledProviderIds,
  offeredModelIds,
  resolveModelMetadata,
} from "@cognia/provider-routing/provider-model-catalog"
import {
  isLocalProvider,
  isProviderUsable,
  resolveProviderState,
} from "@cognia/provider-routing/provider-state"
import { mergePricingLayers } from "@/lib/usage/pricing"
import {
  deploymentModelPricingSchema,
  type DeploymentModelPricing,
} from "@cognia/provider-types/provider-profile"
import { getProviderRoutingRuntimeAdapters } from "@cognia/provider-routing/runtime-adapters"
import { effectiveSurface } from "@cognia/router-fusion/settings/switches"

/**
 * The settings a snapshot is built from. `gateway-provider` publishes again when
 * one of them changes, so a field read here has to be named here.
 */
export const SNAPSHOT_SETTINGS = [
  "defaultProvider",
  "defaultModel",
  "defaultAccountIds",
  "providerSettings",
  "customProviders",
  "modelMappings",
  "routingConfig",
  "routingFallbackEnabled",
  "autoRouting",
  "difficultyRouting",
  // The Router + Fusion surface switches the gateway serves (ADR-0188 D36).
  "routerFusion",
] as const satisfies readonly (keyof AppSettings)[]

export type SnapshotSettingsSlice = Partial<Pick<AppSettings, (typeof SNAPSHOT_SETTINGS)[number]>>

function protocolAuth(
  protocol: string
): Pick<GatewayTransportSnapshot, "authScheme" | "authHeaderName"> {
  if (protocol === "google" || protocol === "gemini")
    return { authScheme: "custom-header", authHeaderName: "x-goog-api-key" }
  return { authScheme: protocol === "anthropic" ? "x-api-key" : "bearer" }
}

/** Replace a transport's credential header with the protocol's own. */
function withProtocolAuth(
  transport: GatewayTransportSnapshot,
  protocol: string
): GatewayTransportSnapshot {
  const { authScheme: _scheme, authHeaderName: _name, ...rest } = transport
  return { ...rest, ...protocolAuth(protocol) }
}

function settingsRow(
  slice: SnapshotSettingsSlice,
  providerId: string
): (Partial<UserProviderSettings> & Partial<CustomProviderSettings>) | undefined {
  return (
    slice.customProviders?.find((provider) => provider.id === providerId) ??
    slice.providerSettings?.[providerId]
  )
}

/** Project the shared metadata resolver without compatibility defaults. */
export function gatewayModelMetadata(
  slice: SnapshotSettingsSlice,
  providerId: string,
  modelId: string
): GatewayModelMetadata {
  const meta = resolveModelMeta(providerId, modelId, slice.providerSettings, slice.customProviders)
  const fields = [
    "contextLength",
    "maxInputTokens",
    "maxOutputTokens",
    "supportsTools",
    "supportsReasoning",
    "supportsVision",
    "supportsAudio",
    "supportsVideo",
    "supportsStreaming",
    "supportsStructuredOutput",
    "supportsDecisions",
    "supportedEndpoints",
  ] as const
  return {
    id: modelId,
    name: resolveModelDisplayName(
      providerId,
      modelId,
      slice.providerSettings,
      slice.customProviders
    ),
    ...Object.fromEntries(
      fields.flatMap((field) => (meta[field] === undefined ? [] : [[field, meta[field]]]))
    ),
  }
}

/**
 * The operator's own price for a model (ADR-0253 §10): the rate they set on a
 * custom provider's model, else the one the deployment's model listing gave.
 * Never the built-in catalog: a member's brain falls back to that itself, so
 * the snapshot carries only what this deployment charges. USD per 1M tokens.
 */
export function gatewayModelPricing(
  slice: SnapshotSettingsSlice,
  providerId: string,
  modelId: string
): DeploymentModelPricing | undefined {
  const custom = slice.customProviders?.find((entry) => entry.id === providerId)
  const discovered = settingsRow(slice, providerId)?.discoveredModels
  const merged = mergePricingLayers([
    custom?.customModelMetadata?.[modelId]?.pricing,
    discovered?.find((model) => model.id === modelId)?.pricing,
  ])
  const parsed = deploymentModelPricingSchema.safeParse({
    promptPer1M: merged?.promptPer1M,
    completionPer1M: merged?.completionPer1M,
    ...(merged?.cachedInputPer1M !== undefined
      ? { cachedInputPer1M: merged.cachedInputPer1M }
      : {}),
    ...(merged?.cacheCreationPer1M !== undefined
      ? { cacheCreationPer1M: merged.cacheCreationPer1M }
      : {}),
  })
  return parsed.success ? parsed.data : undefined
}

/** {@link gatewayModelMetadata} plus the operator's price, as the snapshot carries a model. */
function snapshotModelMetadata(
  slice: SnapshotSettingsSlice,
  providerId: string,
  modelId: string
): GatewaySnapshotModelMetadata {
  const pricing = gatewayModelPricing(slice, providerId, modelId)
  return { ...gatewayModelMetadata(slice, providerId, modelId), ...(pricing ? { pricing } : {}) }
}

/**
 * Clean a provider's multi-key pool (`UserProviderSettings.apiKeys[]`): trim,
 * drop blanks, dedupe — matching the app-side rotation resolver's `cleanPool`
 * so the gateway rotates over exactly the same accounts.
 */
function cleanKeyPool(keys: unknown): string[] {
  if (!Array.isArray(keys)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const k of keys) {
    const trimmed = typeof k === "string" ? k.trim() : ""
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

/**
 * The upstream multi-account rotation config for a provider id, read from the
 * raw settings row (built-in or custom). Returns `null` when no usable pool /
 * rotation is configured so the single-key path is used.
 */
function extractRotationPool(
  slice: SnapshotSettingsSlice,
  id: string
): {
  apiKeys: string[]
  rotationEnabled: boolean
  rotationStrategy?: GatewayRotationStrategy
} | null {
  const raw = settingsRow(slice, id) as
    | { apiKeys?: unknown; apiKeyRotationEnabled?: unknown; apiKeyRotationStrategy?: unknown }
    | undefined
  if (!raw?.apiKeyRotationEnabled) return null
  const pool = cleanKeyPool(raw.apiKeys)
  if (pool.length === 0) return null
  const strategy =
    typeof raw.apiKeyRotationStrategy === "string"
      ? (raw.apiKeyRotationStrategy as GatewayRotationStrategy)
      : undefined
  return { apiKeys: pool, rotationEnabled: true, rotationStrategy: strategy }
}

/**
 * Default a provider row's single `apiKey` to the first pooled key when the
 * primary is blank — mirrors the app resolver's `single ?? pool[0]` so a
 * provider configured with only a rotation pool still resolves protocol / base
 * URL (and thus becomes executable through the gateway).
 */
function withPoolFallbackKey<T extends { apiKey?: string; apiKeys?: unknown }>(row: T): T {
  if (row.apiKey && row.apiKey.trim()) return row
  const pool = cleanKeyPool(row.apiKeys)
  return pool.length > 0 ? { ...row, apiKey: pool[0] } : row
}

/**
 * Every configured provider and every one an enabled alias names, then the ones
 * that are on without a settings row, as Anthropic is.
 */
function providerIdsToPublish(slice: SnapshotSettingsSlice): string[] {
  const ids = new Set<string>()
  for (const id of Object.keys(slice.providerSettings ?? {})) ids.add(id)
  for (const custom of slice.customProviders ?? []) ids.add(custom.id)
  for (const mapping of slice.modelMappings ?? []) {
    if (mapping.enabled === false) continue
    for (const entry of mapping.providers) ids.add(entry.providerId)
  }
  for (const id of listEnabledProviderIds(slice)) ids.add(id)
  return [...ids]
}

/** Vendors whose own SDK knows their address, so the settings ask for none. */
const VENDORS_WITH_AN_ADDRESS: ReadonlySet<string> = new Set([
  "anthropic",
  "cohere",
  "google",
  "mistral",
  "openai",
])

/**
 * The address to send a provider's key to. Only a vendor gets its official one:
 * a custom provider, a relay or an imitation of a vendor's protocol without an
 * address must not have its key sent to that vendor.
 */
function publishedBaseUrl(id: string, configured: string | undefined, isCustom: boolean): string {
  if (configured || isCustom || !VENDORS_WITH_AN_ADDRESS.has(id)) return configured ?? ""
  return llmRequestUrl({ provider: id, model: "" }) ?? ""
}

/**
 * Resolve each provider to its executable shape. Providers that don't resolve
 * (missing key AND base URL) are emitted with `enabled: false` so the gateway
 * skips them but the settings UI can still show they exist.
 */
function buildProviders(slice: SnapshotSettingsSlice): GatewayProviderSnapshot[] {
  // Normalize so a provider configured with only a rotation pool (blank primary
  // key) still resolves protocol / base URL — its pool[0] stands in as the
  // single key the resolver reads.
  const normalizedProviderSettings = slice.providerSettings
    ? (Object.fromEntries(
        Object.entries(slice.providerSettings).map(([id, row]) => [
          id,
          withPoolFallbackKey(row as { apiKey?: string; apiKeys?: unknown }),
        ])
      ) as ProviderSettingsSnapshotInput["providerSettings"])
    : slice.providerSettings
  const normalizedCustomProviders = slice.customProviders?.map((p) =>
    withPoolFallbackKey(p as { apiKey?: string; apiKeys?: unknown } & typeof p)
  ) as ProviderSettingsSnapshotInput["customProviders"]

  const snapshot = createProviderSettingsSnapshot({
    defaultProvider: slice.defaultProvider,
    providerSettings: normalizedProviderSettings,
    customProviders: normalizedCustomProviders,
  })
  const out: GatewayProviderSnapshot[] = []
  for (const id of providerIdsToPublish(slice)) {
    if (
      id.includes(":") &&
      !getAllProviders()[id] &&
      !slice.customProviders?.some((provider) => provider.id === id)
    )
      continue
    const resolution = resolveFeatureProvider(
      {
        featureId: "gateway",
        routeProfile: "general-text",
        selectionMode: "explicit-provider",
        providerId: id,
        fallbackMode: "none",
      },
      snapshot
    )
    if (resolution.kind !== "resolved") {
      out.push({
        id,
        protocol: "openai",
        baseUrl: "",
        enabled: false,
        locality: localityOf(slice, id),
        billing: billingOf(slice, id),
        models: [],
        ...(settingsRow(slice, id)?.enabled === false ? { credentialFallbackAllowed: false } : {}),
      })
      continue
    }
    const isCustom = slice.customProviders?.some((provider) => provider.id === id) ?? false
    const models = offeredModelIds(id, settingsRow(slice, id))
    // Attach the upstream multi-account pool so the gateway rotates / fails over
    // across the same accounts the chat pipeline does.
    const pool = extractRotationPool(slice, id)
    out.push({
      id,
      // The gateway speaks "openai"/"anthropic"; "google"/"mistral"/"cohere"
      // are listed but not yet executable (skipped by the fallback walk).
      protocol: resolution.protocol,
      ...(resolution.apiFlavor === "chat" || resolution.apiFlavor === "responses"
        ? { apiFlavor: resolution.apiFlavor }
        : {}),
      modelMetadata: models.map((modelId) => snapshotModelMetadata(slice, id, modelId)),
      ...(resolution.headers
        ? {
            transport: {
              ...protocolAuth(resolution.protocol),
              staticHeaders: Object.entries(resolution.headers),
            },
          }
        : {}),
      baseUrl: publishedBaseUrl(id, resolution.baseURL, isCustom),
      ...(resolution.apiKey ? { apiKey: resolution.apiKey } : {}),
      ...(pool
        ? {
            apiKeys: pool.apiKeys,
            rotationEnabled: true,
            ...(pool.rotationStrategy ? { rotationStrategy: pool.rotationStrategy } : {}),
          }
        : {}),
      enabled: true,
      locality: localityOf(slice, id),
      billing: billingOf(slice, id),
      models,
    })
  }
  return out
}

function billingOf(slice: SnapshotSettingsSlice, providerId: string): "subscription" | "metered" {
  return isPlanPaid(slice, providerId, GATEWAY_TURN) ? "subscription" : "metered"
}

function localityOf(slice: SnapshotSettingsSlice, providerId: string): "local" | "remote" {
  return isLocalProvider(providerId, slice) ? "local" : "remote"
}

/** `undefined` for a number that says nothing, which JSON would turn into null. */
function known(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** The gateway reads whole milliseconds, and refuses a snapshot with anything else. */
function milliseconds(value: number | null | undefined): number | undefined {
  const rounded = Math.round(value ?? NaN)
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : undefined
}

type EntryPublisher = (
  entry: ModelMappingEntry,
  window?: { guess?: boolean }
) => GatewaySnapshotEntry

/**
 * What the routing engine would read about an entry while it plans a request,
 * from the same sources. A fact nobody knows stays absent. Only the catalog,
 * whose models nobody chose, publishes a window guessed from the id, as the
 * engine reads it.
 */
function entryPublisher(
  slice: SnapshotSettingsSlice,
  generatedAtMs: number,
  profileMeta?: SnapshotProfileMeta
): EntryPublisher {
  const deps = buildRoutingEngineDeps(slice)
  const runtime = getProviderRoutingRuntimeAdapters()
  const cooldownMs =
    slice.routingConfig?.circuitBreaker?.cooldownMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.cooldownMs
  // Without the breaker, which closes by itself and is published with an end.
  const isAvailable = (providerId: string) =>
    profileMeta?.byLegacyId[providerId]?.enabled !== false &&
    !isSiwcRoutingProvider(slice, providerId) &&
    isProviderUsable(
      resolveProviderState(providerId, slice, (id) => runtime.getProviderReadiness(id, slice))
    )

  return ({ providerId, modelId, weight, conditions }, window) => {
    const key = deploymentKeyOfEntry({ providerId, modelId })
    const provider = runtime.getHealthMetrics(providerId)
    const health = (key ? runtime.getDeploymentHealth(key) : undefined) ?? provider
    const price = resolveModelMetadata(providerId, modelId, slice).pricing
    const { reasoning: _reasoning, ...capabilities } =
      deps.getCapabilities?.(providerId, modelId) ?? {}
    // A refused key holds its models up as an open breaker does, until it is replaced.
    // A refused credential waits for the user, not for the clock. Its replacement
    // publishes a new snapshot.
    const circuitOpenUntilMs = credentialState(slice, providerId, GATEWAY_TURN).refused
      ? Number.MAX_SAFE_INTEGER
      : key !== null && runtime.getDeploymentCircuitBreakerState(key) === "open"
        ? milliseconds(generatedAtMs + cooldownMs)
        : undefined
    const deploymentId = profileMeta?.byLegacyId[providerId]?.deploymentId
    return {
      providerId,
      modelId,
      ...(deploymentId ? { deploymentId } : {}),
      available: isAvailable(providerId) && !deps.isModelTurnedOff?.(providerId, modelId),
      ...(deps.isAutoCandidate?.(providerId, modelId) === false ? { autoExcluded: true } : {}),
      capabilities: {
        ...capabilities,
        contextTokens: known(deps.getContextWindow?.(providerId, modelId, window)),
      },
      pricingPer1M: known(deps.getPricing(providerId, modelId)),
      inputPer1M: known(price?.promptPer1M),
      outputPer1M: known(price?.completionPer1M),
      latencyMs: known(provider?.latencyP50 || undefined),
      ...(health
        ? {
            health: {
              requests: health.totalRequests,
              successRate: known(health.successRate) ?? 0,
              latencyMs: known(health.latencyP95 || health.latencyP50 || undefined),
              lastErrorAtMs: milliseconds(health.lastErrorAt),
            },
          }
        : {}),
      ...(circuitOpenUntilMs !== undefined ? { circuitOpenUntilMs } : {}),
      ...(weight !== undefined ? { weight } : {}),
      ...(conditions ? { conditions } : {}),
    }
  }
}

function buildAliases(
  slice: SnapshotSettingsSlice,
  publish: EntryPublisher
): GatewayAliasSnapshot[] {
  return (slice.modelMappings ?? [])
    .filter((mapping) => mapping.enabled !== false && mapping.providers.length > 0)
    .map((mapping) => ({
      alias: mapping.alias,
      distribution: mapping.distribution,
      // Mapping entries are already in priority order; weighted mappings still
      // expose the same set.
      entries: mapping.providers.map((entry) => publish(entry)),
      ...(mapping.isDefault ? { isDefault: true } : {}),
      ...(mapping.parameterDefaults ? { parameterDefaults: mapping.parameterDefaults } : {}),
    }))
}

/** Every model Auto may use, with the order each tier tries them in. */
function buildCatalog(
  slice: SnapshotSettingsSlice,
  publish: EntryPublisher
): NonNullable<GatewayRoutingPolicySnapshotV2["auto"]["catalog"]> {
  const { listCandidates } = buildRoutingEngineDeps(slice)
  const entries: GatewaySnapshotEntry[] = []
  const positions = new Map<string, number>()
  const rank = (tier: "fast" | "balanced" | "powerful") =>
    (listCandidates?.(tier) ?? []).map((entry) => {
      const id = JSON.stringify([entry.providerId, entry.modelId])
      let position = positions.get(id)
      if (position === undefined) {
        position = entries.push(publish(entry, { guess: true })) - 1
        positions.set(id, position)
      }
      return position
    })
  return { entries, fast: rank("fast"), balanced: rank("balanced"), powerful: rank("powerful") }
}

/** Local midnight after `now`: a daily budget starts over then. */
function nextLocalMidnight(now: number): number {
  const day = new Date(now)
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime()
}

/** More than any alias lists. A larger setting would not fit the field. */
const MAX_FALLBACK_ATTEMPTS = 1_000

/** The routing settings in the form the gateway's planner executes. */
function buildRoutingPolicy(
  slice: SnapshotSettingsSlice,
  generatedAtMs: number,
  policyRevision: string,
  providerIds: ReadonlySet<string>,
  publish: EntryPublisher
): GatewayRoutingPolicySnapshotV2 {
  const { autoRouting, routingConfig } = slice
  const runtime = getProviderRoutingRuntimeAdapters()
  const policy = routingPolicy(slice as AppSettings)
  const { enabled, threshold, strongModel, weakModel } = slice.difficultyRouting ?? {}
  const categoryAliases = Object.fromEntries(
    Object.entries(autoRouting?.categoryAliases ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""
    )
  )
  const maxCostCents = known(autoRouting?.maxCostPerRequest)
  const maxFallbacks = known(routingConfig?.maxFallbackAttempts)
  return {
    schemaVersion: 2,
    policyRevision,
    auto: {
      modelId: "auto",
      strategy: policy.strategy ?? DEFAULT_ROUTING_CONFIG.strategy,
      candidateAliases: policy.candidateAliases?.filter(Boolean) ?? [],
      ...(policy.thresholds ? { thresholds: policy.thresholds } : {}),
      ...(Object.keys(categoryAliases).length > 0 ? { categoryAliases } : {}),
      catalog: buildCatalog(slice, publish),
      fallback: {
        ...(policy.autoFallback?.alias ? { alias: policy.autoFallback.alias } : {}),
        entries: (policy.autoFallback?.entries ?? []).map((entry) => publish(entry)),
      },
      ...(enabled && known(threshold) !== undefined && strongModel && weakModel
        ? { difficulty: { threshold: threshold!, strong: strongModel, weak: weakModel } }
        : {}),
    },
    maxFallbackAttempts:
      slice.routingFallbackEnabled === false
        ? 0
        : Math.min(
            Math.floor(maxFallbacks ?? DEFAULT_ROUTING_CONFIG.maxFallbackAttempts),
            MAX_FALLBACK_ATTEMPTS
          ),
    dataPolicy: {
      locality: policy.dataPolicy?.locality ?? "any",
      ...(policy.dataPolicy?.allowedProviderIds
        ? { allowedProviderIds: policy.dataPolicy.allowedProviderIds }
        : {}),
      excludedProviderIds: [
        ...new Set([
          ...(policy.dataPolicy?.excludedProviderIds ?? []),
          ...(autoRouting?.excludedProviders ?? []),
        ]),
      ],
    },
    ...(autoRouting?.preferredProviders?.length
      ? { preferredProviders: autoRouting.preferredProviders }
      : {}),
    ...(maxCostCents !== undefined ? { maxCostPerRequestUsd: maxCostCents / 100 } : {}),
    ...(routingConfig?.filterChain ? { filterChain: routingConfig.filterChain } : {}),
    // A limit of a provider that is gone limits nothing.
    providerConstraints: (routingConfig?.providerConstraints ?? [])
      .filter(({ providerId }) => providerIds.has(providerId))
      .map((constraint) => {
        const rate = runtime.getRate(constraint.providerId)
        return {
          providerId: constraint.providerId,
          enabled: constraint.enabled,
          maxRequestsPerMinute: constraint.maxRequestsPerMinute,
          maxTokensPerMinute: constraint.maxTokensPerMinute,
          dailyCostBudget: constraint.dailyCostBudget,
          currentRequestsPerMinute: rate.rpm,
          currentTokensPerMinute: rate.tpm,
          currentDailyCost: runtime.getTodaySpend(constraint.providerId),
          dailyCostResetsAtMs: nextLocalMidnight(generatedAtMs),
        }
      }),
  }
}

/**
 * Provider Profile Store projection joined onto the snapshot (ADR-0090
 * Phase 2). Injected (not read from Dexie here) so the builder stays pure
 * and synchronous.
 */
export interface SnapshotProfileMeta {
  profileVersion: number
  /** legacy provider id → derived deployment id + transport. */
  byLegacyId: Record<
    string,
    {
      deploymentId: string
      enabled?: boolean
      transport?: GatewayTransportSnapshot
    }
  >
}

/** Assemble the full snapshot. `generatedAtMs` is injected by the caller. */
export function buildGatewaySnapshot(
  slice: SnapshotSettingsSlice,
  generatedAtMs: number,
  profileMeta?: SnapshotProfileMeta
): GatewayRoutingSnapshot {
  const providers = buildProviders(slice).map((provider) => {
    const derived = profileMeta?.byLegacyId[provider.id]
    if (!derived) return provider
    return {
      ...provider,
      deploymentId: derived.deploymentId,
      ...(derived.enabled === false ? { enabled: false, credentialFallbackAllowed: false } : {}),
      ...(derived.transport
        ? {
            // The profile store contributes sanitized static headers and
            // forwarded semantics, but the credential header is a property of
            // the wire protocol the resolver chose for this provider. Letting
            // the projection's auth win would send a Google key as Bearer, or
            // an Anthropic-wire key as Bearer after a protocol override.
            transport: withProtocolAuth(derived.transport, provider.protocol),
          }
        : {}),
    }
  })
  const publish = entryPublisher(slice, generatedAtMs, profileMeta)

  return {
    providers,
    aliases: buildAliases(slice, publish),
    generatedAtMs,
    routingPolicy: buildRoutingPolicy(
      slice,
      generatedAtMs,
      String(profileMeta?.profileVersion ?? generatedAtMs),
      new Set(providers.map((provider) => provider.id)),
      publish
    ),
    // R3: versioned + authority-stamped so the Rust CAS check can reject
    // stale/conflicting publishers instead of last-writer-wins.
    ...(profileMeta !== undefined
      ? { profileVersion: profileMeta.profileVersion, authority: "renderer" as const }
      : {}),
    // The Router + Fusion switches ride the snapshot the gateway already gets,
    // so there is no second channel to keep in step. Both off is the default
    // and what every pre-B2 snapshot means.
    routerFusion: routerFusionSwitchesOf(slice.routerFusion),
  }
}

/**
 * The two gateway surfaces, read by the same check every other call site uses:
 * literally `true` for the master switch and for the surface, or off (ADR-0188
 * D36/D37).
 *
 * Deliberately the switch, not the breaker. A tripped surface is still "on" as
 * far as the gateway knows, and the brain answers for it: `/v1/runs` then gets
 * `503` rather than the `403` a switched-off host gives, and a passthrough
 * request is told `bypassed:breaker_tripped` rather than `surface_off`. Folding
 * the breaker in here would make both answers lie about why.
 */
export function routerFusionSwitchesOf(
  settings: AppSettings["routerFusion"] | undefined
): GatewayRouterFusionSwitches {
  const switches = settings as Parameters<typeof effectiveSurface>[0]
  return {
    runsEnabled: effectiveSurface(switches, "gatewayRuns"),
    passthroughLedgerEnabled: effectiveSurface(switches, "gatewayPassthroughLedger"),
  }
}

/**
 * Read the Provider Profile Store projection for `buildGatewaySnapshot`.
 * Returns undefined when the store has not been derived yet (legacy push).
 */
export async function loadSnapshotProfileMeta(): Promise<SnapshotProfileMeta | undefined> {
  const [{ getProfileMeta, listDeploymentProfiles, listTransportProfiles }] = await Promise.all([
    import("@/lib/db/provider-profiles"),
  ])
  const meta = await getProfileMeta()
  if (!meta) return undefined
  const [deployments, transports] = await Promise.all([
    listDeploymentProfiles(),
    listTransportProfiles(),
  ])
  const transportById = new Map(transports.map((t) => [t.id, t]))
  const byLegacyId: SnapshotProfileMeta["byLegacyId"] = {}
  for (const deployment of deployments) {
    const legacy = deployment.legacyProviderId ?? deployment.id
    const transport = transportById.get(deployment.transportProfileRef)
    byLegacyId[legacy] = {
      deploymentId: deployment.id,
      enabled: deployment.enabled,
      ...(transport
        ? {
            transport: {
              authScheme: transport.auth.scheme,
              ...(transport.auth.scheme === "custom-header"
                ? { authHeaderName: transport.auth.name }
                : {}),
              ...(transport.staticHeaders
                ? { staticHeaders: Object.entries(transport.staticHeaders) }
                : {}),
              ...(transport.forwardedSemanticHeaders
                ? { forwardedSemanticHeaders: transport.forwardedSemanticHeaders }
                : {}),
            },
          }
        : {}),
    }
  }
  return { profileVersion: meta.profileVersion, byLegacyId }
}

/** Resolves a subscription-vault credential for a provider id, or null. */
export type VaultCredentialResolver = (providerId: string) => Promise<{
  apiKey: string
  baseURL: string
  headers?: Record<string, string>
  protocol?: string
  apiFlavor?: "chat" | "responses"
} | null>

/**
 * Headers for an account's requests: its own, over the provider's when both
 * are served by one server. Elsewhere the provider's stay behind, they may
 * carry a credential of the address they were entered for.
 */
function accountStaticHeaders(
  credential: { baseURL: string; headers?: Record<string, string> },
  provider: { baseUrl?: string; transport?: GatewayTransportSnapshot } | undefined
): [string, string][] {
  const headers = new Map(
    (sameEndpointOrigin(credential.baseURL, provider?.baseUrl)
      ? (provider?.transport?.staticHeaders ?? [])
      : []
    ).map(([name, value]) => [name.toLowerCase(), value])
  )
  for (const [name, value] of Object.entries(credential.headers ?? {})) {
    if (!name.toLowerCase().startsWith("x-cognia-")) headers.set(name.toLowerCase(), value)
  }
  return [...headers.entries()]
}

/**
 * Fill in subscription-vault credentials the plain provider-settings path
 * can't supply — e.g. opencode Zen/Go, whose key lives in the encrypted
 * subscription vault rather than `providerSettings[id].apiKey`. Probes
 * `subscriptionProviderIds` (plus any already-present-but-keyless provider)
 * via the injected resolver; resolved providers become executable, and a
 * probed-but-absent provider is appended so a `provider:model` literal
 * resolves even without a settings row.
 *
 * Pure-with-injected-IO: the resolver is the only async dependency, keeping
 * `buildGatewaySnapshot` synchronous and unit-testable.
 */
export async function enrichSnapshotWithSubscriptionCreds(
  snapshot: GatewayRoutingSnapshot,
  subscriptionProviderIds: readonly string[],
  resolveVaultCred: VaultCredentialResolver
): Promise<GatewayRoutingSnapshot> {
  const providers = [...snapshot.providers]
  const indexById = new Map(providers.map((p, i) => [p.id, i]))

  // Which ids to probe: the configured subscription ids plus any provider we
  // emitted as keyless (unresolved) — a vault cred may rescue it.
  const toProbe = new Set<string>(subscriptionProviderIds)
  for (const p of providers) if (!p.apiKey) toProbe.add(p.id)

  const credentials = new Map(
    await Promise.all(
      [...toProbe].map(async (id) => {
        const index = indexById.get(id)
        const previous = index === undefined ? undefined : providers[index]
        const credential =
          previous?.credentialFallbackAllowed === false || previous?.apiKey
            ? null
            : await resolveVaultCred(id).catch(() => null)
        return [id, credential] as const
      })
    )
  )
  for (const id of toProbe) {
    const existing = indexById.get(id)
    const prev = existing === undefined ? undefined : providers[existing]
    if (prev?.credentialFallbackAllowed === false || prev?.apiKey) continue
    const cred = credentials.get(id)
    if (!cred) {
      if (existing !== undefined && subscriptionProviderIds.includes(id))
        providers[existing] = { ...providers[existing], enabled: false }
      continue
    }
    const staticHeaders = accountStaticHeaders(cred, prev)
    const transport =
      staticHeaders.length > 0
        ? {
            ...protocolAuth(cred.protocol ?? prev?.protocol ?? "openai"),
            ...(cred.protocol && cred.protocol !== prev?.protocol ? {} : prev?.transport),
            staticHeaders,
          }
        : prev?.transport && { ...prev.transport, staticHeaders: undefined }
    if (existing !== undefined) {
      providers[existing] = {
        ...providers[existing],
        apiKey: cred.apiKey,
        ...(cred.protocol ? { protocol: cred.protocol } : {}),
        ...(cred.apiFlavor ? { apiFlavor: cred.apiFlavor } : {}),
        baseUrl: cred.baseURL,
        enabled: true,
        ...(transport ? { transport } : {}),
      }
    } else {
      // opencode chat providers speak the OpenAI protocol.
      providers.push({
        id,
        protocol: cred.protocol ?? "openai",
        ...(cred.apiFlavor ? { apiFlavor: cred.apiFlavor } : {}),
        baseUrl: cred.baseURL,
        apiKey: cred.apiKey,
        enabled: true,
        models: [],
        ...(transport ? { transport } : {}),
      })
      indexById.set(id, providers.length - 1)
    }
  }

  return { ...snapshot, providers }
}

export interface SubscriptionPoolSource {
  providerId: string
  vaultProviderId: string
  selectedAccountId?: string
  rotationEnabled: boolean
  manualCredential?: boolean
  plan?: string
  /** The provider's own address, which its `transport` headers were entered for. */
  baseUrl?: string
  transport?: GatewayTransportSnapshot
}

export interface SubscriptionPoolDependencies {
  listAccounts: (providerId: string) => Promise<AccountSummary[]>
  readLimits: (providerId: string, providerAccountId: string) => Promise<ProviderLimits | null>
  resolveCredential: (
    providerId: string,
    providerAccountId: string
  ) => ReturnType<VaultCredentialResolver>
}

function allowanceWindows(
  limits: ProviderLimits | null,
  models: readonly string[]
): GatewaySubscriptionWindow[] {
  if (!limits || limits.error) return []
  return limits.meters
    .flatMap((meter): GatewaySubscriptionWindow[] => {
      if (
        meter.kind !== "window" ||
        meter.usedPct == null ||
        !Number.isFinite(meter.usedPct) ||
        meter.usedPct < 0 ||
        meter.usedPct > 10_000
      )
        return []
      const family =
        meter.id === "weekly_sonnet" ? "sonnet" : meter.id === "weekly_opus" ? "opus" : undefined
      const modelIds = family
        ? models.filter((model) => model.toLowerCase().includes(family))
        : undefined
      // Unknown meter scopes cannot be promoted into an account-wide denial.
      if (
        family ? !modelIds?.length : !["session", "weekly", "daily", "monthly"].includes(meter.id)
      )
        return []
      return [
        {
          id: meter.id,
          usedPct: meter.usedPct,
          ...(typeof meter.resetAt === "number" &&
          Number.isFinite(meter.resetAt) &&
          meter.resetAt >= 0
            ? { resetAtMs: meter.resetAt }
            : {}),
          ...(modelIds ? { modelIds } : {}),
        },
      ]
    })
    .slice(0, 64)
}

/** Project only authorized vault choices; this never polls quota or changes the active pointer. */
export async function enrichSnapshotWithSubscriptionPools(
  snapshot: GatewayRoutingSnapshot,
  sources: readonly SubscriptionPoolSource[],
  dependencies: SubscriptionPoolDependencies,
  now: number
): Promise<GatewayRoutingSnapshot> {
  const providers = [...snapshot.providers]
  const inventory: NonNullable<GatewayRoutingSnapshot["subscriptionRotationProviders"]> = []
  for (const source of sources.slice(0, 256)) {
    const summaries = (
      await dependencies.listAccounts(source.vaultProviderId).catch(() => [])
    ).filter(
      (account) =>
        account.health !== "reauth_required" &&
        account.health !== "source_unavailable" &&
        (!source.plan || (account.plan ?? "zen").toLowerCase() === source.plan)
    )
    if (summaries.length)
      inventory.push({ providerId: source.providerId, accountCount: summaries.length })
    const index = providers.findIndex((provider) => provider.id === source.providerId)
    const previous = providers[index]
    if (!previous || previous.credentialFallbackAllowed === false || source.manualCredential)
      continue
    if (source.selectedAccountId) {
      providers[index] = {
        ...previous,
        selectedSubscriptionAccountId: source.selectedAccountId,
        subscriptionPool: undefined,
      }
      continue
    }
    if (!source.rotationEnabled) continue
    const accounts: GatewaySubscriptionAccountSnapshot[] = []
    for (const summary of summaries.slice(0, 128)) {
      if (summary.expiresAtMs > 0 && summary.expiresAtMs <= now) continue
      const credential = await dependencies
        .resolveCredential(source.providerId, summary.id)
        .catch(() => null)
      if (!credential?.apiKey?.trim() || !credential.baseURL) continue
      const reading = await dependencies
        .readLimits(source.vaultProviderId, summary.id)
        .catch(() => null)
      const limits =
        reading?.provider === source.vaultProviderId && reading.accountId === summary.id
          ? reading
          : null
      const protocol = credential.protocol ?? previous.protocol
      if (!["openai", "responses", "anthropic", "google", "gemini"].includes(protocol)) continue
      const staticHeaders = accountStaticHeaders(credential, source)
      accounts.push({
        accountId: summary.id,
        apiKey: credential.apiKey,
        baseUrl: credential.baseURL,
        protocol,
        ...(credential.apiFlavor ? { apiFlavor: credential.apiFlavor } : {}),
        transport: {
          ...protocolAuth(protocol),
          ...source.transport,
          staticHeaders: staticHeaders.length ? staticHeaders : undefined,
        },
        ...(summary.expiresAtMs > 0 ? { expiresAtMs: summary.expiresAtMs } : {}),
        lastUsedAtMs: Number.isFinite(summary.lastUsedAtMs) ? Math.max(0, summary.lastUsedAtMs) : 0,
        ...(limits && !limits.error && Number.isFinite(limits.fetchedAt) && limits.fetchedAt >= 0
          ? { quotaObservedAtMs: limits.fetchedAt }
          : {}),
        windows: allowanceWindows(limits, previous.models),
      })
    }
    if (!accounts.length) continue
    const first = accounts[0]
    providers[index] = {
      ...previous,
      enabled: true,
      apiKey: previous.apiKey,
      baseUrl: previous.apiKey ? previous.baseUrl : first.baseUrl,
      protocol: previous.apiKey ? previous.protocol : (first.protocol ?? previous.protocol),
      ...(previous.apiKey ? {} : first.apiFlavor ? { apiFlavor: first.apiFlavor } : {}),
      transport: previous.apiKey ? previous.transport : first.transport,
      apiKeys: [],
      rotationEnabled: false,
      selectedSubscriptionAccountId: undefined,
      subscriptionPool: { strategy: "allowance-reset", quotaFreshnessMs: 300_000, accounts },
    }
  }
  return { ...snapshot, providers, subscriptionRotationProviders: inventory }
}

export interface EnrichedGatewaySnapshotOptions {
  subscriptionRotationProviderIds?: readonly string[]
}

/** One enrichment path shared by periodic publication and required task minting. */
export async function buildEnrichedGatewaySnapshot(
  settings: AppSettings,
  generatedAtMs: number,
  profileMeta?: SnapshotProfileMeta,
  options: EnrichedGatewaySnapshotOptions = {}
): Promise<GatewayRoutingSnapshot> {
  const [
    { listSubscriptionProviders },
    { OPENCODE_CHAT_PROVIDER_IDS },
    { resolveSubscriptionProviderCredential },
    { listAccounts },
    { latestLimitsSnapshot },
  ] = await Promise.all([
    import("@/lib/subscription/core/provider-registry"),
    import("@cognia/plugin-contract/types/subscription/opencode"),
    import("@/lib/ai/providers/provider-attempt-options"),
    import("@/lib/subscription/core/transport"),
    import("@/lib/subscription/limits/store"),
  ])
  const definitions = listSubscriptionProviders(settings.customProviders)
  const base = buildGatewaySnapshot(settings, generatedAtMs, profileMeta)
  const subscriptionProviderIds = [
    ...new Set([
      ...OPENCODE_CHAT_PROVIDER_IDS,
      "codex",
      ...definitions
        .filter((provider) => provider.authMode === "api-key")
        .map((provider) => provider.id),
    ]),
  ]
  const credentialFor = async (id: string, providerAccountId?: string) => {
    const credential = await resolveSubscriptionProviderCredential(id, settings, providerAccountId)
    return id === "codex" && credential
      ? { ...credential, protocol: "openai", apiFlavor: "responses" as const }
      : credential
  }
  const snapshot = await enrichSnapshotWithSubscriptionCreds(base, subscriptionProviderIds, (id) =>
    credentialFor(id)
  )
  const enriched: GatewayRoutingSnapshot = {
    ...snapshot,
    providers: [
      ...snapshot.providers,
      ...subscriptionProviderIds
        .filter(
          (id) =>
            options.subscriptionRotationProviderIds?.includes(id) &&
            !snapshot.providers.some((provider) => provider.id === id)
        )
        .map(
          (id) =>
            ({
              id,
              protocol:
                definitions.find((definition) => definition.id === id)?.protocol ?? "openai",
              baseUrl: "",
              enabled: false,
              models: [],
            }) satisfies GatewayProviderSnapshot
        ),
    ].map((provider) => {
      const definition = definitions.find((entry) => entry.id === provider.id)
      const row = settingsRow(settings, provider.id)
      const models = [
        ...new Set([
          ...offeredModelIds(provider.id, row),
          // The plan's own list, unless the user chose from it.
          ...(isModelSetRestricted(row) ? [] : (definition?.models ?? [])),
        ]),
      ]
      return {
        ...provider,
        billing: billingOf(settings, provider.id),
        models,
        modelMetadata: models.map((model) => snapshotModelMetadata(settings, provider.id, model)),
      }
    }),
  }
  return enrichSnapshotWithSubscriptionPools(
    enriched,
    subscriptionProviderIds.map((providerId) => {
      const definition = definitions.find(
        (entry) =>
          entry.id === providerId || entry.plans?.some((plan) => plan.chatProviderId === providerId)
      )
      const vaultProviderId = definition?.id ?? providerId
      const baseProvider = base.providers.find((provider) => provider.id === providerId)
      return {
        providerId,
        vaultProviderId,
        rotationEnabled: options.subscriptionRotationProviderIds?.includes(providerId) ?? false,
        selectedAccountId: settings.defaultAccountIds?.[vaultProviderId],
        manualCredential: !!baseProvider?.apiKey,
        baseUrl: baseProvider?.baseUrl,
        transport: baseProvider?.transport,
        ...(providerId === "opencode-go"
          ? { plan: "go" }
          : providerId === "opencode"
            ? { plan: "zen" }
            : {}),
      }
    }),
    { listAccounts, readLimits: latestLimitsSnapshot, resolveCredential: credentialFor },
    generatedAtMs
  )
}
