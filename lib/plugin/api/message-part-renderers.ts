/**
 * Plugin Message Part Renderer Registry.
 *
 * Maps `part.type` to the plugin component that draws it. Kept separate from
 * the per-plugin `createMessagePartAPI` factory so the registry has a single
 * module identity. Who owns a registration, and which one a type resolves to,
 * is `createOwnedRegistry`'s contract, shared with `tool-result-renderers.ts`.
 *
 * A component reads it through `useMessagePartRenderer(partType)`.
 */

import type React from "react"
import {
  createOwnedRegistry,
  type DeclaredRegistration,
} from "@/lib/plugin/registries/owned-registry"
import type {
  MessagePartRendererEntry,
  MessagePartRendererProps,
} from "@cognia/plugin-contract/lib/plugin/api/message-part-renderers"
export type {
  MessagePartRendererEntry,
  MessagePartRendererProps,
} from "@cognia/plugin-contract/lib/plugin/api/message-part-renderers"

const registry = createOwnedRegistry<MessagePartRendererEntry>("message-part-renderers")

/** Register a renderer at runtime. The returned callback ends this registration only. */
export function registerMessagePartRenderer(
  pluginId: string,
  type: string,
  component: React.ComponentType<MessagePartRendererProps>
): () => void {
  return registry.register(pluginId, type, { pluginId, type, component })
}

/** Put the renderers in the plugin's manifest in place of the ones it declared before. */
export function declareMessagePartRenderers(
  pluginId: string,
  renderers: ReadonlyArray<Pick<MessagePartRendererEntry, "type" | "component">>
): DeclaredRegistration[] {
  return registry.declare(
    pluginId,
    renderers.map(({ type, component }) => ({ key: type, value: { pluginId, type, component } }))
  )
}

/** The renderer a part type resolves to. The same object until that changes. */
export function getMessagePartRenderer(type: string): MessagePartRendererEntry | undefined {
  return registry.get(type)
}

/** Hear that one part type resolves to another renderer, or to none. */
export function subscribeToMessagePartRenderer(type: string, listener: () => void): () => void {
  return registry.subscribeKey(type, listener)
}

/** Drop every registration owned by `pluginId`. */
export function clearMessagePartRenderersForPlugin(pluginId: string): void {
  registry.removeByPlugin(pluginId)
}

/** Clear every renderer. Used by tests. */
export function clearAllMessagePartRenderers(): void {
  registry.clear()
}

/** What every claimed type resolves to, sorted by type. */
export function listMessagePartRenderers(): MessagePartRendererEntry[] {
  return registry.list().sort((a, b) => a.type.localeCompare(b.type))
}
