/**
 * `connectorDrafts` companion sync handler (ADR-0131 cross-shell inbox relay).
 *
 * Full-row mirror, host → thin client. The phone's `DraftApprovalPanel` and
 * the Inbox draft editor read this table; approvals / rejections travel back
 * as `connector_approve_draft` / `connector_reject_draft` RPCs
 * (`lib/connectors/inbox-writes/remote.ts`) after an optimistic local flip.
 *
 * Optimistic status wins over a stale pull: a row the client already moved
 * out of `pending` is not regressed to `pending` by a delta that predates the
 * host applying the client's own RPC — the next host-side write (which stamps
 * a newer `updatedAt`) replaces it.
 */

import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"
import type { ConnectorDraftRow } from "@/lib/db/connector-types"
import type { SyncCursor, SyncOutcome } from "../types"
import { runSyncHandler } from "./base"

export async function applyConnectorDraftRows(
  rows: ConnectorDraftRow[],
  assertCurrent: () => void = () => {}
): Promise<void> {
  if (rows.length === 0) return
  const db = getDb()
  const table = db.connectorDrafts
  const queue = db.mobileOutboundQueue
  await db.transaction("rw", table, queue, async () => {
    assertCurrent()
    const existing = await table.bulkGet(rows.map((row) => row.id))
    const relayIds = existing
      .map((local) => local?.relayDecision?.queueId)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
    const relayRows = relayIds.length > 0 ? await queue.bulkGet(relayIds) : []
    const relayById = new Map(relayIds.map((id, index) => [id, relayRows[index]]))
    assertCurrent()
    const toWrite: ConnectorDraftRow[] = []
    rows.forEach((row, index) => {
      const local = existing[index]
      if (local && local.status !== "pending" && row.status === "pending") {
        const localAt = local.updatedAt ?? local.createdAt
        const remoteAt = row.updatedAt ?? row.createdAt
        const relay = local.relayDecision
        if (relay) {
          // F04: only an in-flight or Host-accepted relay suppresses a stale
          // pending pull. A deadlettered, refused, withdrawn, or unconfirmed
          // relay lets the Host's authoritative `pending` row restore work.
          const queueRow = relayById.get(relay.queueId)
          const relayStillHolds =
            relay.state === "accepted" ||
            (relay.state === "awaiting_host" &&
              queueRow !== undefined &&
              (queueRow.status === "pending" ||
                queueRow.status === "sending" ||
                queueRow.status === "failed" ||
                queueRow.status === "sent"))
          if (relayStillHolds && localAt >= remoteAt) return
        } else if (localAt >= remoteAt) {
          // Local-host decision newer than what the host has told us so far.
          return
        }
      }
      toWrite.push(row)
    })
    assertCurrent()
    if (toWrite.length > 0) await table.bulkPut(toWrite)
  })
}

export function syncConnectorDrafts(
  transport: Transport,
  cursor: SyncCursor
): Promise<SyncOutcome> {
  return runSyncHandler<ConnectorDraftRow>(
    {
      table: "connectorDrafts",
      getTable: () => getDb().connectorDrafts,
      applyRows: applyConnectorDraftRows,
    },
    transport,
    cursor
  )
}
