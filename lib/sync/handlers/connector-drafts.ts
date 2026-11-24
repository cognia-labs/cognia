/**
 * `connectorDrafts` companion sync handler (ADR-0131 cross-shell inbox relay).
 *
 * Full-row mirror, host → thin client. The phone's `DraftApprovalPanel` and
 * the Inbox draft editor read this table; approvals / rejections travel back
 * as `connector_approve_draft` / `connector_reject_draft` RPCs
 * (`lib/connectors/inbox-writes/remote.ts`) after an optimistic local flip.
 *
 * A pending pull does not regress a decision this client can still vouch for:
 *  - a relayed approval / rejection (`relayDecision`) that is in flight or the
 *    Host accepted, until the Host's own newer write replaces it;
 *  - a local expiry, while the pulled row's own TTL has elapsed too (the
 *    mobile panel sweeps and a remote approval refuses expired drafts here).
 * Any other non-pending mirror has nothing behind it (F04): a decision whose
 * relay failed, was withdrawn, or was never tracked. The Host's `pending` row
 * is authoritative and restores the work.
 */

import { getDb } from "@/lib/db/schema"
import type { Transport } from "@/lib/tauri/transport-types"
import type { ConnectorDraftRow } from "@/lib/db/connector-types"
import { isDraftExpired } from "@/lib/db/connector-drafts"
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
    const now = Date.now()
    const toWrite: ConnectorDraftRow[] = []
    rows.forEach((row, index) => {
      const local = existing[index]
      if (local && local.status !== "pending" && row.status === "pending") {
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
          const localAt = local.updatedAt ?? local.createdAt
          const remoteAt = row.updatedAt ?? row.createdAt
          if (relayStillHolds && localAt >= remoteAt) return
        } else if (local.status === "expired" && isDraftExpired(row, now)) {
          // Expiry is a fact of the row's own TTL, not a decision to relay.
          return
        }
        // F04: an untracked approval / rejection (no relay ever recorded it,
        // as an optimistic flip from before relay tracking was) cannot hide
        // the Host's pending draft, however recent its timestamp.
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
