/**
 * The updater every plugin surface uses: the desktop's own, or on a paired
 * phone or web page the one that updates its Host.
 */

import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"

import type { PluginUpdaterClient } from "./paired-host-updater"

let paired: PluginUpdaterClient | null = null

export async function loadPluginUpdaterClient(): Promise<PluginUpdaterClient> {
  if (!isMirroredPluginClient()) return (await import("./updater")).getPluginUpdater()
  // One instance: an install needs what the check before it found.
  if (!paired) {
    const { PairedHostUpdater } = await import("./paired-host-updater")
    paired ??= new PairedHostUpdater()
  }
  return paired
}
