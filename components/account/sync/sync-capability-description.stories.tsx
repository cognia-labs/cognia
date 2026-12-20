import type { Meta, StoryObj } from "@storybook/nextjs"
import { expect, userEvent, within } from "storybook/test"

import { SyncCapabilityDescription } from "./sync-capability-description"

const meta = {
  title: "Account/Sync/SyncCapabilityDescription",
  component: SyncCapabilityDescription,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Policy-driven disclosure listing every synced table from `TABLE_POLICIES` (G11), including which fields sync across devices vs. stay local on each device.",
      },
    },
  },
  decorators: [
    (Story) => (
      <div className="max-w-lg">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SyncCapabilityDescription>

export default meta
type Story = StoryObj<typeof meta>

export const Collapsed: Story = {}

export const Expanded: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const details = canvas.getByTestId("account-sync-capability")
    const summary = details.querySelector("summary")
    if (summary) await userEvent.click(summary)
    await expect(details).toHaveAttribute("open")
  },
}
