/**
 * The scm module's plugin host API (ADR-0250 §14 `pluginApi`): a plugin's
 * `ctx.changesets` (ADR-0264 §6, §7). Nothing is registered through it, so
 * nothing is dropped when a plugin unloads: the changesets a plugin captured
 * are the Host's records, reached again through the plugin's execution roots.
 */

import type { ModulePluginApiContribution } from "@/types/plugin/module-plugin-api"
import { createChangesetsAPI } from "./changesets-api"

export const pluginApi: ModulePluginApiContribution = {
  namespaces: { changesets: (pluginId) => createChangesetsAPI(pluginId) },
}
