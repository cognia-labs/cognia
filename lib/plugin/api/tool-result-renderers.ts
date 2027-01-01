/**
 * Plugin Tool-Result Renderer Registry.
 *
 * Holds the live map from a normalized tool name → plugin-supplied React card
 * that renders that tool's result inside a chat message.
 *
 * Why this exists separately from `message-part-renderers.ts`: a tool call is
 * NOT a custom part type. It arrives as `tool-<name>` / `dynamic-tool`, both of
 * which the host claims (`message-part-api.ts` reserves the `tool-` prefix, and
 * `message-renderer.tsx` routes every tool part to its own renderer before the
 * plugin part registry is consulted). So a plugin that ships an MCP tool had no
 * way to render its own result richly — it always fell through to
 * `McpContentBlocksCard` / `ToolBody`. This registry is the missing seam, and
 * `mcp-tool-card.tsx` consults it when the host's built-in card table misses.
 *
 * Keys are folded through `bareToolName`, so a plugin registers the bare tool
 * name once (`computer_use`) and the card resolves on every provider path —
 * the ai-sdk route delivers it flat while the Anthropic escape hatch namespaces
 * it `mcp__cognia-plugin-tools__computer_use`.
 *
 * Who owns a registration, and which one a tool resolves to, is
 * `createOwnedRegistry`'s contract, shared with `message-part-renderers.ts`.
 * A component reads it through `useToolResultRenderer(toolName)`.
 */

import type React from "react"

import { bareToolName } from "@/lib/chat/tool-summary"
import {
  createOwnedRegistry,
  type DeclaredRegistration,
} from "@/lib/plugin/registries/owned-registry"
import type { ToolResultRendererProps } from "@cognia/plugin-contract/lib/plugin/api/tool-result-renderers"
export type { ToolResultRendererProps } from "@cognia/plugin-contract/lib/plugin/api/tool-result-renderers"

export interface ToolResultRendererEntry {
  pluginId: string
  /** The normalized (bare) tool name this renderer claims. */
  toolName: string
  component: React.ComponentType<ToolResultRendererProps>
  /**
   * The card is what the call is for, not a trace of it (a proposal a person
   * answers): its tool row opens by default, as a generated video's does.
   */
  opensRow?: boolean
}

export interface ToolResultRendererOptions {
  /** See `ToolResultRendererEntry.opensRow`. */
  opensRow?: boolean
}

const registry = createOwnedRegistry<ToolResultRendererEntry>("tool-result-renderers")

/** Fold a raw tool name / part type onto its registry key. */
export function toolResultRendererKey(toolName: string): string {
  return bareToolName(toolName)
}

/** Register a renderer at runtime. The returned callback ends this registration only. */
export function registerToolResultRenderer(
  pluginId: string,
  toolName: string,
  component: React.ComponentType<ToolResultRendererProps>,
  options: ToolResultRendererOptions = {}
): () => void {
  const key = toolResultRendererKey(toolName)
  return registry.register(pluginId, key, {
    pluginId,
    toolName: key,
    component,
    ...(options.opensRow ? { opensRow: true } : {}),
  })
}

/** Put the cards in the plugin's manifest in place of the ones it declared before. */
export function declareToolResultRenderers(
  pluginId: string,
  renderers: ReadonlyArray<Pick<ToolResultRendererEntry, "toolName" | "component">>
): DeclaredRegistration[] {
  return registry.declare(
    pluginId,
    renderers.map(({ toolName, component }) => {
      const key = toolResultRendererKey(toolName)
      return { key, value: { pluginId, toolName: key, component } }
    })
  )
}

/**
 * The card a tool, by raw or normalized name, resolves to. The same object
 * until that changes.
 */
export function getToolResultRenderer(toolName: string): ToolResultRendererEntry | undefined {
  return registry.get(toolResultRendererKey(toolName))
}

/** Hear that one tool, by raw or normalized name, resolves to another card, or to none. */
export function subscribeToToolResultRenderer(toolName: string, listener: () => void): () => void {
  return registry.subscribeKey(toolResultRendererKey(toolName), listener)
}

/** Drop every registration owned by `pluginId`. */
export function clearToolResultRenderersForPlugin(pluginId: string): void {
  registry.removeByPlugin(pluginId)
}

/** Clear every renderer. Used by tests. */
export function clearAllToolResultRenderers(): void {
  registry.clear()
}

/** What every claimed tool resolves to, sorted by tool name. */
export function listToolResultRenderers(): ToolResultRendererEntry[] {
  return registry.list().sort((a, b) => a.toolName.localeCompare(b.toolName))
}

/** Hear that some tool resolves to another card. Returns an unsubscribe. */
export function subscribeToolResultRenderers(listener: () => void): () => void {
  return registry.subscribe(listener)
}

/** Counts the changes `subscribeToolResultRenderers` reports. */
export function getToolResultRenderersRevision(): number {
  return registry.getRevision()
}
