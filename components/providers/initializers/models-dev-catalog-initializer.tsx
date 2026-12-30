"use client"

import { useEffect, useRef } from "react"
import { loggers } from "@cognia/logging"

import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { initializeProviderCatalog } from "@/lib/ai/providers/models-dev-sync"
import { DatabaseScopeChangedError } from "@/lib/db/schema"

export function ModelsDevCatalogInitializer() {
  const epoch = useActiveDatabaseEpoch()
  const started = useRef<number | null>(null)

  useEffect(() => {
    if (started.current === epoch) return
    started.current = epoch
    void initializeProviderCatalog().catch((error) => {
      if (error instanceof DatabaseScopeChangedError) return
      loggers.store.warn("Provider catalog initialization failed", { error })
    })
  }, [epoch])

  return null
}

export default ModelsDevCatalogInitializer
