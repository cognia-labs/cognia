import type { Meta, StoryObj } from "@storybook/nextjs"

import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { usePluginsStore, type PluginDevtoolsView } from "@/stores/plugins"
import { PluginDevtoolsPane } from "./plugin-devtools-pane"

// Devtools section — a four-view workbench switched from the section header
// (`usePluginsStore.devtoolsView`): Session & hot reload, Manifest & scaffold,
// Managed IDE Dev Mode, and API & lifecycle diagnostics. The host-backed
// surfaces (CLI status, dropzone, watcher, Managed IDE) render their web or
// empty branches in this Storybook.

const meta = {
  title: "Plugins/Devtools/PluginDevtoolsPane",
  component: PluginDevtoolsPane,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <div className="h-[720px]">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PluginDevtoolsPane>

export default meta
type Story = StoryObj<typeof meta>

const seedView = (devtoolsView: PluginDevtoolsView) => () => {
  resetStore(usePluginsStore)
  seedStore(usePluginsStore, { devtoolsView })
  return () => resetStore(usePluginsStore)
}

export const Session: Story = { beforeEach: seedView("session") }
export const ManifestAndScaffold: Story = { beforeEach: seedView("manifest") }
export const ManagedIde: Story = { beforeEach: seedView("managed-ide") }
export const Diagnostics: Story = { beforeEach: seedView("diagnostics") }

/** The phone width the section must fit without scrolling sideways. */
export const ManifestAtPhoneWidth: Story = {
  beforeEach: seedView("manifest"),
  decorators: [
    (Story) => (
      <div className="h-[720px] w-[390px]">
        <Story />
      </div>
    ),
  ],
}
