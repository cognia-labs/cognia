// Re-export shim: canonical source moved to @cognia/provider-core (Stage 2).
// Side effect on import: wire the host's Dexie-backed models.dev catalog store
// into the package seam. All consumers reach models-dev-sync through this shim,
// so the store is always wired before any catalog read/write runs.
import {
  setModelsDevCatalogDb,
  setModelsDevSnapshotLoader,
} from "@cognia/provider-core/providers/models-dev-catalog-db"
import {
  ensureModelsDevCatalog as ensureModelsDevCatalogCore,
  ensureUnifiedProviderCatalog as ensureUnifiedProviderCatalogCore,
  primeModelsDevCatalogCache as primeModelsDevCatalogCacheCore,
  refreshModelsDevCatalogIfStale as refreshModelsDevCatalogIfStaleCore,
  setProviderCatalogRepository,
  syncModelsDevCatalog as syncModelsDevCatalogCore,
} from "@cognia/provider-core/providers/models-dev-sync"
import {
  getModelsDevCatalog,
  saveModelsDevCatalog,
  isModelsDevCatalogStale,
} from "@/lib/db/models-dev-catalog"
import { providerCatalogRepository } from "@/lib/db/provider-catalog"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { loadBundledModelsDevShards } from "./models-dev-shard-loader"

setModelsDevCatalogDb({ getModelsDevCatalog, saveModelsDevCatalog, isModelsDevCatalogStale })
setModelsDevSnapshotLoader(loadBundledModelsDevShards)

let boundScope: DatabaseScopeSnapshot | undefined

function bindCatalog() {
  if (!boundScope?.isActive()) {
    boundScope = captureDatabaseScope()
    setProviderCatalogRepository(providerCatalogRepository, boundScope)
  }
  return boundScope
}

function withActiveCatalog<Args extends unknown[], Result>(run: (...args: Args) => Result) {
  return (...args: Args): Result => {
    bindCatalog()
    return run(...args)
  }
}

export const ensureModelsDevCatalog = withActiveCatalog(ensureModelsDevCatalogCore)
export const ensureUnifiedProviderCatalog = withActiveCatalog(ensureUnifiedProviderCatalogCore)
export const primeModelsDevCatalogCache = withActiveCatalog(primeModelsDevCatalogCacheCore)
export const refreshModelsDevCatalogIfStale = withActiveCatalog(refreshModelsDevCatalogIfStaleCore)
export const syncModelsDevCatalog = withActiveCatalog(syncModelsDevCatalogCore)

interface CatalogLoad {
  scope: DatabaseScopeSnapshot
  /** The bundled shards, read at most once for the seed and the refresh after it. */
  loadSnapshot: typeof loadBundledModelsDevShards
  loaded: Promise<void>
}

let currentLoad: CatalogLoad | undefined

function loadCatalog(): CatalogLoad {
  const scope = bindCatalog()
  if (currentLoad?.scope === scope) return currentLoad
  let snapshot: ReturnType<typeof loadBundledModelsDevShards> | undefined
  const loadSnapshot = () => (snapshot ??= loadBundledModelsDevShards())
  const load: CatalogLoad = {
    scope,
    loadSnapshot,
    loaded: (async () => {
      await providerCatalogRepository.hydrate()
      scope.assertActive()
      await ensureUnifiedProviderCatalogCore(undefined, loadSnapshot)
      scope.assertActive()
    })(),
  }
  currentLoad = load
  load.loaded.catch(() => {
    // The next caller reads again instead of inheriting this failure.
    if (currentLoad === load) currentLoad = undefined
  })
  return load
}

/**
 * Resolves once the catalog is in memory: the saved one, or the bundled one on
 * a first start. One load per open database, shared by start-up and by a plugin
 * that adds its own models before start-up got to it.
 */
export function ensureProviderCatalogLoaded(): Promise<void> {
  return loadCatalog().loaded
}

/** Hydrate the hot read index, seed the catalog, then run the weekly refresh. */
export async function initializeProviderCatalog(): Promise<void> {
  const load = loadCatalog()
  await load.loaded
  load.scope.assertActive()
  await refreshModelsDevCatalogIfStaleCore(undefined, undefined, load.loadSnapshot)
  // Later refreshes fetch the live catalog; the bundled one need not stay in memory.
  load.loadSnapshot = loadBundledModelsDevShards
}

export {
  __resetModelsDevCatalogCacheForTesting,
  getCachedModelsDevCatalog,
  getCatalogModelMetadata,
  getCatalogModelsForProvider,
  resolveProviderAdapter,
} from "@cognia/provider-core/providers/models-dev-sync"
