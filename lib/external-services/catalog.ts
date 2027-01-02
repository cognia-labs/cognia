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

/** Registrations by plugin, then service, so that a lookup reads only what it names. */
const services = new Map<string, Map<string, RegisteredExternalService>>()
/** Capabilities by plugin, service and provider, then capability. */
const capabilities = new Map<string, Map<string, Map<string, Map<string, ExternalCapability>>>>()
const listeners = new Set<() => void>()
let revision = 0

/** The entry named `key`, or every entry when nothing is named. */
function pick<T>(from: Map<string, T> | undefined, key: string | undefined): Iterable<T> {
  if (!from) return []
  if (key === undefined || key === "") return from.values()
  const found = from.get(key)
  return found === undefined ? [] : [found]
}

function child<K, V>(parent: Map<string, Map<K, V>>, key: string): Map<K, V> {
  const found = parent.get(key) ?? new Map<K, V>()
  parent.set(key, found)
  return found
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
    child(services, pluginId).set(definition.id, { pluginId, definition })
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
  const service = getExternalService(pluginId, serviceId)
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
  const registered = child(child(child(capabilities, pluginId), serviceId), providerId)
  const removed = mode === "replace" && registered.size > 0
  if (removed) registered.clear()
  for (const entry of entries) registered.set(entry.capabilityId, entry)
  if (removed || entries.length > 0) emitChange()
}

/** Look up a registered external service by owning plugin ID and service ID. */
export function getExternalService(
  pluginId: string,
  serviceId: string
): RegisteredExternalService | undefined {
  return services.get(pluginId)?.get(serviceId)
}

/** List all registered external services, optionally filtered to one plugin. */
export function listExternalServices(pluginId?: string): RegisteredExternalService[] {
  return [...pick(services, pluginId)].flatMap((owned) => [...owned.values()])
}

/** Return registered external capabilities matching the supplied filter fields. */
export function listExternalCapabilities(filter: CapabilityFilter = {}): ExternalCapability[] {
  const matches: ExternalCapability[] = []
  for (const byService of pick(capabilities, filter.pluginId))
    for (const byProvider of pick(byService, filter.serviceId))
      for (const entries of pick(byProvider, filter.providerId))
        for (const entry of entries.values())
          if (
            (!filter.surface || entry.surfaces.includes(filter.surface)) &&
            (!filter.operationId || entry.operationId === filter.operationId)
          )
            matches.push(entry)
  return matches
}

/** One capability of a provider, by its id. */
export function getExternalCapability(
  identity: Pick<ExternalCapability, "pluginId" | "serviceId" | "providerId" | "capabilityId">
): ExternalCapability | undefined {
  return capabilities
    .get(identity.pluginId)
    ?.get(identity.serviceId)
    ?.get(identity.providerId)
    ?.get(identity.capabilityId)
}

/** Remove all external services and capabilities owned by `pluginId` and return the service count removed. */
export function unregisterExternalServicesByPlugin(pluginId: string): number {
  const removed = services.get(pluginId)?.size ?? 0
  services.delete(pluginId)
  capabilities.delete(pluginId)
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
