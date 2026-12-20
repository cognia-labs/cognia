import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { AccountManageDialog } from "./account-manage-dialog"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useAccountStore } from "@/stores/account/account-store"
import { makeAccountSet } from "@/lib/storybook/fixtures/account"

const accounts = makeAccountSet()

const meta = {
  title: "Account/AccountManageDialog",
  component: AccountManageDialog,
  tags: ["autodocs"],
  args: { open: true, onOpenChange: fn() },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Local accounts manager dialog: create, switch, rename (with G9 local-vs-cloud scope hint), configure security & quick unlock, manage Cognia cloud identity & sync, and delete local profiles (with G12 local-only scope reassurance and 8-second undo).",
      },
    },
  },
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
} satisfies Meta<typeof AccountManageDialog>

export default meta
type Story = StoryObj<typeof meta>

export const Open: Story = {}

export const SecurityTab: Story = {
  args: { initialTab: "security" },
}

export const IdentityTab: Story = {
  args: { initialTab: "identity" },
}

export const DangerTab: Story = {
  args: { initialTab: "danger" },
}

export const Closed: Story = {
  args: { open: false },
}
