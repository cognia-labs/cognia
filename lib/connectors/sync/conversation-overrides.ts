import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import {
  deleteMirroredConversationOverrides,
  putMirroredConversationOverrides,
} from "@/lib/db/conversation-overrides"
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
 *
 * The pending check and the write share one transaction with the durable queue:
 * a change relayed in between is either seen here or written after this.
 */
export async function applyConversationOverrideRows(
  rows: ConversationOverrideRow[],
  assertCurrent: () => void = () => {}
): Promise<SyncApplyHold | undefined> {
  if (rows.length === 0) return undefined
  const db = getDb()
  const deferred = await db.transaction(
    "rw",
    db.conversationOverrides,
    db.mobileOutboundQueue,
    async () => {
      const pending = await pendingOverrideConversationKeys()
      assertCurrent()
      await putMirroredConversationOverrides(
        rows.filter((row) => !pending.has(row.conversationKey))
      )
      return rows.filter((row) => pending.has(row.conversationKey))
    }
  )
  if (deferred.length === 0) return undefined
  return {
    deferred: deferred.length,
    deferredFrom: Math.min(...deferred.map((row) => row.updatedAt ?? row.createdAt)),
  }
}

/** Apply the Host's deletions, sparing a row whose own change is still being relayed. */
export async function applyConversationOverrideDeletes(
  tombstones: string[],
  assertCurrent: () => void = () => {}
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.conversationOverrides, db.mobileOutboundQueue, async () => {
    const pending = await pendingOverrideConversationKeys()
    assertCurrent()
    await deleteMirroredConversationOverrides(tombstones, pending)
  })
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
      applyDeletes: applyConversationOverrideDeletes,
      relatedTables: ["mobileOutboundQueue"],
    },
    transport,
    cursor
  )
}
