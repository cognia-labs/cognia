/**
 * Slack's contribution to the vendor-neutral IM framework (ADR-0250 §14,
 * `lib/connectors/vendor-contribution.ts`). Listed in `../_vendors.ts`.
 *
 * Every framework file that reads the seam loads this module, so it imports
 * nothing eagerly; each hook loads the code it needs.
 */

import type { ConnectorVendorContribution } from "@/lib/connectors/vendor-contribution"

export const slackContribution: ConnectorVendorContribution = {
  platform: "slack",
  resumesMultipart: true,
  // ADR-0243: Slack names the peer of a direct conversation, but anyone can
  // open one with the bot, so a single peer counts as a person only when the
  // Host has verified them as a connected owner. A narrowed answer goes to
  // that person's own direct conversation.
  personalDelivery: {
    acceptAudience: async (audience) => {
      if (audience.kind !== "person") return audience
      const [{ readHostPersonContext }, { samePersonForHost }] = await Promise.all([
        import("@/lib/execution/personal-sink"),
        import("@/lib/execution/personal-visibility"),
      ])
      const host = await readHostPersonContext()
      return host.connectedOwners.some((owner) => samePersonForHost(owner, audience.person, host))
        ? audience
        : { kind: "unknown", label: "Slack IM peer is not a verified connected owner" }
    },
    narrowToDirect: async ({ adapter, person, segments, metadata }) => {
      if (!adapter.personalDirectConversation) return undefined
      const target = await adapter.personalDirectConversation(person.remoteUserId)
      if (!target) return undefined
      const { parseConversationKey } =
        await import("@cognia/plugin-contract/types/connectors/event")
      const chat = parseConversationKey(target)
      if (chat.platform !== "slack" || chat.adapterId !== adapter.id) return undefined
      return {
        conversationKey: target,
        request: {
          conversationRef: {
            platform: "slack",
            adapterId: adapter.id,
            channelId: chat.remoteChatId,
          },
          segments,
          metadata,
        },
      }
    },
  },
}
