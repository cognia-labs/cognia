import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { RemovedFromSyncNotice } from "./removed-from-sync-notice"

const meta = {
  title: "Account/Sync/RemovedFromSyncNotice",
  component: RemovedFromSyncNotice,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Explains when another enrolled device removed this device from end-to-end account sync (protocol §5.5), detailing who removed it, whether the profile was locked or automatic unlock withdrawn, and reassuring the user that local content was kept.",
      },
    },
  },
  args: {
    onRejoin: fn(),
  },
  decorators: [
    (Story) => (
      <div className="max-w-lg">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof RemovedFromSyncNotice>

export default meta
type Story = StoryObj<typeof meta>

const removedAt = Date.parse("2026-10-12T08:30:00.000Z")

export const LockedByAnotherDevice: Story = {
  args: {
    removal: {
      at: removedAt,
      seq: 12,
      by: "dev_macbook",
      byName: "Ada’s MacBook Pro",
      disposition: {
        at: removedAt,
        profile: "locked",
        rememberedUnlock: "withdrawn",
      },
    },
  },
}

export const RememberWithdrawFailed: Story = {
  args: {
    removal: {
      at: removedAt,
      seq: 12,
      by: "dev_phone",
      disposition: {
        at: removedAt,
        profile: "not-open",
        rememberedUnlock: "failed",
      },
    },
  },
}

export const DeviceManagedWorkspace: Story = {
  args: {
    removal: {
      at: removedAt,
      seq: 12,
      by: "dev_macbook",
      byName: "Office Mac Studio",
      disposition: {
        at: removedAt,
        profile: "device-managed",
        rememberedUnlock: "not-applicable",
      },
    },
  },
}
