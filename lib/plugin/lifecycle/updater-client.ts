/**
 * The updater every plugin surface uses: the desktop's own, or on a paired
 * phone or web page the one that updates its Host.
 */

import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"

import { throwIfInstallCancelled } from "./install-cancellation"
import type { PairedHostUpdater, PluginUpdaterClient } from "./paired-host-updater"

let paired: PairedHostUpdater | null = null

export async function loadPluginUpdaterClient(): Promise<PluginUpdaterClient> {
  const owner = capturePluginRuntimeOwner()
  try {
    throwIfInstallCancelled(owner.signal)
    if (!isMirroredPluginClient()) {
      const { getPluginUpdater } = await import("./updater")
      throwIfInstallCancelled(owner.signal)
      return getPluginUpdater()
    }
    const { PairedHostUpdater } = await import("./paired-host-updater")
    throwIfInstallCancelled(owner.signal)
    if (!paired || paired.stale) paired = new PairedHostUpdater()
    return paired
  } finally {
    owner.dispose()
  }
}
