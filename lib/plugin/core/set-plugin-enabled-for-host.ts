/** Standalone clients run local plugins. A selected companion owns mirrored toggles even offline. */

import {
  captureOutboundQueueScope,
  enqueueInScope,
  pluginToggleChannel,
} from "@/lib/db/mobile-outbound-queue"
import { getSettledRuntimeTargetRevision } from "@/lib/runtime/runtime-target-lifecycle"
import { isMirroredPluginClient } from "./mirrored-client"

import { PLUGIN_ANALYTIC_KEYS, recordPluginAnalytic } from "@/lib/plugin/analytics/record"

import { togglePluginEnabled, type TogglePluginResult } from "./toggle-plugin-enabled"

export interface SetPluginEnabledResult extends TogglePluginResult {
  /**
   * True when the change was handed to the host through the outbound queue
   * rather than applied by the local manager. Callers that want to say
   * "queued, will apply when your desktop is online" branch on this.
   */
  queued: boolean
}

export { isMirroredPluginClient } from "./mirrored-client"

export async function setPluginEnabledForHost(
  pluginId: string,
  next: boolean,
  reason = "manual"
): Promise<SetPluginEnabledResult> {
  const revision = getSettledRuntimeTargetRevision()
  if (revision === null) return { ok: false, queued: false, error: "Plugin runtime target changed" }
  const event = next ? PLUGIN_ANALYTIC_KEYS.enabled : PLUGIN_ANALYTIC_KEYS.disabled

  if (!isMirroredPluginClient()) {
    const result = await togglePluginEnabled(pluginId, next, reason)
    if (result.ok) void recordPluginAnalytic(pluginId, event)
    return { ...result, queued: false }
  }

  try {
    const scope = captureOutboundQueueScope()
    const { db } = scope
    // The optimistic flag must never outlive a failed or misdirected intent.
    await db.transaction("rw", db.plugins, db.mobileOutboundQueue, async () => {
      scope.assertActive()
      const updated = await db.plugins.update(pluginId, (row) => {
        row.enabled = next
        if (row.lifecycle) row.lifecycle.intent = next ? "enabled" : "disabled"
        row.updatedAt = Date.now()
      })
      if (!updated) throw new Error("plugin_not_installed")
      await enqueueInScope(scope, {
        command: "plugin_set_enabled",
        channel: pluginToggleChannel(pluginId),
        payload: { id: pluginId, enabled: next },
        // Machine-readable, for the same reason `mirrorSettingsPatchToHost`
        // writes a key list: `MobileOutboundJobRow.label` has no renderer, and
        // this runs outside React where resolving a locale would mean pulling
        // the message bundle into a Dexie write. A queue UI localises around
        // this, it does not print it raw.
        label: `plugin_set_enabled:${pluginId}:${next ? "enabled" : "disabled"}`,
      })
      scope.assertActive()
      if (getSettledRuntimeTargetRevision() !== revision) {
        throw new Error("Plugin runtime target changed")
      }
    })
    void recordPluginAnalytic(pluginId, event)
    return { ok: true, queued: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, queued: false, error: message }
  }
}
