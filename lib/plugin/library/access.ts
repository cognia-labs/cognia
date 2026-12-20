import type {
  Plugin,
  PluginManifest,
  PluginPermission,
} from "@cognia/plugin-contract/types/plugin/index"
import { usePluginStore } from "@/stores/plugin-runtime"
import { satisfiesConstraint } from "../package/dependency-resolver"
import type { PluginRealmContext } from "../core/realm"
import { pluginServiceRegistry, type PluginServiceRegistry } from "../core/service-registry"
import { pluginRuntimeAccountAvailable } from "../security/account-runtime-gate"
import { getPermissionGuard } from "../security/permission-guard"
import { getPluginConsentBroker } from "../security/consent-broker"

export class PluginLibraryError extends Error {
  constructor(
    readonly code: "dependency" | "unavailable" | "runtime" | "consent" | "disposed" | "contract",
    message: string
  ) {
    super(message)
    this.name = "PluginLibraryError"
  }
}

export interface LibraryAccessOptions {
  /**
   * When true, `manifest.optionalDependencies[providerId]` also authorizes access
   * (used by `tryCall` / `tryImportModule`). Direct `importModule` and `ipc.call`
   * remain strictly gated on required `manifest.dependencies` (ADR-0226).
   */
  allowOptional?: boolean
  /**
   * Service-interface access: authorizes access when the caller declares
   * `requiresServices[serviceId]` or `optionalServices[serviceId]` and `providerId`
   * is the active provider of `serviceId` satisfying the declared semver range.
   */
  serviceId?: string
  serviceRegistry?: PluginServiceRegistry
  serviceRealm?: PluginRealmContext
}

export function supportsPluginLibraries(manifest: PluginManifest): boolean {
  return (
    ["frontend", "hybrid", "python"].includes(manifest.type) &&
    !manifest.engines?.node &&
    manifest.runtimeCompatibility?.tauri?.entrypoint !== "node"
  )
}

function readDeclaredRange(
  record: Record<string, string> | undefined,
  key: string
): string | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined
}

export function declaredServiceRange(
  manifest: PluginManifest,
  serviceId: string
): string | undefined {
  return (
    readDeclaredRange(manifest.requiresServices, serviceId) ??
    readDeclaredRange(manifest.optionalServices, serviceId)
  )
}

/**
 * Resolve the active provider plugin for a declared required or optional service.
 * Returns `undefined` when the service is currently unavailable and `allowMissing` is true.
 */
export function resolveLibraryServiceProvider(
  callerId: string,
  serviceId: string,
  options: {
    serviceRegistry?: PluginServiceRegistry
    serviceRealm?: PluginRealmContext
    allowMissing?: boolean
  } = {}
): { providerId: string; serviceVersion: string } | undefined {
  const { plugins } = usePluginStore.getState()
  const caller = plugins[callerId]
  if (!pluginRuntimeAccountAvailable() || !caller) {
    if (options.allowMissing) return undefined
    throw new PluginLibraryError("unavailable", "Calling plugin is unavailable")
  }
  const range = declaredServiceRange(caller.manifest, serviceId)
  if (!range) {
    throw new PluginLibraryError(
      "dependency",
      `Plugin ${callerId} has not declared service requirement "${serviceId}"`
    )
  }
  const registry = options.serviceRegistry ?? pluginServiceRegistry
  const record = registry.getProvider(serviceId, options.serviceRealm, range)
  if (!record || record.hostProviderId) {
    if (options.allowMissing) return undefined
    throw new PluginLibraryError(
      "unavailable",
      `No compatible plugin provider is currently active for service "${serviceId}"`
    )
  }
  return { providerId: record.providerPluginId, serviceVersion: record.version }
}

/** Eligibility is host-owned and never inferred from an author's caller list. */
export function assertLibraryAccess(
  callerId: string,
  providerId: string,
  options: LibraryAccessOptions = {}
): { caller: Plugin; provider: Plugin } {
  const { plugins } = usePluginStore.getState()
  const caller = plugins[callerId]
  const provider = plugins[providerId]
  if (!pluginRuntimeAccountAvailable() || !caller || !provider?.manifest.library) {
    throw new PluginLibraryError("unavailable", "Library or calling plugin is unavailable")
  }
  if (!supportsPluginLibraries(caller.manifest) || !supportsPluginLibraries(provider.manifest)) {
    throw new PluginLibraryError("runtime", "This runtime does not support library plugins")
  }
  if (!["loaded", "enabled", "suspended"].includes(provider.status) || caller.status === "error") {
    throw new PluginLibraryError("unavailable", `Library ${providerId} is not active`)
  }
  if (callerId !== providerId) {
    if (options.serviceId) {
      const range = declaredServiceRange(caller.manifest, options.serviceId)
      const registry = options.serviceRegistry ?? pluginServiceRegistry
      const record = range
        ? registry.getProvider(options.serviceId, options.serviceRealm, range)
        : undefined
      if (
        !range ||
        !record ||
        record.hostProviderId ||
        record.providerPluginId !== providerId ||
        !satisfiesConstraint(record.version, range)
      ) {
        throw new PluginLibraryError(
          "dependency",
          `Compatible service provider ${providerId} for "${options.serviceId}" is missing`
        )
      }
    } else {
      const requiredRange = readDeclaredRange(caller.manifest.dependencies, providerId)
      const optionalRange = options.allowOptional
        ? readDeclaredRange(caller.manifest.optionalDependencies, providerId)
        : undefined
      const range = requiredRange ?? optionalRange
      if (!range || !satisfiesConstraint(provider.manifest.version, range)) {
        throw new PluginLibraryError(
          "dependency",
          options.allowOptional
            ? `Compatible required or optional dependency ${providerId} is missing`
            : `Compatible required dependency ${providerId} is missing`
        )
      }
    }
  }
  return { caller, provider }
}

/** Permission checks before and after consent do not grant either principal anything. */
export async function authorizeLibraryAccess(
  callerId: string,
  providerId: string,
  requiredPermissions: PluginPermission[],
  operation: string,
  options: LibraryAccessOptions = {}
): Promise<() => void> {
  const initial = assertLibraryAccess(callerId, providerId, options)
  const callerManifest = initial.caller.manifest
  const providerManifest = initial.provider.manifest
  const guard = getPermissionGuard()
  const principals = [...new Set([callerId, providerId])]
  const permissions = [...new Set(requiredPermissions)]
  const context = `library:${providerId}:${operation}:caller:${callerId}`
  const recheck = () => {
    const current = assertLibraryAccess(callerId, providerId, options)
    if (
      current.caller.manifest !== callerManifest ||
      current.provider.manifest !== providerManifest
    ) {
      throw new PluginLibraryError("disposed", "Library or caller changed during the operation")
    }
    guard.require(callerId, "ipc:call", context)
    for (const principal of principals) {
      for (const permission of permissions) guard.require(principal, permission, context)
    }
  }
  recheck()
  for (const principal of principals) {
    for (const permission of permissions) {
      if (guard.getTier(principal, permission) !== "confirm") continue
      if (typeof window === "undefined") {
        throw new PluginLibraryError(
          "consent",
          "Interactive library consent is unavailable on this host"
        )
      }
      const allowed = await guard.checkWithConsent(
        principal,
        permission,
        getPluginConsentBroker(),
        {
          reason: context,
          context,
        }
      )
      recheck()
      if (!allowed) throw new PluginLibraryError("consent", "Library permission consent was denied")
    }
  }
  recheck()
  return recheck
}
