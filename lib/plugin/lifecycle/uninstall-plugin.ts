/**
 * The one uninstall path for every plugin surface: the Library, the
 * marketplace, the CLI bridge, and a paired device asking its Host
 * (`host-package-change.ts`). Each ends here, so none of them can leave behind
 * a row, an install origin, or a missing sync tombstone that another skips.
 *
 * # The gap this closes
 *
 * The Library's confirm dialog used to delete the Dexie `plugins` row and stop.
 * The runtime kept running: the plugin's tools, hooks, views and scheduled
 * jobs stayed registered, its files stayed on disk, and the next launch's
 * discovery pass re-created the row, so "Uninstall" looked like it worked until
 * a restart undid it. The marketplace's Uninstall called a `uninstallPlugin`
 * method the marketplace client never had (an `as unknown as` cast hid it), so
 * it threw on every click. A paired device's uninstall stopped at the manager
 * (or the native removal), so the Host kept the row and its mirror brought the
 * plugin back on the device.
 *
 * `PluginManager.uninstallPlugin` is the authority: it runs `onUninstall`,
 * unloads the runtime, removes the files, revokes permissions and secrets and
 * (with `purgeData`) the plugin's Dexie tables. The Dexie `plugins` row is the
 * one thing the manager does not own (discovery writes it, nothing on the
 * manager's uninstall path deletes it), so it is removed here afterwards,
 * with the origin and the tombstone paired clients learn the removal from.
 *
 * # Where uninstall is refused, and why it says so
 *
 * - A mirrored client (paired phone, web companion) owns no plugin runtime and
 *   the host exposes no queued uninstall command (the plugin writes in
 *   `MOBILE_OUTBOUND_COMMANDS` are `plugin_set_enabled`, `plugin_cogset_activate`
 *   and `plugin_install_origin_record`; none removes a plugin). Deleting the mirror row
 *   would be undone by the next `sync_pull`, so the action is labelled "remove
 *   it on your desktop" instead of pretending.
 * - A built-in plugin ships inside the app bundle: removing its row and runtime
 *   is undone by the next launch's discovery. Disabling is the real action.
 */

import { deletePlugin } from "@/lib/db/plugins"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { unregisterScheduledTasksForPlugin } from "@/lib/plugin/bridge/scheduled-task-bridge"
import { purgePluginStoredValues } from "@/lib/plugin/api/storage-api"
import { getPluginManager } from "@/lib/plugin/core/manager"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { deletePluginAuditLog } from "@/lib/plugin/security/audit-log-store"
import { deletePluginTelemetryData } from "@/lib/plugin/telemetry/recorder"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

/** Raised when a mirrored client asks for an uninstall it cannot perform. */
export class PluginUninstallBlockedError extends Error {
  readonly pluginErrorCode = "uninstallMirrored" as const
  constructor(public readonly pluginId: string) {
    super(`Plugin "${pluginId}" can only be uninstalled on the host that runs it`)
    this.name = "PluginUninstallBlockedError"
  }
}

export interface UninstallPluginOptions {
  /** Also drop the plugin's tables, `ctx.storage` values, permissions, analytics, telemetry and audit rows. */
  cascade?: boolean
  /** CLI requests may arrive before startup discovery, or retry after an interrupted purge. */
  fromCli?: boolean
  /** A failed manifest scan must not be mistaken for an already removed package. */
  packagePresent?: boolean
  /**
   * Remove a package the runtime never registered (the headless Node backend
   * cannot run its type, or discovery refused it). Without it such a package
   * stays on disk and only its records go.
   */
  removeUnregisteredPackage?: () => Promise<void>
}

/**
 * Uninstall `pluginId` on this host. Throws on failure; the Dexie row is only
 * removed after the package and runtime are gone, so a failed uninstall leaves
 * a row the user can still inspect and retry from.
 */
export async function uninstallPluginForHost(
  pluginId: string,
  options: UninstallPluginOptions = {}
): Promise<void> {
  if (isMirroredPluginClient()) throw new PluginUninstallBlockedError(pluginId)
  const cascade = options.cascade === true
  // Removing the package can take a while. What is deleted after it belongs to
  // the database the user confirmed on, never to one activated meanwhile.
  const scope = captureDatabaseScope()

  // A row with no runtime record (an imported draft that was never installed,
  // or a row left behind by an older build) has nothing for the manager to
  // tear down, and `uninstallPlugin` would reject it as "not found".
  if (options.fromCli && !usePluginStore.getState().plugins[pluginId]) {
    await getPluginManager().scanPlugins()
  }
  const plugin = usePluginStore.getState().plugins[pluginId]
  if (plugin) {
    if (plugin.source === "builtin") throw new Error("Built-in plugins cannot be uninstalled")
    await getPluginManager().uninstallPlugin(pluginId, { purgeData: cascade })
  } else if (options.removeUnregisteredPackage) {
    await options.removeUnregisteredPackage()
  }
  if (options.fromCli && getPluginManager().hasUnresolvedActivationResources(pluginId)) {
    throw new Error("Plugin cleanup is incomplete. Restart the app and retry uninstall.")
  }
  if (!plugin && options.packagePresent) {
    throw new Error(
      "Installed plugin could not be discovered. Repair the package before uninstall."
    )
  }
  scope.assertActive()
  if (!plugin && cascade) {
    // An earlier uninstall kept the native data, or was interrupted before
    // Dexie finished.
    await getPluginManager().purgeUnregisteredPlugin(pluginId)
    const { removePluginTables } = await import("@/lib/plugin/dexie/bridge")
    await removePluginTables(() => getDb(), pluginId, "purge")
  }

  await unregisterScheduledTasksForPlugin(pluginId)
  scope.assertActive()
  await deletePlugin(pluginId)
  if (cascade) {
    scope.assertActive()
    const db = getDb()
    await Promise.all([
      db.pluginPermissions.where("pluginId").equals(pluginId).delete(),
      db.pluginAnalytics.where("pluginId").equals(pluginId).delete(),
      purgePluginStoredValues(pluginId),
      // Each also drops what its writer has not flushed yet, which would
      // otherwise land after the delete.
      deletePluginTelemetryData(pluginId),
      deletePluginAuditLog(pluginId),
    ])
  }
}
