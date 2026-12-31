"use client"

// Fires once on app boot. Runs an initial prune of unbounded Dexie tables
// (deleting `agentTraces` spans older than
// `storageRetention.traceRetentionDays`) and schedules a daily sweep so the
// table can't grow without bound. Mirrors `AuditRetentionInitializer` — the
// per-table LRU caps elsewhere are the lower bound; this enforces the
// operator-configured upper-bound time window.
//
// Switching the account or the Host opens another database without unmounting
// this, so the sweeper starts again for the one that is open now.

import { useEffect, useSyncExternalStore } from "react"

import {
  getActiveRuntimeTargetContext,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { startStorageRetentionSweeper, type Unsubscribe } from "@/lib/storage/retention"

/** What decides which database is open. Null while none is. */
function openDatabaseKey(): string | null {
  const scope = getActiveRuntimeTargetContext()
  return scope && `${scope.accountId}:${scope.targetId}`
}

export function StorageRetentionInitializer() {
  const database = useSyncExternalStore(subscribeRuntimeTargetContext, openDatabaseKey, () => null)
  useEffect(() => {
    if (!database) return
    let stopped = false
    let unsubscribe: Unsubscribe | undefined
    void startStorageRetentionSweeper().then((dispose) => {
      if (stopped) dispose()
      else unsubscribe = dispose
    })
    return () => {
      stopped = true
      unsubscribe?.()
    }
  }, [database])

  return null
}

export default StorageRetentionInitializer
