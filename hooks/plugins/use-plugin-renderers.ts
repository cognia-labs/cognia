"use client"

/**
 * The plugin renderer one chat part resolves to, live.
 *
 * Each hook subscribes to its own key, so a memoised row that is already on
 * screen picks a renderer up or lets it go when a plugin is enabled, disabled
 * or taken over, and no other row renders again. The entry is the same object
 * until the key resolves to something else.
 */

import { useCallback, useSyncExternalStore } from "react"

import {
  getMessagePartRenderer,
  subscribeToMessagePartRenderer,
  type MessagePartRendererEntry,
} from "@/lib/plugin/api/message-part-renderers"
import {
  getToolResultRenderer,
  subscribeToToolResultRenderer,
  type ToolResultRendererEntry,
} from "@/lib/plugin/api/tool-result-renderers"

const neverChanges = () => () => {}

function useRendererEntry<Entry>(
  key: string | null | undefined,
  subscribeTo: (key: string, listener: () => void) => () => void,
  get: (key: string) => Entry | undefined
): Entry | undefined {
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeTo(key, listener) : neverChanges()),
    [key, subscribeTo]
  )
  const getSnapshot = () => (key ? get(key) : undefined)
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** The plugin renderer for a `part.type`. Pass null for a part the host draws itself. */
export function useMessagePartRenderer(
  partType: string | null | undefined
): MessagePartRendererEntry | undefined {
  return useRendererEntry(partType, subscribeToMessagePartRenderer, getMessagePartRenderer)
}

/** The plugin card for a tool, by raw or normalized name. Pass null where there is no tool. */
export function useToolResultRenderer(
  toolName: string | null | undefined
): ToolResultRendererEntry | undefined {
  return useRendererEntry(toolName, subscribeToToolResultRenderer, getToolResultRenderer)
}
