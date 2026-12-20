import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { PetDesktopControls } from "./pet-desktop-controls"
import {
  DEFAULT_PET_SETTINGS,
  DEFAULT_PET_DESKTOP_OVERLAY,
} from "@cognia/plugin-contract/types/pet/index"

// The pet figure window's controls, normally Tauri-only: show the figure,
// click-through, size and reset position. Pure render over `{ pet, patch }`;
// the window side effects fire only on interaction.
const meta = {
  title: "Pet/Settings/DesktopControls",
  component: PetDesktopControls,
  parameters: { layout: "padded" },
  args: { pet: { ...DEFAULT_PET_SETTINGS }, patch: fn() },
  decorators: [
    (Story) => (
      <div className="max-w-md space-y-4 rounded-xl border p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PetDesktopControls>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const EnabledClickThrough: Story = {
  args: {
    pet: {
      ...DEFAULT_PET_SETTINGS,
      desktopPet: {
        ...DEFAULT_PET_DESKTOP_OVERLAY,
        enabled: true,
        clickThrough: true,
        size: 160,
      },
    },
  },
}
