import type { Meta, StoryObj } from "@storybook/nextjs"

import { SignOutButton } from "./sign-out-button"

// "Disconnect {Host}" trigger. It reads the paired Hosts from the credential
// book; the Storybook browser has none, so it renders the disabled "No desktop
// Host paired" state with its explanation. With a pairing it opens a confirm
// AlertDialog naming the Host, its successor, what is cleared and what is kept,
// and removes the pairing through `useCompanionSignOut` (biometric gate, then
// remote revocation before the local erase).
const meta = {
  title: "Mobile/Me/SignOutButton",
  component: SignOutButton,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="w-[360px]">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SignOutButton>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
