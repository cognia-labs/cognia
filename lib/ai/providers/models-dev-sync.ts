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

/** Hydrate the hot read index, seed the catalog, then run the weekly refresh. */
export async function initializeProviderCatalog(): Promise<void> {
  const scope = bindCatalog()
  await providerCatalogRepository.hydrate()
  scope.assertActive()
  let snapshot: ReturnType<typeof loadBundledModelsDevShards> | undefined
  const loadOnce = () => (snapshot ??= loadBundledModelsDevShards())
  await ensureUnifiedProviderCatalogCore(undefined, loadOnce)
  scope.assertActive()
  await refreshModelsDevCatalogIfStaleCore(undefined, undefined, loadOnce)
}

export {
  __resetModelsDevCatalogCacheForTesting,
  getCachedModelsDevCatalog,
  getCatalogModelMetadata,
  getCatalogModelsForProvider,
  resolveProviderAdapter,
} from "@cognia/provider-core/providers/models-dev-sync"
