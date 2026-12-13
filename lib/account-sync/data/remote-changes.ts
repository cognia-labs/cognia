/**
 * "Another device changed these tables here" (ADR-0215 phase 3a).
 *
 * The applier writes pulled ops straight into Dexie. Views that read through
 * `liveQuery` (the session list, characters, skills, memories) follow on their
 * own; views that load once and then keep state in a store (the open chat's
 * transcript, the settings store) need to hear about it. The engine host
 * publishes each applied batch's tables here, and those views subscribe.
 *
 * Each batch goes out on the `account-sync.remote-changes` topic
 * (`types/account-sync/events.ts`), so a reader outside account sync (the
 * Host's state service) hears it without importing this module (ADR-0250 §14).
 */

import { publishTopic, subscribeTopic } from "@/lib/runtime/topics"
import type {} from "@/types/account-sync/events"
import type { SyncedTableName } from "./types"

export type RemoteChangesListener = (tables: ReadonlySet<SyncedTableName>) => void

let seq = 0

/** Tells every subscriber which synced tables a remote apply just changed. */
export function publishRemoteChanges(tables: ReadonlySet<SyncedTableName>): void {
  if (tables.size === 0) return
  seq += 1
  publishTopic("account-sync.remote-changes", { seq, tables })
}

export function subscribeRemoteChanges(listener: RemoteChangesListener): () => void {
  return subscribeTopic("account-sync.remote-changes", (change) => {
    if (!change) return
    try {
      listener(change.tables)
    } catch (error) {
      // One view failing to refresh must not keep the others stale.
      console.warn("account sync: a remote-change listener failed", error)
    }
  })
}
