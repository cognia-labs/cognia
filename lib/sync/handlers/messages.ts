import { preservePersonalMarkMetadata } from "@cognia/plugin-contract/types/execution/acting-identity"
import type { StoredMessage } from "@cognia/agent-config-types"
import {
  markMessagesDirty,
  markMessagesRemoved,
  scheduleSearchIndexDrain,
} from "@/lib/chat/search/indexer"
import { removeMessageProjections, searchProjectionStores } from "@/lib/db/chat-search-text"
import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"

import type { SyncCursor, SyncOutcome } from "../types"
import { runSyncHandler } from "./base"

/**
 * Sync recent chat messages. The server caps the initial pull at the 500 newest
 * messages globally (`MESSAGES_PAGE_SIZE` in `lib/sync/desktop-sync-source.ts`)
 * so a freshly paired client doesn't pull every historical line — older turns
 * are paged on demand via `session_timeline` / `session_turn_messages`, and
 * full-text search across older Host history uses `session_history_search`.
 *
 * Every applied row and tombstone is handed to the search indexer once it is
 * committed. These writes bypass the message store that queues local edits, so
 * without this a database whose backfill had finished kept offering — in
 * `@msg:`, `^` and backlinks, and in the device's own fallback search — records
 * the host had deleted, and never offered the ones it had added.
 *
 * That hand-over is a queue in memory, and the sync cursor moves past the page
 * as soon as this returns. So a removal takes the message's projections in the
 * same commit; the queue only refreshes what is already loaded.
 */
export function syncMessages(transport: Transport, cursor: SyncCursor): Promise<SyncOutcome> {
  return runSyncHandler<StoredMessage>(
    {
      table: "messages",
      getTable: () => getDb().messages,
      applyRows: async (rows, assertCurrent) => {
        const db = getDb()
        await db.transaction("rw", db.messages, async () => {
          const previous = await db.messages.bulkGet(rows.map((row) => row.id))
          assertCurrent()
          const merged = rows.map((row, index) => ({
            ...row,
            metadata: preservePersonalMarkMetadata(row.metadata, previous[index]?.metadata, {
              rowExists: !!previous[index],
            }),
          }))
          await db.messages.bulkPut(merged)
        })
        const bySession = new Map<string, string[]>()
        for (const row of rows) {
          const ids = bySession.get(row.sessionId)
          if (ids) ids.push(row.id)
          else bySession.set(row.sessionId, [row.id])
        }
        for (const [sessionId, ids] of bySession) markMessagesDirty(sessionId, ids)
      },
      applyDeletes: async (ids, assertCurrent) => {
        const db = getDb()
        await db.transaction("rw", [db.messages, ...searchProjectionStores(db)], async () => {
          assertCurrent()
          await db.messages.bulkDelete(ids)
          await removeMessageProjections(db, ids)
        })
        assertCurrent()
        markMessagesRemoved(ids)
        // A removal does not arm the indexer's trailing drain by itself, and a
        // delta of tombstones alone queues nothing else.
        if (typeof window !== "undefined") scheduleSearchIndexDrain()
      },
    },
    transport,
    cursor
  )
}
