import { preservePersonalMarkMetadata } from "@cognia/plugin-contract/types/execution/acting-identity"
import type { StoredMessage } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"

import type { SyncCursor, SyncOutcome } from "../types"
import { runSyncHandler } from "./base"

/**
 * Sync recent chat messages. The server caps the initial pull at the 500 newest
 * messages globally (`MESSAGES_PAGE_SIZE` in `lib/sync/desktop-sync-source.ts`)
 * so a freshly paired client doesn't pull every historical line — older turns
 * are paged on demand via `session_timeline` / `session_turn_messages`, and
 * full-text search across older Host history uses `session_history_search` (F16).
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
      },
    },
    transport,
    cursor
  )
}
