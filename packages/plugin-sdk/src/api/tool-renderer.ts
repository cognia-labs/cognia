/** Portable contracts and protocol helpers for plugin tool-result renderers. */

import type React from "react"
import type { ToolResultRendererProps } from "@cognia/plugin-contract/types/plugin/plugin-tool-renderer"

export { defineToolRenderer } from "../define/define-tool-renderer"
export type { ToolResultRendererProps }

export interface ToolResultRendererEntry {
  pluginId: string
  toolName: string
  component: React.ComponentType<ToolResultRendererProps>
}

export {
  blockMediaSrc,
  hostOf,
  languageFromPath,
  parseOutputJson,
  type McpResultBlock,
} from "@cognia/plugin-contract/lib/plugin/api/tool-result-renderers"
