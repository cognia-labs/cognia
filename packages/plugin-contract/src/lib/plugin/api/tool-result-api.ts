/**
 * The plugin contract's share of `lib/plugin/api/tool-result-api.ts`, which re-exports these.
 */
import type React from "react"
import type { ToolResultRendererProps } from "./tool-result-renderers"

export interface PluginToolResultAPI {
  /**
   * Register the result card for a tool this plugin provides. Returns a
   * callback that removes exactly this registration; calling it again does
   * nothing. The newest registration still in place draws the result. Disabling
   * the plugin removes all of its registrations.
   *
   * `component` may be a function, class, memo, forwardRef or lazy component;
   * anything else throws.
   *
   * `toolName` is the bare name (`my_tool`) — the host folds the provider's
   * namespaced form (`mcp__cognia-plugin-tools__my_tool`) onto it, so one
   * registration covers every execution path.
   *
   * The component receives the whole tool part, including `mcpContent` when
   * the result carried structured MCP blocks. It owns what is shown for a
   * payload it cannot read: the host's generic card comes back only when the
   * component throws.
   */
  registerToolResultRenderer: (
    toolName: string,
    component: React.ComponentType<ToolResultRendererProps>
  ) => () => void
}
