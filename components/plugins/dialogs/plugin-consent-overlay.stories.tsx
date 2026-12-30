import { useEffect } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs"

import { PluginConsentOverlay } from "./plugin-consent-overlay"
import { getPluginConsentBroker } from "@/lib/plugin/security/consent-broker"

// Floating consent prompt. The overlay shows the questions the broker is
// waiting on and renders nothing otherwise, so each story asks one once the
// overlay has mounted.

type Ask = Parameters<ReturnType<typeof getPluginConsentBroker>["request"]>

function ConsentAsker({ ask: [request, delivery] }: { ask: Ask }) {
  useEffect(() => {
    const closed = new AbortController()
    void getPluginConsentBroker().request(request, { ...delivery, signal: closed.signal })
    return () => closed.abort()
  }, [request, delivery])
  return null
}

const asking = (...ask: Ask): Story => ({
  decorators: [
    (Story) => (
      <>
        <Story />
        <ConsentAsker ask={ask} />
      </>
    ),
  ],
})

const meta = {
  title: "Plugins/Dialogs/PluginConsentOverlay",
  component: PluginConsentOverlay,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof PluginConsentOverlay>

export default meta
type Story = StoryObj<typeof meta>

// A pending request for a dangerous filesystem-write permission.
export const PendingRequest: Story = asking({
  pluginId: "com.acme.web-tools",
  permission: "filesystem:write",
  reason: "Save the exported report to your Downloads folder.",
})

// An issue the plugin wants to create from its own panel, shown in full.
export const IssueWrite: Story = asking(
  { pluginId: "com.acme.web-tools", permission: "issue:write" },
  {
    timeoutMs: 120_000,
    preview: {
      kind: "issue-write",
      action: "create",
      target: "Apollo (APL)",
      fields: [
        { field: "title", value: "Crash when the window opens on a second display" },
        { field: "status", value: "todo" },
        { field: "priority", value: "high" },
        { field: "labels", value: "bug, desktop" },
        {
          field: "description",
          value: "Steps\n1. Open the app on the second display\n2. Close the lid\n\nIt exits.",
        },
      ],
    },
  }
)
