/**
 * Message-Part Renderer Bridge.
 *
 * Applies `manifest.messageRenderers`: each `{ partType, entry, export }`
 * claims its part type when the plugin is enabled, and its module is imported
 * when the first such part is drawn. What the plugin registers at runtime with
 * `ctx.messagePart.registerPartRenderer` is its own and stays as it is. The
 * plugin manager drops both on disable.
 *
 * See ADR-0026 §2 §E.
 */

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  MessagePartRendererProps,
  PluginMessageRendererDef,
} from "@cognia/plugin-contract/types/plugin/plugin-message-renderer"
import {
  clearMessagePartRenderersForPlugin,
  declareMessagePartRenderers,
} from "@/lib/plugin/api/message-part-renderers"
import { isReservedMessagePartType } from "@/lib/plugin/api/reserved-message-part-types"
import {
  declareRenderers,
  type DeclaredRendererKind,
  type DeclaredRendererResult,
  type RendererEntryImporter,
} from "@/lib/plugin/bridge/_shared/declared-renderers"
import { resolvePluginPath } from "@/lib/plugin/core/plugin-path"

const MESSAGE_RENDERERS: DeclaredRendererKind<PluginMessageRendererDef, MessagePartRendererProps> =
  {
    capability: "message-renderer",
    keyField: "partType",
    assertClaimable(partType) {
      if (isReservedMessagePartType(partType))
        throw new Error(
          `partType "${partType}" is reserved by the host; pick a plugin-prefixed type`
        )
    },
    declare: (pluginId, renderers) =>
      declareMessagePartRenderers(
        pluginId,
        renderers.map(({ key, component }) => ({ type: key, component }))
      ),
  }

export async function registerMessageRenderersForPlugin(
  manifest: PluginManifest,
  installRoot: string,
  options: { importer: RendererEntryImporter }
): Promise<DeclaredRendererResult> {
  return declareRenderers(MESSAGE_RENDERERS, {
    pluginId: manifest.id,
    defs: manifest.messageRenderers ?? [],
    resolveEntry: (entry) => resolvePluginPath(installRoot, entry),
    importer: options.importer,
  })
}

export function unregisterMessageRenderersForPlugin(pluginId: string): void {
  clearMessagePartRenderersForPlugin(pluginId)
}
