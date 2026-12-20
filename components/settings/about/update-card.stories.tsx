import type { Meta, StoryObj } from "@storybook/nextjs"

import { UpdateCard } from "./update-card"
import { resetStore } from "@/lib/storybook/seed-stores"
import { useSettingsStore } from "@/stores/settings/settings-store"

// Store-reading + platform-branching update card. Uses `platformOverride` and
// `osFamilyOverride` seams so Storybook can preview Desktop in-place, Desktop
// macOS signed-DMG, and Mobile app-store branches (on Web, `InstallAppCard`
// owns the update track so `UpdateCard` renders nothing).
const meta = {
  title: "Settings/About/UpdateCard",
  component: UpdateCard,
  parameters: { layout: "padded" },
  beforeEach: () => {
    resetStore(useSettingsStore)
  },
} satisfies Meta<typeof UpdateCard>

export default meta
type Story = StoryObj<typeof meta>

/** Desktop Windows/Linux in-place updater controls. */
export const DesktopInPlace: Story = {
  args: { platformOverride: "tauri", osFamilyOverride: "windows" },
}

/** Desktop macOS signed-DMG guidance without in-place background switches. */
export const DesktopMacOsDmg: Story = {
  args: { platformOverride: "tauri", osFamilyOverride: "macos" },
}

/** Mobile Capacitor app-store update notice + Update Center handoff. */
export const MobileStore: Story = {
  args: { platformOverride: "mobile" },
}
