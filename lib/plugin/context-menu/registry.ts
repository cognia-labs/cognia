/**
 * Renderer-side registry of plugin-contributed context-menu items — the
 * missing consumer half of `ctx.contextMenu.register(...)`.
 *
 * The Rust `plugin_context_menu_register` command only persists the
 * registration intent ("the renderer renders the actual menu" —
 * src-tauri/src/plugin_api/context_menu.rs). Until now nothing rendered
 * those items: registration was write-only. This registry mirrors the tray
 * registry pattern (`lib/tray/registry.ts`) so UI surfaces can read items
 * per zone via `usePluginContextMenuItems(zone)` and the plugin manager
 * can bulk-remove a plugin's items on disable.
 *
 * Zone model: `ContextMenuItem.when` is already typed as
 * `ContextMenuContext | ContextMenuContext[]` — "which zones does this
 * item target". `undefined` targets every zone.
 */

import {
  evaluateContextWhen,
  getContextKeySnapshot,
  subscribeContextKeys,
} from "@/lib/plugin/context-keys/context-key-store"
import { createOwnedRegistry } from "@/lib/plugin/registries/owned-registry"
import type {
  ContextMenuContext,
  ContextMenuItem,
} from "@cognia/plugin-contract/types/plugin/index"

export interface PluginContextMenuEntry {
  /** Namespaced id: `<pluginId>:<localId>` (matches the CustomEvent name). */
  id: string
  pluginId: string
  item: ContextMenuItem
}

const items = createOwnedRegistry<PluginContextMenuEntry>("context-menu")

interface ZoneView {
  revision: number
  contextKeys: unknown
  entries: readonly PluginContextMenuEntry[]
}
const zoneViews = new Map<ContextMenuContext, ZoneView>()

/** Returns a disposer that ends this registration and no other one of the same id. */
export function registerContextMenuItem(entry: PluginContextMenuEntry): () => void {
  if (!entry.id) throw new Error("registerContextMenuItem: id is required")
  if (!entry.pluginId) throw new Error("registerContextMenuItem: pluginId is required")
  return items.register(entry.pluginId, entry.id, entry)
}

/** The item as it is registered now. */
export function getContextMenuItem(id: string): PluginContextMenuEntry | undefined {
  return items.get(id)
}

/** Remove every item of `pluginId` (plugin disable/unload). */
export function unregisterContextMenuItemsByPlugin(pluginId: string): void {
  items.removeByPlugin(pluginId)
}

function targetsZone(item: ContextMenuItem, zone: ContextMenuContext): boolean {
  if (!item.when) return true
  return Array.isArray(item.when) ? item.when.includes(zone) : item.when === zone
}

/** Whether the item belongs in a menu of `zone` right now. */
function applies({ item }: PluginContextMenuEntry, zone: ContextMenuContext): boolean {
  return targetsZone(item, zone) && evaluateContextWhen(item.whenExpr)
}

/**
 * The items a menu of `zone` shows right now: those that target it and whose
 * `whenExpr` holds, in registration order. The same array until that changes,
 * so it is a `useSyncExternalStore` snapshot.
 */
export function listContextMenuItemsForZone(
  zone: ContextMenuContext
): readonly PluginContextMenuEntry[] {
  const revision = items.getRevision()
  const contextKeys = getContextKeySnapshot()
  const view = zoneViews.get(zone)
  if (view && view.revision === revision && view.contextKeys === contextKeys) return view.entries
  const entries = items.list().filter((entry) => applies(entry, zone))
  const same =
    view?.entries.length === entries.length &&
    entries.every((entry, index) => entry === view.entries[index])
  const next = { revision, contextKeys, entries: same ? view!.entries : entries }
  zoneViews.set(zone, next)
  return next.entries
}

/**
 * The item as it is registered now, if a menu of `zone` would still show it.
 * For a click: the menu may have been drawn before the item changed.
 */
export function getApplicableContextMenuItem(
  id: string,
  zone: ContextMenuContext
): PluginContextMenuEntry | undefined {
  const entry = items.get(id)
  return entry && applies(entry, zone) ? entry : undefined
}

/** Hear that `listContextMenuItemsForZone` may answer differently for some zone. */
export function subscribeContextMenuItems(fn: () => void): () => void {
  const offItems = items.subscribe(fn)
  const offContextKeys = subscribeContextKeys(fn)
  return () => {
    offItems()
    offContextKeys()
  }
}

/** Test-only escape hatch. */
export function __resetContextMenuRegistryForTesting(): void {
  items.clear()
  zoneViews.clear()
}
