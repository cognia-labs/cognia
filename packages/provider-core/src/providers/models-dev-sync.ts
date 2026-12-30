/**
 * models.dev catalog sync orchestration.
 *
 * Layers on top of the raw mapper (`models-dev.ts`) and the Dexie cache
 * (`lib/db/models-dev-catalog.ts`):
 *  - {@link syncModelsDevCatalog} — fetch live → normalize → persist.
 *  - {@link ensureModelsDevCatalog} — read cache, seeding the bundled offline
 *    snapshot on first run.
 *  - {@link refreshModelsDevCatalogIfStale} — app-start hook; background-refresh
 *    if older than the threshold, swallowing errors.
 *  - {@link getCatalogModelsForProvider} / {@link getCatalogModelMetadata} —
 *    synchronous reads over an in-memory cache for UI render paths.
 *  - {@link resolveProviderAdapter} — provider-level adapter (static catalog
 *    wins; models.dev-derived fills the gap; `openai-compatible` last).
 *
 * The Host supplies a lazy snapshot loader so the catalog stays out of
 * the main bundle.
 */

import {
  getBuiltInProviderAdapter,
  getBuiltInProviderCatalog,
} from "@cognia/provider-types/built-in-provider-catalog"
import type { BuiltInProviderAdapterId } from "@cognia/provider-types/built-in-provider-catalog"
import { findModelById } from "@cognia/provider-types/provider"
import {
  getModelsDevCatalog,
  isModelsDevCatalogStale,
  loadModelsDevSnapshot,
  saveModelsDevCatalog,
  MODELS_DEV_STALE_MS,
  type ModelsDevCatalogRow,
} from "./models-dev-catalog-db"
import {
  buildCatalogSnapshotFromModelsDev,
  deriveAdapterFromNpm,
  fetchModelsDevApi,
  normalizeModelsDevApi,
  type ModelsDevApi,
  type ModelsDevCatalogModel,
} from "./models-dev"
import type { CatalogRepository } from "./catalog-repository"
import type { ModelDefinition, ProviderOffering } from "@cognia/provider-types/model-catalog"
import {
  resolveModelLifecycle,
  type ModelLifecycleInfo,
} from "@cognia/provider-types/model-catalog"
import { BUNDLED_CERTIFIED_PROVIDER_IDS } from "./catalog-baseline"
import { resolveModelsDevProviderId } from "./models-dev-id-map"
import { bumpProviderCatalogRevision } from "./catalog-revision"

// =============================================================================
// In-memory cache (for synchronous UI reads; primed by sync/ensure + the hook)
// =============================================================================

type CatalogScope = {
  isActive(): boolean
  assertActive(): void
}

let cachedCatalog: ModelsDevCatalogRow | null = null
let catalogRepository: CatalogRepository | null = null
let catalogScope: CatalogScope | undefined
let inFlightSync: Promise<ModelsDevCatalogRow> | null = null

/**
 * Wire the single catalog repository used by the host runtime. Optional for
 * headless package consumers that only need the legacy normalized projection.
 */
export function setProviderCatalogRepository(
  repository: CatalogRepository | null,
  scope?: CatalogScope
): void {
  if (catalogRepository === repository && catalogScope === scope) return
  if (catalogScope !== scope) {
    cachedCatalog = null
    inFlightSync = null
  }
  catalogRepository = repository
  catalogScope = scope
  bumpProviderCatalogRevision()
}

/** Prime the synchronous in-memory cache (called by sync, ensure and refresh). */
export function primeModelsDevCatalogCache(row: ModelsDevCatalogRow | null | undefined): void {
  const next = row ?? null
  if (cachedCatalog === next) return
  cachedCatalog = next
  bumpProviderCatalogRevision()
}

export function getCachedModelsDevCatalog(): ModelsDevCatalogRow | null {
  return catalogScope && !catalogScope.isActive() ? null : cachedCatalog
}

/** Test-only reset. */
export function __resetModelsDevCatalogCacheForTesting(): void {
  primeModelsDevCatalogCache(null)
}

// =============================================================================
// Sync / ensure / refresh
// =============================================================================

/** Guard against upstream truncation replacing a healthy local revision. */
export const MODELS_DEV_MIN_RETENTION_RATIO = 0.75

function catalogSize(providers: ModelsDevCatalogRow["providers"]): {
  providers: number
  models: number
} {
  const entries = Object.values(providers)
  return {
    providers: entries.length,
    models: entries.reduce((total, provider) => total + provider.models.length, 0),
  }
}

function validateRefreshCandidate(
  candidate: ModelsDevCatalogRow["providers"],
  previous: ModelsDevCatalogRow | undefined
): void {
  const nextSize = catalogSize(candidate)
  if (nextSize.providers === 0 || nextSize.models === 0) {
    throw new Error("models.dev refresh is empty; keeping last-known-good catalog")
  }
  if (!previous) return

  const previousSize = catalogSize(previous.providers)
  const providerRatio = nextSize.providers / Math.max(previousSize.providers, 1)
  const modelRatio = nextSize.models / Math.max(previousSize.models, 1)
  if (
    providerRatio < MODELS_DEV_MIN_RETENTION_RATIO ||
    modelRatio < MODELS_DEV_MIN_RETENTION_RATIO
  ) {
    throw new Error(
      `models.dev refresh shrank abnormally ` +
        `(${nextSize.providers}/${previousSize.providers} providers, ` +
        `${nextSize.models}/${previousSize.models} models); keeping last-known-good catalog`
    )
  }
}

