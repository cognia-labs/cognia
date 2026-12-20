"use client"

// Configure sub-tab — the plugin's settings inline in the pane, so the user
// doesn't have to open a dialog to tweak them.
//
// A Python-hosted plugin gets its host's controls first (dependencies, the
// interpreter, restart). Below them `PluginConfigFormContent` edits the
// configSchema in the global or the workspace scope, as a form or as JSON,
// with the credentials card, the connection test and the sticky save bar
// (ADR-0271 §7); it saves through `savePluginConfig`.
//
// `onClose` is a no-op here (there is no dialog to close); the live queries
// behind the form reflect each save.

import { usePluginRow } from "@/hooks/plugins"
import { PluginConfigFormContent } from "./plugin-config-form"
import { PluginPythonHostSettings } from "./plugin-python-host-settings"

export function PluginDetailConfigure({ pluginId }: { pluginId: string }) {
  const rowState = usePluginRow(pluginId)
  const row = rowState.state === "ready" ? rowState.row : null
  const hasPythonHost = row?.type === "python" || row?.type === "hybrid"
  const pythonDependencies = Array.isArray(row?.manifest?.pythonDependencies)
    ? (row.manifest.pythonDependencies as string[])
    : []

  return (
    <div className="space-y-4">
      {hasPythonHost && (
        <PluginPythonHostSettings pluginId={pluginId} pythonDependencies={pythonDependencies} />
      )}
      <PluginConfigFormContent pluginId={pluginId} onClose={() => undefined} />
    </div>
  )
}
