import type { PluginConnectorDef } from "../plugin/plugin"
import type { PlatformAdapter } from "./adapter"

/** Stable host context supplied to a TypeScript connector contribution. */
export interface PluginAdapterContext {
  pluginId: string
  /**
   * The connection the adapter is built for: one per configured row, several
   * per connector. Use it as the adapter's `id`.
   */
  adapterId: string
  connectorDef: PluginConnectorDef
}

/** Shared connector factory contract used by both the host bridge and SDK. */
export type PluginAdapterFactory = (
  context: PluginAdapterContext
) => PlatformAdapter | Promise<PlatformAdapter>
