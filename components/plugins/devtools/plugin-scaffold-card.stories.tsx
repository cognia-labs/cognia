import type { Meta, StoryObj } from "@storybook/nextjs"

import { PluginScaffoldCard } from "./plugin-scaffold-card"

// Scaffold form for `cognia plugin new` in the Devtools "Manifest & scaffold"
// view. Storybook is not the desktop shell, so the card renders its web branch:
// the id and template still build a copyable command, and it says that running
// it here needs the desktop app's terminal.

const meta = {
  title: "Plugins/Devtools/PluginScaffoldCard",
  component: PluginScaffoldCard,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="w-[560px] max-w-full">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PluginScaffoldCard>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}
