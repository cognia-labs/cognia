import type { Meta, StoryObj } from "@storybook/nextjs"

import { PetSection } from "./pet-section"

// Settings → Pet (ADR-0273 §13): the on switch over a rail of panes
// (Appearance, Windows, Do not disturb); on a paired phone, the desktop's pet.
const meta = {
  title: "Settings/Pet/PetSection",
  component: PetSection,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="h-[640px] w-[960px] max-w-full">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PetSection>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
