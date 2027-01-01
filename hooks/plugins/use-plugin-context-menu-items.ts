"use client"

/**
 * Live view of the plugin-contributed context-menu items a menu shows, plus
 * the click dispatcher. Both read the registry's one answer to whether an item
 * applies, so a menu that was drawn earlier cannot run an item it would no
 * longer show.
 *
 * `firePluginContextMenuItem` dispatches the `plugin-context-menu:<id>`
 * CustomEvent rather than calling `onClick` directly — that's the contract
 * `ctx.contextMenu.register` listeners were written against
 * (lib/plugin/core/context.ts), and it keeps a future Rust-driven menu
 * renderer wire-compatible.
 */

import { useCallback, useSyncExternalStore } from "react"
import type { ContextMenuClickContext, ContextMenuContext } from "@cognia/plugin-contract/types/plugin/index"
import {
  getApplicableContextMenuItem,
  listContextMenuItemsForZone,
  subscribeContextMenuItems,
  type PluginContextMenuEntry,
} from "@/lib/plugin/context-menu/registry"

export function usePluginContextMenuItems(
  zone: ContextMenuContext
): readonly PluginContextMenuEntry[] {
  const getSnapshot = useCallback(() => listContextMenuItemsForZone(zone), [zone])
  return useSyncExternalStore(subscribeContextMenuItems, getSnapshot, getSnapshot)
}

/** Resolve the (possibly functional) disabled flag for a click context. */
export function isContextMenuItemDisabled(
  entry: PluginContextMenuEntry,
  context: ContextMenuClickContext
): boolean {
  const disabled = entry.item.disabled
  if (typeof disabled === "function") {
    try {
      return disabled(context)
    } catch {
      return true
    }
  }
  return disabled ?? false
}

/**
 * Dispatch a plugin context-menu click. Does nothing when the item, as it is
 * registered now, is gone, does not apply to the clicked zone any more or is
 * disabled for this context.
 */
export function firePluginContextMenuItem(
  entry: PluginContextMenuEntry,
  context: ContextMenuClickContext
): void {
  if (typeof window === "undefined") return
  const current = getApplicableContextMenuItem(entry.id, context.target)
  if (!current || isContextMenuItemDisabled(current, context)) return
  window.dispatchEvent(
    new CustomEvent<ContextMenuClickContext>(`plugin-context-menu:${entry.id}`, {
      detail: context,
    })
  )
}
