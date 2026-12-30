import { clearAllPluginApiPermissions } from "@/lib/plugin/api/permission-api"
import { activeDatabaseName } from "@/lib/db/schema"
import { invalidateBootCapability } from "@/lib/boot/capabilities"
import { closeAllPluginDbsForMain } from "@/lib/plugin/dexie/plugin-db-manager"
import {
  disposePluginManager,
  getPluginManager,
  settlePluginManagerBoot,
  pluginRuntimeUnloadOrder,
} from "@/lib/plugin/core/manager"
import { getPluginConsentBroker, resetPluginConsentBroker } from "./consent-broker"
import { resetPermissionGuard } from "./permission-guard"
import {
  activatePluginRuntimeAccount,
  blockPluginRuntimeAccount,
  clearPluginRuntimeAccount,
  getPluginRuntimeAccountId,
  getPluginRuntimeAccountRevision,
} from "./account-runtime-gate"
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
  disposeManager: () => void | Promise<void>
  clearAccount: () => void
}

function clearTargetState(): void {
  clearProcessUses()
  clearPersistentProcesses()
  resetDiscovery()
  forgetDiscoveryLeases()
}

export async function teardownPluginTargetRuntime(localAccountId: string): Promise<void> {
  const unlocked = getPluginRuntimeAccountId() === localAccountId
  let blockedRevision = 0
  await teardownPluginAccountRuntime(localAccountId, {
    block: () => {
      blockPluginRuntimeAccount(localAccountId)
      blockedRevision = getPluginRuntimeAccountRevision()
    },
    clearAccount: clearTargetState,
  })
  if (unlocked && blockedRevision === getPluginRuntimeAccountRevision()) {
    activatePluginRuntimeAccount(localAccountId)
  }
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
    runtimePluginIds: pluginRuntimeUnloadOrder,
    unload: (pluginId) => getPluginManager().unloadPlugin(pluginId, { temporary: true }),
    clearConsent: resetPluginConsentBroker,
    clearPermissionGuard: resetPermissionGuard,
    clearApiPermissions: clearAllPluginApiPermissions,
    disposeManager: () => disposePluginManager({ closingAccount: true }),
    clearAccount: () => {
      clearTargetState()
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
  invalidateBootCapability("plugin-runtime")
  if (typeof window !== "undefined") window.__cogniaPluginRuntimeReady = false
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
    await deps.disposeManager()
  } catch (error) {
    failures.push(error)
  }
  deps.clearAccount()
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) {
    throw new AggregateError(failures, "Plugin account runtime teardown was incomplete.")
  }
}
