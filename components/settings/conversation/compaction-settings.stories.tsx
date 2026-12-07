import type { Meta, StoryObj } from "@storybook/nextjs"

import { CompactionSettings } from "./compaction-settings"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { makeAppSettings } from "@/lib/storybook/fixtures/settings-system"

// Context-compaction controls wiring `AppSettings.compaction`. The rows at the
// top reach Claude Code too (the switch, the threshold, the tool-result cap,
// compact instructions, notifications); the method and its knobs sit in a
// group that only Cognia's own loop reads (ADR-0268 P3).
const meta = {
  title: "Settings/Conversation/CompactionSettings",
  component: CompactionSettings,
  parameters: { layout: "padded" },
  beforeEach: () => {
    resetStore(useSettingsStore)
    seedStore(useSettingsStore, {
      loaded: true,
      settings: makeAppSettings({}),
    })
  },
} satisfies Meta<typeof CompactionSettings>

export default meta
type Story = StoryObj<typeof meta>

// Defaults: hybrid method, token-threshold trigger.
export const Default: Story = {}

// The loop's sliding window under a message-count trigger.
export const SlidingWindowByMessageCount: Story = {
  beforeEach: () => {
    resetStore(useSettingsStore)
    seedStore(useSettingsStore, {
      loaded: true,
      settings: makeAppSettings({
        compaction: { enabled: true, strategy: "sliding-window", trigger: "message-count" },
      }),
    })
  },
}

// Compaction disabled → only the master switch shows.
export const Disabled: Story = {
  beforeEach: () => {
    resetStore(useSettingsStore)
    seedStore(useSettingsStore, {
      loaded: true,
      settings: makeAppSettings({ compaction: { enabled: false } }),
    })
  },
}
