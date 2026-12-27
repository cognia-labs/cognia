import { clearAllPluginApiPermissions } from "@/lib/plugin/api/permission-api"
import { activeDatabaseName } from "@/lib/db/schema"
import { closeAllPluginDbsForMain } from "@/lib/plugin/dexie/plugin-db-manager"
import {
  disposePluginManager,
  getPluginManager,
  settlePluginManagerBoot,
} from "@/lib/plugin/core/manager"
import { getPluginConsentBroker, resetPluginConsentBroker } from "./consent-broker"
import { resetPermissionGuard } from "./permission-guard"
import { blockPluginRuntimeAccount, clearPluginRuntimeAccount } from "./account-runtime-gate"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { clearPermissionRequests } from "./permission-requests"
import { declineProcessApprovals } from "@/lib/plugin/persistent-processes/approval"
import { clearProcessUses } from "@/lib/plugin/persistent-processes/conversations"
import { declineEndpointRequests } from "@/lib/plugin/endpoints/request"
import { forgetDiscoveryLeases } from "@/lib/plugin/discovery/client"
import { resetDiscovery } from "@/lib/plugin/discovery/coordinator"
import { clearPersistentProcesses } from "@/lib/plugin/persistent-processes/store"

interface PluginAccountTeardownDependencies {
  block: (localAccountId: string) => void
  rejectPendingConsent: () => void
  rejectPendingPermissions: () => void
  settleBoot: () => Promise<void>
  runtimePluginIds: () => string[]
  unload: (pluginId: string) => Promise<void>
  clearConsent: () => void
  clearPermissionGuard: () => void
  clearApiPermissions: () => void
  disposeManager: () => void
  clearAccount: () => void
}

function defaultDependencies(): PluginAccountTeardownDependencies {
  return {
    block: blockPluginRuntimeAccount,
    rejectPendingConsent: () => getPluginConsentBroker().rejectAllPending(),
    rejectPendingPermissions: () => {
      clearPermissionRequests()
      declineProcessApprovals()
      declineEndpointRequests()
    },
    settleBoot: settlePluginManagerBoot,
    runtimePluginIds: () =>
      Object.values(usePluginStore.getState().plugins)
        .filter((plugin) => !["discovered", "installed"].includes(plugin.status))
        .map((plugin) => plugin.manifest.id),
    unload: async (pluginId) => getPluginManager().unloadPlugin(pluginId),
    clearConsent: resetPluginConsentBroker,
    clearPermissionGuard: resetPermissionGuard,
    clearApiPermissions: clearAllPluginApiPermissions,
    disposeManager: disposePluginManager,
    clearAccount: () => {
      clearProcessUses()
      clearPersistentProcesses()
      resetDiscovery()
      forgetDiscoveryLeases()
      clearPluginRuntimeAccount()
    },
  }
}

/**
 * Stop every plugin capability before an account database or identity changes.
 * Cleanup caches even when one runtime refuses to unload; the aggregate error
 * keeps a profile switch fail-closed while account lock can still complete.
 *
 * A boot still running is settled first (with the account already blocked, it
 * starts nothing new), so the plugins it started are unloaded here and the
 * manager is disposed before the lock resolves. Disposing mid-boot was refused
 * and left the teardown pending forever, refusing the next same-account boot.
 */
export async function teardownPluginAccountRuntime(
  localAccountId: string,
  overrides: Partial<PluginAccountTeardownDependencies> = {}
): Promise<void> {
  const deps = { ...defaultDependencies(), ...overrides }
  deps.block(localAccountId)
  deps.rejectPendingPermissions()
  deps.rejectPendingConsent()
  const failures: unknown[] = []
  try {
    await deps.settleBoot()
  } catch (error) {
    failures.push(error)
  }
  for (const pluginId of deps.runtimePluginIds()) {
    try {
      await deps.unload(pluginId)
    } catch (error) {
      failures.push(error)
    }
  }
  deps.clearConsent()
  deps.clearPermissionGuard()
  deps.clearApiPermissions()
  if (typeof activeDatabaseName === "function") {
    closeAllPluginDbsForMain(activeDatabaseName())
  }
  try {
    deps.disposeManager()
  } catch (error) {
    failures.push(error)
  }
  deps.clearAccount()
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) {
    throw new AggregateError(failures, "Plugin account runtime teardown was incomplete.")
  }
}
