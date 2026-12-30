/**
 * In-memory catalog of plugin-registered external services and capabilities.
 *
 * Stores service definitions and provider capability descriptors indexed by
 * plugin, service, and provider identity, and notifies subscribers on updates.
 */

import type { ExternalCapability } from "@cognia/plugin-contract/types/external-service"
import type { PluginServiceDef } from "@cognia/plugin-contract/types/plugin/plugin-service"

/** Service definition paired with the plugin that registered it. */
export interface RegisteredExternalService {
  pluginId: string
  definition: PluginServiceDef
}

interface CapabilityFilter {
  pluginId?: string
  serviceId?: string
  providerId?: string
  surface?: ExternalCapability["surfaces"][number]
  operationId?: string
}

const services = new Map<string, RegisteredExternalService>()
const capabilities = new Map<string, ExternalCapability>()
const listeners = new Set<() => void>()
let revision = 0

function serviceKey(pluginId: string, serviceId: string): string {
  return `${pluginId}:${serviceId}`
}

function capabilityKey(capability: ExternalCapability): string {
  return `${capability.pluginId}:${capability.serviceId}:${capability.providerId}:${capability.capabilityId}`
}

function emitChange(): void {
  revision += 1
  for (const listener of listeners) listener()
}

/** Register one or more external service definitions for a plugin, rejecting duplicate providers. */
export function registerExternalServices(pluginId: string, definitions: PluginServiceDef[]): void {
  for (const definition of definitions) {
    const providerIds = new Set<string>()
    for (const provider of definition.providers) {
      if (providerIds.has(provider.id)) {
        throw new Error(
          `External service "${definition.id}" has duplicate provider "${provider.id}"`
        )
      }
      providerIds.add(provider.id)
    }
    services.set(serviceKey(pluginId, definition.id), { pluginId, definition })
  }
  if (definitions.length > 0) emitChange()
}

/** Register capability descriptors under an existing plugin service and provider. */
export function registerExternalCapabilities(
  pluginId: string,
  serviceId: string,
  providerId: string,
  entries: ExternalCapability[],
  mode: "merge" | "replace" = "merge"
): void {
  const service = services.get(serviceKey(pluginId, serviceId))
  if (!service) throw new Error(`External service "${pluginId}:${serviceId}" is not registered`)
  if (!service.definition.providers.some((provider) => provider.id === providerId)) {
    throw new Error(`External service "${serviceId}" has no provider "${providerId}"`)
  }
  for (const entry of entries) {
    if (
      entry.pluginId !== pluginId ||
      entry.serviceId !== serviceId ||
      entry.providerId !== providerId
    ) {
      throw new Error("External capability identity does not match its registration scope")
    }
  }
  let removed = false
  if (mode === "replace") {
    for (const [key, existing] of capabilities) {
      if (
        existing.pluginId === pluginId &&
        existing.serviceId === serviceId &&
        existing.providerId === providerId
      ) {
        capabilities.delete(key)
        removed = true
      }
    }
  }
  for (const entry of entries) capabilities.set(capabilityKey(entry), entry)
  if (removed || entries.length > 0) emitChange()
}

/** Look up a registered external service by owning plugin ID and service ID. */
export function getExternalService(
  pluginId: string,
  serviceId: string
): RegisteredExternalService | undefined {
  return services.get(serviceKey(pluginId, serviceId))
}

/** List all registered external services, optionally filtered to one plugin. */
export function listExternalServices(pluginId?: string): RegisteredExternalService[] {
  return [...services.values()].filter((service) => !pluginId || service.pluginId === pluginId)
}

/** Return registered external capabilities matching the supplied filter fields. */
export function listExternalCapabilities(filter: CapabilityFilter = {}): ExternalCapability[] {
  return [...capabilities.values()].filter(
    (entry) =>
      (!filter.pluginId || entry.pluginId === filter.pluginId) &&
      (!filter.serviceId || entry.serviceId === filter.serviceId) &&
      (!filter.providerId || entry.providerId === filter.providerId) &&
      (!filter.surface || entry.surfaces.includes(filter.surface)) &&
      (!filter.operationId || entry.operationId === filter.operationId)
  )
}

/** Remove all external services and capabilities owned by `pluginId` and return the service count removed. */
export function unregisterExternalServicesByPlugin(pluginId: string): number {
  let removed = 0
  for (const [key, service] of services) {
    if (service.pluginId !== pluginId) continue
    services.delete(key)
    removed += 1
  }
  for (const [key, capability] of capabilities) {
    if (capability.pluginId === pluginId) capabilities.delete(key)
  }
  if (removed > 0) emitChange()
  return removed
}

/** Return the monotonically increasing catalog revision counter for reactive snapshots. */
export function getExternalServiceCatalogRevision(): number {
  return revision
}

/** Subscribe to catalog registration and unregistration changes; returns an unsubscribe callback. */
export function subscribeExternalServiceCatalog(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Clear all registered services, capabilities, listeners, and revision state in unit tests. */
export function __resetExternalServiceCatalogForTesting(): void {
  services.clear()
  capabilities.clear()
  listeners.clear()
  revision = 0
}
