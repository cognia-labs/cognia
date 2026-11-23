import type { Meta, StoryObj } from "@storybook/nextjs-vite"

import { PerfHotspotsTable } from "./perf-hotspots-table"
import { SAMPLE_SPANS as spans } from "@/lib/storybook/fixtures/performance"

const meta = {
  title: "Performance/PerfHotspotsTable",
  component: PerfHotspotsTable,
  args: { spans },
  parameters: { layout: "padded" },
} satisfies Meta<typeof PerfHotspotsTable>

export default meta
type Story = StoryObj<typeof meta>

export const WithSpans: Story = {}

export const Empty: Story = { args: { spans: [] } }
