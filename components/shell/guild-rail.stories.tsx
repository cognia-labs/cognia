import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { GuildRail } from "./guild-rail"

// The 64px left rail, the shell's one navigation (ADR-0270 §2): the workspace
// switcher, Conversations + Canvas, the user-customizable pinned features, the
// avatar and Settings.
// Hidden below `md`, so the story uses a wide, full-height container. Routing
// reads next/navigation (App Router mocks supplied by the preview).
const meta = {
  title: "Shell/GuildRail",
  component: GuildRail,
  parameters: { layout: "fullscreen" },
  args: { onOpenSettings: fn() },
  decorators: [
    (Story) => (
      <div className="flex h-[640px] w-[200px]">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof GuildRail>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
