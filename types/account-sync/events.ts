// ── Topics account sync publishes (ADR-0250 §14) ─────────────────────────────
// Read with `useTopic` / `readTopic` / `subscribeTopic` (`lib/runtime/topics.ts`).
// A reader imports only these types, never account sync's code; `undefined`
// means no remote apply has changed a table in this window yet.

import type { SyncedTableName } from "@/lib/account-sync/data/types"

/**
 * `account-sync.remote-changes`: the synced tables the latest remote apply
 * changed in this window's database (ADR-0215 phase 3a). Published once per
 * applied batch that changed something; `seq` grows by one per batch, so a
 * reader that reacts to each one subscribes rather than polling the value.
 */
export interface AccountSyncRemoteChangesTopic {
  seq: number
  tables: ReadonlySet<SyncedTableName>
}

declare module "@/lib/runtime/topics" {
  interface TopicMap {
    "account-sync.remote-changes": AccountSyncRemoteChangesTopic
  }
}