async function checksumApi(api: ModelsDevApi): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error("Web Crypto is unavailable; catalog checksum cannot be verified")
  const bytes = new TextEncoder().encode(JSON.stringify(api))
  const digest = await subtle.digest("SHA-256", bytes)
  const hex = [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")
  return `sha256:${hex}`
}

async function publishUnifiedCatalog(
  api: ModelsDevApi,
  now: number,
  scope: CatalogScope | undefined,
  options: { skipIfActive?: boolean } = {}
): Promise<void> {
  const repository = catalogRepository
  if (!repository) return
  const checksum = await checksumApi(api)
  scope?.assertActive()
  if (options.skipIfActive) {
    const active = await repository.getActiveRevision()
    scope?.assertActive()
    if (active?.checksum === checksum) return
  }
  const revisionId = `${now}-${checksum.slice("sha256:".length, "sha256:".length + 12)}`
  const snapshot = buildCatalogSnapshotFromModelsDev(api, {
    revisionId,
    generatedAt: new Date(now).toISOString(),
    checksum,
    builtInCatalog: getBuiltInProviderCatalog(),
    certifiedProviderIds: BUNDLED_CERTIFIED_PROVIDER_IDS,
  })
  await repository.stageRevision(snapshot)
  scope?.assertActive()
  await repository.activateRevision(revisionId)
}

/** Seed Catalog v2 from the bundled shard when no active revision is loaded. */
export async function ensureUnifiedProviderCatalog(
  now: number = Date.now(),
  loadSnapshot = loadModelsDevSnapshot
): Promise<void> {
  if (!catalogRepository || catalogRepository.listProviders().length > 0) return
  const scope = catalogScope
  const api = await loadSnapshot()
  await publishUnifiedCatalog(api, now, scope)
  scope?.assertActive()
  if (cachedCatalog) primeModelsDevCatalogCache({ ...cachedCatalog })
}

async function storeCatalog(
  api: ModelsDevApi,
  now: number,
  source: ModelsDevCatalogRow["source"],
  scope: CatalogScope | undefined
): Promise<ModelsDevCatalogRow> {
  scope?.assertActive()
  const providers = normalizeModelsDevApi(api)
  if (source === "remote") {
    const previous = await getModelsDevCatalog()
    scope?.assertActive()
    validateRefreshCandidate(providers, previous)
  }
  const row = await saveModelsDevCatalog({ providers, fetchedAt: now, source })
  await publishUnifiedCatalog(api, now, scope, { skipIfActive: source === "bundled" })
  scope?.assertActive()
  primeModelsDevCatalogCache(row)
  return row
}

/** Fetch the live models.dev catalog, normalize, persist, and prime the cache. */
export async function syncModelsDevCatalog(now: number = Date.now()): Promise<ModelsDevCatalogRow> {
  const scope = catalogScope
  scope?.assertActive()
  // Coalesce concurrent syncs (manual button + stale auto-refresh racing).
  if (inFlightSync) return inFlightSync
  const sync = fetchModelsDevApi().then((api) => storeCatalog(api, now, "remote", scope))
  inFlightSync = sync
  try {
    return await sync
  } finally {
    if (inFlightSync === sync) inFlightSync = null
  }
}

/**
 * Read the cached catalog, seeding the bundled offline snapshot on first run so
 * the app is never empty (even offline / before the first network sync).
 */
export async function ensureModelsDevCatalog(
  now: number = Date.now(),
  loadSnapshot = loadModelsDevSnapshot
): Promise<ModelsDevCatalogRow> {
  const scope = catalogScope
  const existing = await getModelsDevCatalog()
  scope?.assertActive()
  if (existing) {
    primeModelsDevCatalogCache(existing)
    return existing
  }
  return storeCatalog(await loadSnapshot(), now, "bundled", scope)
}

/**
 * App-start hook: ensure a catalog exists (seed bundled), then refresh in the
 * background if stale. Never throws — a failed refresh leaves the existing
 * (bundled or older remote) catalog in place.
 */
export async function refreshModelsDevCatalogIfStale(
  maxAgeMs: number = MODELS_DEV_STALE_MS,
  now: number = Date.now(),
  loadSnapshot = loadModelsDevSnapshot
): Promise<void> {
  const scope = catalogScope
  try {
    await ensureModelsDevCatalog(now, loadSnapshot)
    scope?.assertActive()
  } catch {
    // Even seeding failed (e.g. snapshot import error) — nothing else to do.
    return
  }
  try {
    if (await isModelsDevCatalogStale(maxAgeMs, now)) {
      scope?.assertActive()
      await syncModelsDevCatalog(now)
    }
  } catch {
    // Background refresh failure is non-fatal; keep the cached catalog.
  }
}

