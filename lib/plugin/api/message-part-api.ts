/**
 * Plugin Message Part Renderer API.
 *
 * Lets a plugin contribute a React component that renders custom
 * `UIMessage.parts[i].type` values inside the chat message renderer. Mirrors
 * the shape of `createArtifactAPI(pluginId).registerRenderer(...)` so the two
 * surfaces feel consistent.
 */

import { markPluginSynchronousRenderer } from "@/lib/plugin/core/invocation-identity"
import { createPluginSystemLogger } from "../core/logger"
import { pluginHasApiPermission } from "./permission-api"
import {
  clearMessagePartRenderersForPlugin,
  registerMessagePartRenderer,
} from "./message-part-renderers"
import { isReservedMessagePartType } from "./reserved-message-part-types"
import type { PluginMessagePartAPI } from "@cognia/plugin-contract/lib/plugin/api/message-part-api"
export type { PluginMessagePartAPI } from "@cognia/plugin-contract/lib/plugin/api/message-part-api"

export function createMessagePartAPI(pluginId: string): PluginMessagePartAPI {
  const logger = createPluginSystemLogger(pluginId)
  return {
    registerPartRenderer: (type, component) => {
      if (!pluginHasApiPermission(pluginId, "extension:ui")) {
        throw new Error(
          'messagePart.registerPartRenderer requires the "extension:ui" permission — declare it in the plugin manifest.'
        )
      }
      if (isReservedMessagePartType(type)) {
        logger.warn(
          `[messagePart] refusing to register reserved part type "${type}"; pick a plugin-prefixed type`
        )
        return () => {}
      }
      const unregister = registerMessagePartRenderer(
        pluginId,
        type,
        markPluginSynchronousRenderer(pluginId, component)
      )
      logger.info(`[messagePart] registered renderer for "${type}"`)
      return () => {
        unregister()
        logger.info(`[messagePart] unregistered renderer for "${type}"`)
      }
    },
  }
}

/**
 * Plugin-disable hook — drop every renderer the plugin owns.
 */
export function purgeMessagePartRenderersForPlugin(pluginId: string): void {
  clearMessagePartRenderersForPlugin(pluginId)
}
