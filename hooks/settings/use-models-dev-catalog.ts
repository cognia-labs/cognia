"use client"

// Reactive access to the cached models.dev catalog (Dexie v60). Live-queries the
// singleton row so the sync card updates the moment a sync completes.

import { useCallback, useEffect, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { getModelsDevCatalog, type ModelsDevCatalogRow } from "@/lib/db/models-dev-catalog"
import { activeDatabaseEpoch, withDbReadRetry } from "@/lib/db/schema"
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
  const epoch = useActiveDatabaseEpoch()
  // Wrapped in an object so `undefined` unambiguously means "query pending":
  // a resolved-but-absent row comes back as `{ row: undefined }`.
  const read = useLiveQuery(
    async () => ({ epoch, row: await withDbReadRetry(getModelsDevCatalog) }),
    [epoch]
  )
  const resolved = read?.epoch === epoch ? read : undefined
  const row = resolved?.row
  const [refresh, setRefresh] = useState<{
    epoch: number
    pending: boolean
    error: string | null
  }>()
  const current = refresh?.epoch === epoch ? refresh : undefined

  // A sync in this window primes the synchronous cache itself. This follows one
  // that ran in another window. The pending query and a row read again are not
  // news, and priming them would make every reader rebuild.
  useEffect(() => {
    if (
      row &&
      activeDatabaseEpoch() === epoch &&
      row.fetchedAt !== getCachedModelsDevCatalog()?.fetchedAt
    ) {
      primeModelsDevCatalogCache(row)
    }
  }, [epoch, row])

  const sync = useCallback(async () => {
    if (activeDatabaseEpoch() !== epoch) return
    setRefresh({ epoch, pending: true, error: null })
    let error: string | null = null
    try {
      await syncModelsDevCatalog()
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    if (activeDatabaseEpoch() === epoch) setRefresh({ epoch, pending: false, error })
  }, [epoch])

  const providers = row?.providers ?? {}
  const providerCount = Object.keys(providers).length
  const modelCount = Object.values(providers).reduce((sum, p) => sum + p.models.length, 0)

  return {
    row,
    providerCount,
    modelCount,
    isSyncing: current?.pending ?? false,
    isLoading: resolved === undefined,
    error: current?.error ?? null,
    sync,
  }
}
