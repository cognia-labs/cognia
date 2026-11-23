import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import { pendingOverrideConversationKeys } from "@/lib/connectors/inbox-writes/pending-overrides"
import type { SyncCursor, SyncOutcome } from "@/lib/sync/types"
import { runSyncHandler, type SyncApplyHold } from "@/lib/sync/handlers/base"

/**
 * Apply pulled override rows, DEFERRING any conversation that has an in-flight
 * relayed mutation from this client (ADR-0131, F14). The client wrote that row
 * optimistically and shipped the authoritative change through the durable
 * queue; a delta that predates the host applying it would revert the UI for
 * a second. Returning `SyncApplyHold` keeps the sync cursor just below the
 * deferred row's `updatedAt`, so once the queue row settles (`sent` or failed),
 * the next incremental pull replays and lands the host's authoritative row
 * (including derived routing fields such as `characterId` / `routingSource`).
 */
export async function applyConversationOverrideRows(
  rows: ConversationOverrideRow[],
  assertCurrent: () => void = () => {}
): Promise<SyncApplyHold | undefined> {
  if (rows.length === 0) return undefined
  const pending = await pendingOverrideConversationKeys()
  assertCurrent()
  const deferred = pending.size === 0 ? [] : rows.filter((row) => pending.has(row.conversationKey))
  const writable =
    deferred.length === 0 ? rows : rows.filter((row) => !pending.has(row.conversationKey))
  if (writable.length > 0) await getDb().conversationOverrides.bulkPut(writable)
  if (deferred.length === 0) return undefined
  return {
    deferred: deferred.length,
    deferredFrom: Math.min(...deferred.map((row) => row.updatedAt ?? row.createdAt)),
  }
}

export function syncConversationOverrides(
  transport: Transport,
  cursor: SyncCursor
): Promise<SyncOutcome> {
  return runSyncHandler<ConversationOverrideRow>(
    {
      table: "conversationOverrides",
      getTable: () => getDb().conversationOverrides,
      applyRows: applyConversationOverrideRows,
    },
    transport,
    cursor
  )
}
