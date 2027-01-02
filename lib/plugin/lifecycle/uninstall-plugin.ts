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
 * (with `purgeData`) the plugin's Dexie tables. A plugin the runtime holds no
 * record of (discovery refused its package, or an earlier uninstall stopped
 * part-way) goes through `uninstallUnregisteredPlugin`, which removes the same
 * things without a runtime to stop.
 *
 * The Dexie `plugins` row is the one thing the manager does not own (discovery
 * writes it, nothing on the manager's uninstall path deletes it). It goes here,
 * last, with the origin and the tombstone paired clients learn the removal
 * from: until everything else is gone it is what the user retries from, and
 * every step before it can run again.
 *
 * # On a paired client, and where uninstall is refused
 *
 * - A mirrored client (paired phone, web companion) owns no plugin runtime, and
 *   deleting its mirror row would be undone by the next `sync_pull`. It asks
 *   the Host (`paired-host-packages.ts`), which runs this same path for it.
 *   When that Host cannot be asked, the uninstall fails and says why.
 * - A built-in plugin ships inside the app bundle: removing its row and runtime
 *   is undone by the next launch's discovery. Disabling is the real action.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { deletePlugin, getPlugin } from "@/lib/db/plugins"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { unregisterScheduledTasksForPlugin } from "@/lib/plugin/bridge/scheduled-task-bridge"
import { purgePluginStoredValues } from "@/lib/plugin/api/storage-api"
import { getPluginManager } from "@/lib/plugin/core/manager"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { isBuiltinPlugin } from "@/lib/plugin/origin/install-origin"
import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"
import { deletePluginAuditLog } from "@/lib/plugin/security/audit-log-store"
import { deletePluginTelemetryData } from "@/lib/plugin/telemetry/recorder"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { throwIfInstallCancelled } from "./install-cancellation"

export interface UninstallPluginOptions {
  /** Also drop the plugin's tables, `ctx.storage` values, permissions, analytics, telemetry and audit rows. */
  cascade?: boolean
  /** CLI requests may arrive before startup discovery, or retry after an interrupted purge. */
  fromCli?: boolean
  /**
   * How this host removes a package the runtime never registered (the headless
   * Node backend cannot run its type, or discovery refused it). Defaults to the
   * plugin manager's own native host.
   */
  removeUnregisteredPackage?: () => Promise<void>
}

/**
 * Uninstall `pluginId` on this host. Throws on failure; the Dexie row is only
 * removed after everything else, so a failed uninstall leaves a row the user
 * can still inspect and retry from.
 */
export async function uninstallPluginForHost(
  pluginId: string,
  options: UninstallPluginOptions = {}
): Promise<void> {
  const owner = capturePluginRuntimeOwner()
  try {
    throwIfInstallCancelled(owner.signal)
    await uninstallForOwner(pluginId, options, owner.signal)
  } finally {
    owner.dispose()
  }
}

async function uninstallForOwner(
  pluginId: string,
  options: UninstallPluginOptions,
  signal: AbortSignal
) {
  const cascade = options.cascade === true
  if (isMirroredPluginClient()) {
    const { uninstallPluginOnHost } = await import("./paired-host-packages")
    throwIfInstallCancelled(signal)
    await uninstallPluginOnHost(pluginId, cascade)
    return
  }
  // Removing the package can take a while. What is deleted after it belongs to
  // the database the user confirmed on, never to one activated meanwhile.
  const scope = captureDatabaseScope()
  const assertActive = () => {
    throwIfInstallCancelled(signal)
    scope.assertActive()
  }

  if (options.fromCli && !usePluginStore.getState().plugins[pluginId]) {
    await getPluginManager().scanPlugins()
    assertActive()
  }
  const plugin = usePluginStore.getState().plugins[pluginId]
  const row = await getPlugin(pluginId)
  assertActive()
  if (isBuiltinPlugin(plugin ?? row)) throw new Error("Built-in plugins cannot be uninstalled")
  if (plugin) {
    await getPluginManager().uninstallPlugin(pluginId, { purgeData: cascade })
  } else {
    await getPluginManager().uninstallUnregisteredPlugin(pluginId, {
      purgeData: cascade,
      manifest: row?.manifest as Partial<PluginManifest> | undefined,
      removePackage: options.removeUnregisteredPackage,
    })
  }
  assertActive()
  if (options.fromCli && getPluginManager().hasUnresolvedActivationResources(pluginId)) {
    throw new Error("Plugin cleanup is incomplete. Restart the app and retry uninstall.")
  }

  await unregisterScheduledTasksForPlugin(pluginId)
  assertActive()
  if (cascade) {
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
    assertActive()
  }
  await deletePlugin(pluginId)
}
