import type { Meta, StoryObj } from "@storybook/nextjs"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { makeAccountSet } from "@/lib/storybook/fixtures/account"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useAccountStore } from "@/stores/account/account-store"

import { RailAccountMenu } from "./rail-account-menu"

const accounts = makeAccountSet()

const meta = {
  title: "Shell/RailAccountMenu",
  component: RailAccountMenu,
  tags: ["autodocs"],
  parameters: {
    layout: "centered",
    docs: {
      description: {
        component:
          "Desktop icon rail account avatar & popover menu (ADR-0270 §2): surfaces active profile standing, 1-click direct launch into the Unified Cloud Sign-In Card, local profile manager, runtime target switcher, theme picker, and quick lock.",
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
} satisfies Meta<typeof RailAccountMenu>

export default meta
type Story = StoryObj<typeof meta>

export const AvatarClosed: Story = {}

export const MenuOpen: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByTestId("rail-account"))
    await waitFor(() =>
      expect(within(document.body).getByTestId("rail-account-menu")).toBeVisible()
    )
  },
}
