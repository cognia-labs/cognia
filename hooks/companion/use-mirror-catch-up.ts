"use client"

import { useCallback, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import {
  runSyncDown,
  snapshotSyncStates,
  subscribeSyncStates,
  syncTablesBehind,
} from "@/lib/sync/companion-sync"
import type { SyncableTable } from "@/lib/sync/types"

const NOTHING_BEHIND: readonly SyncableTable[] = []

/** A table that has neither succeeded nor failed is still on its way for the first time. */
function isFirstFillPending(): boolean {
  return Object.values(snapshotSyncStates()).some(
    (state) => state.lastSyncAt === null && state.lastError === null
  )
}

export interface MirrorCatchUp {
  /** Some table has not answered yet, so "nothing is behind" is not "all here". */
  filling: boolean
  /** Mirrored tables whose last pull failed and has not succeeded since. */
  behind: readonly SyncableTable[]
  /** Their names in the reader's language, for one line of text. */
  behindNames: string
  /** A {@link retry} from this surface is running. */
  retrying: boolean
  /** Ask for the tables that are behind now, ahead of the automatic retry. */
  retry: () => void
}

/**
 * Whether this device's copy of the Host's data has caught up. This is a
 * separate fact from the connection: a link can be online while one table's
 * pull keeps failing, and the list it feeds is short with nothing to say so.
 *
 * `installBehindTableRetry` brings the tables in by itself. {@link retry} only
 * spares the reader the wait.
 */
export function useMirrorCatchUp(): MirrorCatchUp {
  const tTable = useTranslations("mobile.companion.syncStatus.tableLabels")
  const behind = useSyncExternalStore(subscribeSyncStates, syncTablesBehind, () => NOTHING_BEHIND)
  const filling = useSyncExternalStore(subscribeSyncStates, isFirstFillPending, () => true)
  const [retrying, setRetrying] = useState(false)
  const retry = useCallback(() => {
    const only = syncTablesBehind()
    if (only.length === 0) return
    setRetrying(true)
    // A pull that fails again leaves its table in `behind`, which is the report.
    void runSyncDown({ only })
      .catch(() => undefined)
      .finally(() => setRetrying(false))
  }, [])
  return {
    filling,
    behind,
    behindNames: behind.map((table) => tTable(table)).join(" · "),
    retrying,
    retry,
  }
}
