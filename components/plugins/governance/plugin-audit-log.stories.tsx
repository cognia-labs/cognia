import type { Meta, StoryObj } from "@storybook/nextjs-vite"

import { PluginAuditLog } from "./plugin-audit-log"
import {
  appendPluginAuditRows,
  prunePluginAuditLog,
  type PluginAuditAction,
} from "@/lib/db/plugin-audit-log"

// Cross-plugin audit-log surface. It reads the stored log through
// `usePluginAuditLog` (no prop surface), so each story replaces the stored
// rows in a loader. Stories cover the empty state and a populated mix of
// grant / revoke / request rows across several plugins.

function storedLog(
  rows: Array<{ pluginId: string; permission: string; action: PluginAuditAction }>
) {
  return async () => {
    await prunePluginAuditLog({ before: Infinity })
    const now = Date.now()
    await appendPluginAuditRows(
      rows.map((row, index) => ({
        ...row,
        id: `story-${index}`,
        timestamp: now - (rows.length - index) * 60_000,
        allowed: row.action === "grant",
      }))
    )
    return {}
  }
}

const meta = {
  title: "Plugins/Governance/PluginAuditLog",
  component: PluginAuditLog,
  parameters: { layout: "padded" },
  decorators: [
    (Story) => (
      <div className="w-[720px] max-w-full">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PluginAuditLog>

export default meta
type Story = StoryObj<typeof meta>

// No events yet — the empty-state message and disabled export button.
export const Empty: Story = {
  loaders: [storedLog([])],
}

// A realistic spread of grant / revoke / request decisions across plugins,
// exercising both filter selects and the export button.
export const Populated: Story = {
  loaders: [
    storedLog([
      { pluginId: "com.acme.clipboard", permission: "clipboard:read", action: "grant" },
      { pluginId: "com.acme.clipboard", permission: "clipboard:write", action: "grant" },
      { pluginId: "com.acme.web-tools", permission: "network:fetch", action: "request" },
      { pluginId: "com.acme.web-tools", permission: "network:fetch", action: "grant" },
      { pluginId: "com.acme.shell-runner", permission: "shell:execute", action: "request" },
      { pluginId: "com.acme.shell-runner", permission: "shell:execute", action: "revoke" },
      { pluginId: "com.acme.screenshot", permission: "automation:screenshot", action: "grant" },
      { pluginId: "com.acme.screenshot", permission: "automation:screenshot", action: "revoke" },
    ]),
  ],
}

// A single plugin with a tight grant→revoke→re-grant lifecycle, useful for
// eyeballing the per-action Badge variants in isolation.
export const SinglePlugin: Story = {
  loaders: [
    storedLog([
      { pluginId: "com.acme.ocr", permission: "filesystem:read", action: "request" },
      { pluginId: "com.acme.ocr", permission: "filesystem:read", action: "grant" },
      { pluginId: "com.acme.ocr", permission: "filesystem:read", action: "revoke" },
    ]),
  ],
}
