import type { Meta, StoryObj } from "@storybook/nextjs"

import { HistoryLoadEarlier } from "./history-load-earlier"

// "Load earlier messages" bar. Storybook runs no bot and has no paired Host, so
// the button renders disabled with that reason.
const meta = {
  title: "Inbox/HistoryLoadEarlier",
  component: HistoryLoadEarlier,
  args: { conversationKey: "slack:adapter-1:C1", adapterId: "adapter-1" },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof HistoryLoadEarlier>

export default meta
type Story = StoryObj<typeof meta>

export const NoHost: Story = {}

/**
 * A Slack workspace whose grant never included a `*:history` scope. The bar
 * used not to be mounted at all here, which read the same as an empty backlog.
 */
export const MissingScope: Story = {
  args: {
    unavailable: {
      available: false,
      capability: "history.fetch",
      cause: "missing_oauth_scope",
      detail: "channels:history | groups:history | im:history | mpim:history",
      actionable: true,
    },
  },
}

/** A platform with no history endpoint — the honest read-out has no remedy. */
export const NoSuchPrimitive: Story = {
  args: {
    unavailable: {
      available: false,
      capability: "history.fetch",
      cause: "not_declared",
      actionable: false,
    },
  },
}
