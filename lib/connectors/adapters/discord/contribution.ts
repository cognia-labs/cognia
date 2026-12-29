/**
 * Discord's contribution to the vendor-neutral IM framework (ADR-0250 §14,
 * `lib/connectors/vendor-contribution.ts`). Listed in `../_vendors.ts`.
 */

import type { ConversationRoomRoster } from "@/lib/db/connector-types"
import type { ConnectorVendorContribution } from "@/lib/connectors/vendor-contribution"

export const discordContribution: ConnectorVendorContribution = {
  platform: "discord",
  resumesMultipart: true,
  // `enforce_nonce` compares with "the past few minutes"
  // (https://docs.discord.com/developers/resources/message#create-message).
  dedupeWindowMs: 2 * 60_000,
  // Rosters read before revision 1 counted the whole guild instead of the
  // channel, so the count overstates the room: show the list as partial
  // without that count until it is read again.
  roomRoster: {
    staleBefore: 1,
    legacyDisplay: (roster: ConversationRoomRoster) => ({
      tier: "partial",
      members: roster.members,
      readAt: roster.readAt,
    }),
  },
}
