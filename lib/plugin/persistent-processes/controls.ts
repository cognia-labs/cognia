/**
 * What the Host's own views do with a persistent process: the Job Center, the
 * process panel and the plugin's page. The user acts here, not the plugin.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"

import {
  isUnconfirmedStop,
  mayStopProcess,
  PersistentProcessError,
  stopNativePersistentProcess,
  type PersistentProcessRecord,
} from "./client"
import { previewUrlOf } from "./preview"
import { mayRepeatStart, repeatPersistentProcess, type ProcessPlugin } from "./start"
import { noteProcessRecord } from "./store"

/** The plugin, while it is on. A plugin that is off starts nothing. */
export function processPluginOf(pluginId: string): ProcessPlugin | undefined {
  const plugin = usePluginStore.getState().plugins[pluginId]
  return plugin?.status === "enabled"
    ? { id: pluginId, manifest: plugin.manifest, path: plugin.path }
    : undefined
}

/** Rejects when the end of the process could not be proven. */
export async function stopProcess(
  record: PersistentProcessRecord
): Promise<PersistentProcessRecord> {
  const stopped = await stopNativePersistentProcess(record.instanceId)
  noteProcessRecord(stopped)
  if (isUnconfirmedStop(stopped)) {
    throw new PersistentProcessError("stop_unconfirmed", stopped.detail ?? "")
  }
  return stopped
}

export function mayRestartProcess(record: PersistentProcessRecord): boolean {
  const plugin = processPluginOf(record.ownerId)
  return plugin !== undefined && mayRepeatStart(plugin, record)
}

/** Stop the process if it may run, and start it with the options it had. */
export async function restartProcess(
  record: PersistentProcessRecord
): Promise<PersistentProcessRecord> {
  const plugin = processPluginOf(record.ownerId)
  if (!plugin) throw new PersistentProcessError("owner_removed", `${record.ownerId} is not on`)
  if (mayStopProcess(record)) await stopProcess(record)
  return repeatPersistentProcess(plugin, record)
}

/** The page to show, from the declaration of the plugin that is on. */
export function processPageUrl(
  record: PersistentProcessRecord,
  manifest: PluginManifest | undefined = processPluginOf(record.ownerId)?.manifest
): string | undefined {
  return manifest && previewUrlOf(manifest, record)
}

/** Open the page beside the conversation, or else in the system's browser. */
export async function openProcessPage(url: string): Promise<void> {
  const { openHostPage } = await import("@/lib/plugin/api/browser-api")
  if (openHostPage(url)) return
  const { openExternal } = await import("@/lib/tauri/opener")
  await openExternal(url)
}
