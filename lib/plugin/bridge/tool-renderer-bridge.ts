/**
 * Tool-Result Renderer Bridge.
 *
 * Applies `manifest.toolRenderers`, the counterpart of
 * `message-renderer-bridge.ts` for the result of a tool: each
 * `{ toolName, entry, export }` claims its tool when the plugin is enabled, and
 * its module is imported when the first such result is drawn.
 *
 * There is no reserved-name check: the host's built-in card table is consulted
 * before this registry, so shadowing a built-in is impossible rather than
 * forbidden.
 *
 * See ADR-0026 §2 §E.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  PluginToolRendererDef,
  ToolResultRendererProps,
} from "@cognia/plugin-contract/types/plugin/plugin-tool-renderer"
import {
  clearToolResultRenderersForPlugin,
  declareToolResultRenderers,
} from "@/lib/plugin/api/tool-result-renderers"
import {
  declareRenderers,
  type DeclaredRendererKind,
  type DeclaredRendererResult,
  type RendererEntryImporter,
} from "@/lib/plugin/bridge/_shared/declared-renderers"
import { resolvePluginPath } from "@/lib/plugin/core/plugin-path"

const TOOL_RENDERERS: DeclaredRendererKind<PluginToolRendererDef, ToolResultRendererProps> = {
  capability: "tool-renderer",
  keyField: "toolName",
  declare: (pluginId, renderers) =>
    declareToolResultRenderers(
      pluginId,
      renderers.map(({ key, component }) => ({ toolName: key, component }))
    ),
}

export async function registerToolRenderersForPlugin(
  manifest: PluginManifest,
  installRoot: string,
  options: { importer: RendererEntryImporter }
): Promise<DeclaredRendererResult> {
  return declareRenderers(TOOL_RENDERERS, {
    pluginId: manifest.id,
    defs: manifest.toolRenderers ?? [],
    resolveEntry: (entry) => resolvePluginPath(installRoot, entry),
    importer: options.importer,
  })
}

export function unregisterToolRenderersForPlugin(pluginId: string): void {
  clearToolResultRenderersForPlugin(pluginId)
}