// =============================================================================
// Synchronous reads (UI render paths)
// =============================================================================

function projectCatalogModel(
  providerId: string,
  offering: ProviderOffering,
  model: ModelDefinition
): ModelsDevCatalogModel {
  return {
    id: offering.upstreamId,
    name: model.name,
    provider: providerId,
    family: model.family,
    releaseDate: model.releasedAt,
    status: offering.lifecycle,
    contextLength: offering.limits?.context ?? model.limits?.context,
    maxOutputTokens: offering.limits?.output ?? model.limits?.output,
    supportsTools: offering.capabilities?.tools ?? model.capabilities.tools,
    supportsVision: model.modalities.input.includes("image"),
    supportsAudio:
      model.modalities.input.includes("audio") || model.modalities.output.includes("audio"),
    supportsVideo:
      model.modalities.input.includes("video") || model.modalities.output.includes("video"),
    supportsStreaming: offering.capabilities?.streaming ?? model.capabilities.streaming,
    supportsReasoning: offering.capabilities?.reasoning ?? model.capabilities.reasoning,
    supportsImageGeneration:
      offering.capabilities?.imageGeneration ?? model.capabilities.imageGeneration,
    supportsEmbedding: offering.capabilities?.embeddings ?? model.capabilities.embeddings,
    supportsStructuredOutput:
      offering.capabilities?.structuredOutput ?? model.capabilities.structuredOutput,
    supportsAttachment: offering.capabilities?.attachments ?? model.capabilities.attachments,
    openWeights: offering.capabilities?.openWeights ?? model.capabilities.openWeights,
    supportsTemperature: offering.capabilities?.temperature ?? model.capabilities.temperature,
    pricing: offering.pricing
      ? {
          promptPer1M: offering.pricing.inputPer1M,
          completionPer1M: offering.pricing.outputPer1M,
          cachedInputPer1M: offering.pricing.cachedInputPer1M,
          cacheCreationPer1M: offering.pricing.cacheWritePer1M,
          currency: offering.pricing.currency,
        }
      : undefined,
  }
}

/** models.dev models for a provider, from the in-memory cache. */
export function getCatalogModelsForProvider(providerId: string): ModelsDevCatalogModel[] {
  if (catalogRepository) {
    const offerings = catalogRepository
      .listOfferings()
      .filter((offering) => offering.providerRef === providerId)
    const seen = new Set<string>()
    const projected: ModelsDevCatalogModel[] = []
    for (const offering of offerings) {
      if (seen.has(offering.upstreamId)) continue
      const model = catalogRepository.getModel(offering.modelRef)
      if (!model) continue
      seen.add(offering.upstreamId)
      projected.push(projectCatalogModel(providerId, offering, model))
    }
    if (projected.length > 0) return projected
  }
  return getCachedModelsDevCatalog()?.providers[providerId]?.models ?? []
}

/** Metadata for a single (provider, model) from the in-memory cache. */
export function getCatalogModelMetadata(
  providerId: string,
  modelId: string
): ModelsDevCatalogModel | undefined {
  const offering = catalogRepository?.resolveOffering(providerId, modelId)
  const model = offering && catalogRepository?.getModel(offering.modelRef)
  if (offering && model) return projectCatalogModel(providerId, offering, model)
  return findModelById(getCachedModelsDevCatalog()?.providers[providerId]?.models, modelId)
}

/** Current metadata and persisted discovery may restrict, but never revive, an ID. */
export function resolveProviderModelLifecycle(
  providerId: string,
  modelId: string,
  status?: string,
  ...otherStatuses: (string | undefined)[]
): ModelLifecycleInfo {
  const metadata = getCatalogModelMetadata(providerId, modelId)
  const info = resolveModelLifecycle(
    providerId,
    modelId,
    metadata?.status,
    status,
    ...otherStatuses
  )
  return {
    ...info,
    replacementModelId: info.replacementModelId ?? metadata?.replacementModelId,
    retiredAt: info.retiredAt ?? metadata?.retiredAt,
  }
}

/**
 * Resolve a provider's adapter/driver. Provider-level config is authoritative,
 * so the static catalog wins; models.dev's npm-derived adapter fills the gap
 * for providers the static catalog leaves unspecified; `openai-compatible` is
 * the final long-tail fallback.
 */
export function resolveProviderAdapter(providerId: string): BuiltInProviderAdapterId {
  const staticAdapter = getBuiltInProviderAdapter(providerId)
  if (staticAdapter) return staticAdapter
  const devId = resolveModelsDevProviderId(providerId)
  if (devId) {
    const entry = getCachedModelsDevCatalog()?.providers[providerId]
    if (entry?.npm) return deriveAdapterFromNpm(entry.npm)
    // Fall back to any model-level adapter hint we cached.
    const modelAdapter = entry?.models.find((m) => m.adapter)?.adapter
    if (modelAdapter) return modelAdapter
  }
  return "openai-compatible"
}
