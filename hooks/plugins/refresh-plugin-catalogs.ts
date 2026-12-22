// Read every catalog the plugin surfaces show again, past their caches, and say
// how each one went. The mounted views follow through `plugin-catalog-store`.

import { listMarketplaceSources } from "@/lib/db/plugin-marketplace-sources"
import {
  loadSourceCatalogs,
  markRegistryStale,
} from "@/stores/plugin-runtime/plugin-catalog-store"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"
import {
  describeSearchFailure,
  loadPluginMarketplaceClient,
  normalizeEntries,
  type PluginMarketplaceEntry,
} from "./use-plugin-marketplace"

export type CatalogOutcome =
  /** `repoRef` is absent for the Cognia registry. */
  { repoRef?: string; ok: true } | { repoRef?: string; ok: false; message: string }

export interface CatalogRefreshReport {
  outcomes: CatalogOutcome[]
  /** The registry's first page, empty when the registry did not answer. */
  registryEntries: PluginMarketplaceEntry[]
}

async function refreshRegistry(): Promise<{
  outcome: CatalogOutcome
  entries: PluginMarketplaceEntry[]
}> {
  const { setRemoteMode, setFallbackMode, recordDiagnostic } = usePluginMarketplaceStore.getState()
  try {
    const client = await loadPluginMarketplaceClient()
    client.invalidate?.()
    markRegistryStale()
    const entries = normalizeEntries(await client.searchPlugins({ query: "" }))
    setRemoteMode()
    return { outcome: { ok: true }, entries }
  } catch (err) {
    const { message, category, retryable } = describeSearchFailure(err)
    setFallbackMode(category, message)
    recordDiagnostic({ operation: "search", category, retryable, message })
    return { outcome: { ok: false, message }, entries: [] }
  }
}

export async function refreshPluginCatalogs(): Promise<CatalogRefreshReport> {
  const [registry, sources] = await Promise.all([
    refreshRegistry(),
    listMarketplaceSources().then((rows) => loadSourceCatalogs(rows, { force: true })),
  ])
  return {
    outcomes: [
      registry.outcome,
      ...sources.map(
        (result): CatalogOutcome =>
          result.ok
            ? { repoRef: result.repoRef, ok: true }
            : { repoRef: result.repoRef, ok: false, message: result.message }
      ),
    ],
    registryEntries: registry.entries,
  }
}
