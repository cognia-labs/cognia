"use client"

/**
 * Reactive subscription to the active account database epoch (F28).
 *
 * `getDb()` swaps its Dexie instance when `activateAccountDatabase` switches
 * accounts or locks/unlocks an encrypted vault. Hooks that wrap `getDb()` in
 * Dexie `useLiveQuery` must include this epoch in their dependency array so
 * switching accounts tears down the old-DB subscription and immediately reads
 * the new account's database.
 */

import { useSyncExternalStore } from "react"
import { activeDatabaseEpoch, onActiveDatabaseChange } from "@/lib/db/schema"

function subscribeDatabaseEpoch(listener: () => void): () => void {
  if (typeof onActiveDatabaseChange !== "function") return () => {}
  return onActiveDatabaseChange(() => listener())
}

function getSnapshot(): number {
  return typeof activeDatabaseEpoch === "function" ? activeDatabaseEpoch() : 0
}

function getServerSnapshot(): number {
  return 0
}

export function useActiveDatabaseEpoch(): number {
  return useSyncExternalStore(subscribeDatabaseEpoch, getSnapshot, getServerSnapshot)
}
