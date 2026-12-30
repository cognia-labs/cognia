/**
 * What is installed for one runtime on this host, and what Cognia knows about
 * that version.
 *
 * Cognia reads this and never changes it. The user installs a `system` runtime
 * with their own tools (`install` in the catalog says how), and a `managed`
 * one has an installer of its own.
 */

import {
  ExternalAgentLifecycleError,
  type ExternalAgentRuntimeCatalogEntry,
  type ExternalAgentVersionAssessment,
} from "@cognia/agent-contracts/external-agent-lifecycle"

import type { RuntimeCatalog } from "./catalog"
import { assessRuntimeVersion, type RuntimeProbeObservation } from "./runtime-version"
import type { LifecycleRuntimeHost } from "./service"

/** What a runtime's own installer says about its installation on this device. */
export type ManagedInstallState =
  { state: "absent" } | { state: "damaged"; version?: string } | { state: "ready"; version: string }

export interface RuntimeHostDependencies {
  catalog: RuntimeCatalog
  /**
   * Run a catalog version probe against whatever is installed.
   *
   * Absent output means "not found", which is a verdict rather than an error;
   * `null` means the question could not be asked.
   */
  probeVersion(
    entry: ExternalAgentRuntimeCatalogEntry
  ): Promise<Omit<RuntimeProbeObservation, "parser" | "checkedAt"> | null>
  /**
   * The installers of managed runtimes, by runtime id.
   *
   * Such an installer keeps its own record and puts no program on the PATH, so
   * a version probe would call an installed runtime missing.
   */
  managedInstalls?: Readonly<Record<string, () => Promise<ManagedInstallState>>>
  now(): Date
}

function assessManagedInstall(
  installed: ManagedInstallState
): Pick<ExternalAgentVersionAssessment, "verdict" | "blockingCode" | "detectedVersion"> {
  switch (installed.state) {
    case "absent":
      return { verdict: "missing", blockingCode: "runtime_missing" }
    case "damaged":
      return {
        verdict: "unsupported",
        blockingCode: "integrity_failed",
        detectedVersion: installed.version,
      }
    case "ready":
      return { verdict: "certified", detectedVersion: installed.version }
  }
}

export function createRuntimeHost(deps: RuntimeHostDependencies): LifecycleRuntimeHost {
  return {
    async inspect(runtimeId) {
      const entry = deps.catalog.findRuntimeById(runtimeId)
      if (!entry) {
        throw new ExternalAgentLifecycleError("runtime_missing", `unknown runtime: ${runtimeId}`, {
          runtimeId,
        })
      }
      const checkedAt = deps.now().toISOString()
      const notChecked: ExternalAgentVersionAssessment = {
        runtimeId,
        verdict: "not-checked",
        checkedAt,
      }

      const managedInstall = deps.managedInstalls?.[runtimeId]
      if (managedInstall) {
        const installed = await managedInstall().catch(() => null)
        return installed ? { runtimeId, checkedAt, ...assessManagedInstall(installed) } : notChecked
      }

      // A remote runtime has nothing on this device to read a version from.
      if (!entry.versionProbe) return notChecked

      const observation = await deps.probeVersion(entry)
      if (!observation) return notChecked
      return assessRuntimeVersion(
        {
          runtimeId,
          supportedRange: entry.supportedRange,
          certifiedVersions: entry.certifiedVersions,
        },
        { ...observation, parser: entry.versionProbe.parser, checkedAt }
      )
    },
  }
}
