import type { Meta, StoryObj } from "@storybook/nextjs"

import { makeAccountSet } from "@/lib/storybook/fixtures/account"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useAccountStore } from "@/stores/account/account-store"

import { AccountOverviewSection } from "./account-overview-section"

const accounts = makeAccountSet()

const meta = {
  title: "Settings/Account/AccountOverviewSection",
  component: AccountOverviewSection,
  tags: ["autodocs"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Desktop Account Overview separating Local Profile (encryption/lock/recovery), App Profile editor, Cognia Cloud Account, Companion Devices & Sync, and Model Subscription into distinct blocks with independent lifecycles.",
      },
    },
  },
  beforeEach: () => {
    resetStore(useAccountStore)
  },
  decorators: [
    (Story) => (
      <div className="max-w-2xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AccountOverviewSection>

export default meta
type Story = StoryObj<typeof meta>

/** Empty/uninitialized store state. */
export const Default: Story = {}

/** Multiple local profiles on the device with inline switcher and lock control. */
export const MultipleLocalProfiles: Story = {
  beforeEach: () => {
    resetStore(useAccountStore)
    seedStore(useAccountStore, {
      accounts,
      activeAccountId: accounts[0]!.id,
      unlockedAccountId: accounts[0]!.id,
      loaded: true,
      locked: false,
    })
  },
}
