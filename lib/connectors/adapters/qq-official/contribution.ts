/**
 * QQ Official's contribution to the vendor-neutral IM framework (ADR-0250 §14,
 * `lib/connectors/vendor-contribution.ts`). Listed in `../_vendors.ts`.
 *
 * Every framework file that reads the seam loads this module, so each hook
 * loads the code it needs.
 */

import type { ConnectorVendorContribution } from "@/lib/connectors/vendor-contribution"

export const qqOfficialContribution: ConnectorVendorContribution = {
  platform: "qq-official",
  reply: {
    acceptsStreamControl: (conversation) => conversation.scene === "c2c",
  },
  // QQ-12: bot apps scope a group's id per app, and a bound app may also see
  // a shared `union_group_openid`. An operator links two apps' conversations
  // of one group explicitly (`./group-links.ts`); nothing is ever merged.
  groupLinks: {
    list: async (conversationKey) =>
      (await import("./group-links")).listConfirmedQQGroupLinks(conversationKey),
    candidates: async (conversationKey) =>
      (await import("./group-links")).findCandidateUnionGroups(conversationKey),
    confirm: async (input) => (await import("./group-links")).confirmQQGroupLink(input),
    unlink: async (conversationKeyA, conversationKeyB) =>
      (await import("./group-links")).unlinkQQGroupLink(conversationKeyA, conversationKeyB),
  },
}
