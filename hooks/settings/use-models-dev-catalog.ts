"use client"

// Reactive access to the cached models.dev catalog (Dexie v60). Live-queries the
// singleton row so the sync card updates the moment a sync completes.

import { useCallback, useEffect, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { getDb, type ModelsDevCatalogRow } from "@/lib/db/schema"
import {
  getCachedModelsDevCatalog,
  primeModelsDevCatalogCache,
  syncModelsDevCatalog,
} from "@/lib/ai/providers/models-dev-sync"

export interface UseModelsDevCatalogResult {
  row: ModelsDevCatalogRow | undefined
  providerCount: number
  modelCount: number
  isSyncing: boolean
  /**
   * True until the Dexie read settles. Distinct from `row === undefined`, which
   * conflates "still reading" with "no cached catalog" — callers that render
   * model metadata need the difference, otherwise they paint a bare model list
   * and then silently grow capability/pricing chips into it once the row lands.
   */
  isLoading: boolean
  error: string | null
  sync: () => Promise<void>
}

export function useModelsDevCatalog(): UseModelsDevCatalogResult {
  // Wrapped in an object so `undefined` unambiguously means "query pending":
  // a resolved-but-absent row comes back as `{ row: undefined }`.
  const resolved = useLiveQuery(
    async () => ({ row: await getDb().modelsDevCatalog.get("singleton") }),
    []
  )
  const row = resolved?.row
  const [isSyncing, setIsSyncing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // A sync in this window primes the synchronous cache itself. This follows one
  // that ran in another window. The pending query and a row read again are not
  // news, and priming them would make every reader rebuild.
  useEffect(() => {
    if (row && row.fetchedAt !== getCachedModelsDevCatalog()?.fetchedAt) {
      primeModelsDevCatalogCache(row)
    }
  }, [row])

  const sync = useCallback(async () => {
    setIsSyncing(true)
    setError(null)
    try {
      await syncModelsDevCatalog()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setIsSyncing(false)
    }
  }, [])

  const providers = row?.providers ?? {}
  const providerCount = Object.keys(providers).length
  const modelCount = Object.values(providers).reduce((sum, p) => sum + p.models.length, 0)

  return {
    row,
    providerCount,
    modelCount,
    isSyncing,
    isLoading: resolved === undefined,
    error,
    sync,
  }
}
