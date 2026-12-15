import { registerSecurityScanRunController } from "@/lib/execution/control-handlers"
import { syncSecurityScanExecutionRun } from "@/lib/execution/security-scan-bridge"
import type { PluginSecurityScansAPI } from "@cognia/plugin-contract/lib/plugin/api/security-scans-api"
export type { PluginSecurityScansAPI } from "@cognia/plugin-contract/lib/plugin/api/security-scans-api"

const runOwners = new Map<string, string>()
const controllerOwners = new Map<string, string>()

/** Test-only reset for security scan ownership tracking. */
export function __resetSecurityScanOwnershipForTesting(): void {
  runOwners.clear()
  controllerOwners.clear()
}

export function createSecurityScansAPI(pluginId: string): PluginSecurityScansAPI {
  return {
    syncExecutionRun: async (record) => {
      const owner = runOwners.get(record.runId)
      if (owner && owner !== pluginId) {
        throw new Error(
          `Plugin "${pluginId}" cannot sync security scan run "${record.runId}" owned by "${owner}"`
        )
      }
      runOwners.set(record.runId, pluginId)
      await syncSecurityScanExecutionRun(record)
    },
    registerRunController: (runId, controller) => {
      const owner = controllerOwners.get(runId)
      if (owner && owner !== pluginId) {
        throw new Error(
          `Plugin "${pluginId}" cannot control security scan run "${runId}" owned by "${owner}"`
        )
      }
      controllerOwners.set(runId, pluginId)
      const dispose = registerSecurityScanRunController(runId, controller)
      return () => {
        if (controllerOwners.get(runId) === pluginId) {
          controllerOwners.delete(runId)
        }
        dispose()
      }
    },
  }
}
