"use client"

import { useEffect, useRef } from "react"
import { loggers } from "@cognia/logging"

import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { initializeProviderCatalog } from "@/lib/ai/providers/models-dev-sync"
import { whenStartupContentShown } from "@/lib/boot/startup-content"
import { activeDatabaseEpoch, DatabaseScopeChangedError } from "@/lib/db/schema"
import { whenIdle } from "@/lib/sync/scheduling"

export function ModelsDevCatalogInitializer() {
  const epoch = useActiveDatabaseEpoch()
  const started = useRef<number | null>(null)

  useEffect(() => {
    if (started.current === epoch) return
    started.current = epoch
    void whenStartupContentShown()
      .then(() => whenIdle())
      // Another database opened meanwhile has a run of this effect of its own.
      .then(() => (activeDatabaseEpoch() === epoch ? initializeProviderCatalog() : undefined))
      .catch((error) => {
        if (error instanceof DatabaseScopeChangedError) return
        loggers.store.warn("Provider catalog initialization failed", { error })
      })
  }, [epoch])

  return null
}

export default ModelsDevCatalogInitializer
