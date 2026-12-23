import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import { StorageHealthDisplay } from "./storage-health-display"

const formatBytes = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`

// Pure props — status badge, advice when the origin fills up, and the largest
// categories this device may clean. `health: null` renders nothing.
const meta = {
  title: "Data/StorageHealthDisplay",
  component: StorageHealthDisplay,
  args: {
    formatBytes,
    onCleanCategory: fn(),
    categories: [
      {
        category: "backupHistory",
        displayName: "Backup history",
        itemCount: 4200,
        totalSize: 12 * 1024 * 1024,
        sources: ["backupHistory"],
        estimated: true,
      },
    ],
  },
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="w-96">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof StorageHealthDisplay>

export default meta
type Story = StoryObj<typeof meta>

export const Healthy: Story = {
  args: { health: { status: "healthy", usagePercent: 18.4 } },
}

export const Warning: Story = {
  args: { health: { status: "warning", usagePercent: 82.1 } },
}

export const Critical: Story = {
  args: { health: { status: "critical", usagePercent: 96.7 } },
}

export const Hidden: Story = {
  args: { health: null },
  render: (args) => (
    <div className="rounded border border-dashed px-3 py-2 text-xs text-muted-foreground">
      renders nothing when health is null → <StorageHealthDisplay {...args} />
    </div>
  ),
}
