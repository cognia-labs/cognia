/** UI queries share the host's provider registry across plugin load and unload. */
import { getRuntimeBrand } from "@/lib/plugin/registries/runtime-brand-registry"

export * from "@/lib/plugin/registries/runtime-brand-registry"

export function hasRuntimeBrand(id: string): boolean {
  const entry = getRuntimeBrand(id)
  if (!entry) return false
  return Boolean(
    (entry.icon && entry.icon.kind !== "fallback") ||
    (entry.iconDark && entry.iconDark.kind !== "fallback")
  )
}

export function getRuntimeBrandColor(id: string): string | undefined {
  return getRuntimeBrand(id)?.brandColor
}
