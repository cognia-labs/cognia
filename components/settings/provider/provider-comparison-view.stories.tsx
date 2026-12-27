import type { Meta, StoryObj } from "@storybook/nextjs"
import { useState } from "react"
import { fn } from "storybook/test"

import type { SessionUsageRow } from "@/lib/db/session-usage"
import { makeProviderSettingsMap } from "@/lib/storybook/fixtures/settings-provider"
import { seedDb } from "@/lib/storybook/seed-db"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useSettingsStore } from "@/stores/settings"

import { comparisonModelKey } from "./model-format"
import { ProviderComparisonView } from "./provider-comparison-view"

const GPT = comparisonModelKey("openai", "gpt-4.1")
const CLAUDE = comparisonModelKey("anthropic", "claude-sonnet-4-6")
const GEMINI = comparisonModelKey("google", "gemini-2.5-pro")

// The caller owns the selection, so each story holds it in local state.
const meta = {
  title: "Settings/Provider/ProviderComparisonView",
  component: ProviderComparisonView,
  parameters: { layout: "fullscreen" },
  beforeEach: () => {
    resetStore(useSettingsStore)
    seedStore(useSettingsStore, { providerSettings: makeProviderSettingsMap() })
  },
  decorators: [
    (Story) => (
      <div className="flex h-[640px] flex-col border">
        <Story />
      </div>
    ),
  ],
  args: { onBack: fn(), selectedModelKeys: [], onSelectedModelKeysChange: fn() },
  render: function Render(args) {
    const [keys, setKeys] = useState<readonly string[]>(args.selectedModelKeys)
    return (
      <ProviderComparisonView
        {...args}
        selectedModelKeys={keys}
        onSelectedModelKeysChange={(next) => {
          args.onSelectedModelKeysChange(next)
          setKeys(next)
        }}
      />
    )
  },
} satisfies Meta<typeof ProviderComparisonView>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const ThreeModels: Story = {
  args: { selectedModelKeys: [GPT, CLAUDE, GEMINI] },
}

// A model its provider no longer lists still has a column to remove it from.
export const ModelGone: Story = {
  args: { selectedModelKeys: [GPT, comparisonModelKey("openai", "gpt-0")] },
}

// One of the two models has answered chats on this install.
export const Measured: Story = {
  args: { selectedModelKeys: [GPT, CLAUDE] },
  beforeEach: async () => {
    await seedDb(async (db) => {
      await db.sessionUsage.bulkPut(
        [2_400, 3_100, 5_200].map((durationMs, index): SessionUsageRow => ({
          messageId: `measured-${index}`,
          sessionId: "story",
          model: "gpt-4.1",
          providerId: "openai",
          inputTokens: 900,
          outputTokens: 220,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          costUsd: 0.004,
          durationMs,
          at: Date.now() - index * 3_600_000,
        }))
      )
    })
  },
}

export const Phone: Story = {
  args: { selectedModelKeys: [GPT, CLAUDE] },
  decorators: [
    (Story) => (
      <div className="flex h-[640px] w-[360px] flex-col border">
        <Story />
      </div>
    ),
  ],
}
