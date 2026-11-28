import type { Meta, StoryObj } from "@storybook/nextjs"

import { WorkspaceTrustSection } from "./workspace-trust-section"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useSettingsStore } from "@/stores/settings"
import type { AppSettings } from "@cognia/agent-config-types"

// `WorkspaceTrustSection` reads the enforcement switch and the trusted folders
// from the Host's trust file (`workspace_trust_get`, ADR-0040 D23) and the
// prompt-on-switch toggle from `useSettingsStore`. Storybook has no Host, so the
// section renders its "Host cannot be asked" state with every change disabled;
// the app setting is the one surface to seed.
function seedTrust(patch: Partial<AppSettings>) {
  return () => {
    resetStore(useSettingsStore)
    seedStore(useSettingsStore, { settings: patch as unknown as AppSettings })
  }
}

const meta = {
  title: "Settings/WorkspaceTrust/WorkspaceTrustSection",
  component: WorkspaceTrustSection,
  parameters: { layout: "padded" },
  beforeEach: () => {
    resetStore(useSettingsStore)
  },
  decorators: [
    (Story) => (
      <div className="max-w-2xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof WorkspaceTrustSection>

export default meta
type Story = StoryObj<typeof meta>

// Default: no Host to ask, prompt-on-switch off.
export const Default: Story = {}

// Prompt-on-switch on — an app setting, so it shows without a Host.
export const PromptOnSwitch: Story = {
  beforeEach: seedTrust({ workspaceTrust: { promptOnSwitch: true } }),
}
