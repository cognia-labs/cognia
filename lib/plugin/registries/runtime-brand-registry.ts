/**
 * Host-side runtime brand asset registry for plugin-contributed providers,
 * auth surfaces, and integrations.
 *
 * Kept strictly in the host (`lib/plugin/registries/`) rather than inside `@cognia/brand-assets`,
 * because `@cognia/provider-types` bundles `@cognia/brand-assets` via `noExternal`,
 * which would split any mutable state across separate package singletons.
 */

import { createOverlayRegistry } from "@/lib/plugin/registries/createOverlayRegistry"
import { clearPluginIconDataUrlCache } from "@/lib/plugin/bridge/plugin-file-path"
import type { PluginResolvedIcon } from "@cognia/plugin-contract/types/plugin/index"

export interface RuntimeBrandEntry {
  id: string
  pluginId: string
  icon?: PluginResolvedIcon
  iconDark?: PluginResolvedIcon
  brandColor?: string
}

const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"])

function isReservedBrandId(id: string): boolean {
  const raw = id.trim().toLowerCase()
  return !raw || RESERVED_KEYS.has(raw) || RESERVED_KEYS.has(normalizeRuntimeBrandId(id))
}

export function normalizeRuntimeBrandId(id: string): string {
  return id.trim().toLowerCase().replaceAll("_", "-").replaceAll(" ", "-")
}

const registry = createOverlayRegistry<RuntimeBrandEntry>({
  name: "runtime-brand",
  conflictPolicy: "first-wins-cross-plugin",
})

export function subscribeRuntimeBrands(listener: () => void): () => void {
  return registry.subscribe(listener)
}

export function getRuntimeBrandsVersion(): number {
  return registry.getRevision()
}

export function registerRuntimeBrand(
  entry: Omit<RuntimeBrandEntry, "id"> & { id: string }
): boolean {
  if (isReservedBrandId(entry.id)) return false
  const normalized = normalizeRuntimeBrandId(entry.id)
  if (!entry.icon && !entry.iconDark && !entry.brandColor) return false

  const stored: RuntimeBrandEntry = {
    ...entry,
    id: normalized,
  }
  const before = registry.getRevision()
  registry.register(normalized, stored, { pluginId: entry.pluginId })
  return registry.getRevision() !== before
}

export function unregisterRuntimeBrand(id: string): boolean {
  if (isReservedBrandId(id)) return false
  return registry.unregisterById(normalizeRuntimeBrandId(id))
}

export function unregisterRuntimeBrandsByPlugin(pluginId: string): number {
  clearPluginIconDataUrlCache(pluginId)
  return registry.unregisterByPlugin(pluginId)
}

export function getRuntimeBrand(id: string): RuntimeBrandEntry | undefined {
  if (isReservedBrandId(id)) return undefined
  return registry.get(normalizeRuntimeBrandId(id))
}

/** Test-only reset helper. */
export function __resetRuntimeBrandsForTesting(): void {
  clearPluginIconDataUrlCache()
  registry.__resetForTesting()
}
