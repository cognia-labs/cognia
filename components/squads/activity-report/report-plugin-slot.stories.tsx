import type { Meta, StoryObj } from "@storybook/nextjs"

import { ReportPluginSlot } from "./report-plugin-slot"

const meta = {
  title: "Agent/Workspace/ActivityReport/ReportPluginSlot",
  component: ReportPluginSlot,
  args: {
    teamId: "team-1",
    runId: "run-1",
    status: "completed",
    completedTasks: 3,
    totalTokens: 5900,
  },
} satisfies Meta<typeof ReportPluginSlot>

export default meta
type Story = StoryObj<typeof meta>

// Empty until a plugin contributes to the slot.
export const Default: Story = {}
