/**
 * Matrix's contribution to the vendor-neutral IM framework (ADR-0250 §14,
 * `lib/connectors/vendor-contribution.ts`). Listed in `../_vendors.ts`.
 */

import type { ConnectorVendorContribution } from "@/lib/connectors/vendor-contribution"

export const matrixContribution: ConnectorVendorContribution = {
  platform: "matrix",
  resumesMultipart: true,
  // Synapse forgets transaction ids after a day (`_cleanup_old_transaction_ids`).
  dedupeWindowMs: 24 * 60 * 60_000,
  // Rosters read before revision 1 lack members' effective roles: read them
  // again. Their names are still right, so they show as stored meanwhile.
  roomRoster: { staleBefore: 1 },
}
