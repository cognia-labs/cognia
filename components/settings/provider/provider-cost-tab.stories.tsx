import type { Meta, StoryObj } from "@storybook/nextjs"

import { localDayString } from "@/lib/db/provider-cost-daily"
import { seedDb } from "@/lib/storybook/seed-db"
import { resetStore } from "@/lib/storybook/seed-stores"
import { useSettingsStore } from "@/stores/settings"

import { ProviderCostTab } from "./provider-cost-tab"

const USED = [
  { modelId: "gpt-4.1", daysAgo: 0, requests: 12, input: 42_000, output: 12_000, cost: 0.18 },
  { modelId: "gpt-4.1", daysAgo: 2, requests: 5, input: 18_500, output: 6_400, cost: 0.088 },
  { modelId: "gpt-4.1", daysAgo: 20, requests: 3, input: 9_000, output: 3_200, cost: 0.044 },
  {
    modelId: "gpt-4.1-mini",
    daysAgo: 1,
    requests: 40,
    input: 120_000,
    output: 30_000,
    cost: 0.096,
  },
  // No price is known for it, so the totals are lower bounds.
  { modelId: "gpt-internal", daysAgo: 5, requests: 2, input: 8_000, output: 2_100, cost: 0 },
]

const meta = {
  title: "Settings/Provider/ProviderCostTab",
  component: ProviderCostTab,
  parameters: { layout: "padded" },
  beforeEach: async () => {
    resetStore(useSettingsStore)
    await seedDb(() => {})
  },
  decorators: [
    (Story) => (
      <div className="max-w-3xl">
        <Story />
      </div>
    ),
  ],
  args: { providerId: "openai" },
} satisfies Meta<typeof ProviderCostTab>

export default meta
type Story = StoryObj<typeof meta>

export const Empty: Story = {}

export const Populated: Story = {
  beforeEach: async () => {
    resetStore(useSettingsStore)
    await seedDb(async (db) => {
      await db.providerCostDaily.bulkPut(
        USED.map(({ modelId, daysAgo, requests, input, output, cost }) => {
          const day = localDayString(Date.now() - daysAgo * 86_400_000)
          return {
            id: `${day}|openai|${modelId}`,
            day,
            providerId: "openai",
            modelId,
            totalCostUsd: cost,
            requestCount: requests,
            inputTokens: input,
            outputTokens: output,
            updatedAt: Date.now(),
          }
        })
      )
    })
  },
}
