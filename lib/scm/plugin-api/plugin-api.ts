/**
 * The scm module's plugin host API (ADR-0250 §14 `pluginApi`): a plugin's
 * `ctx.changesets` (ADR-0264 §6, §7) and `ctx.sourceControl`. The changesets a
 * plugin captured are the Host's records and stay when it unloads, reached
 * again through the plugin's execution roots. Its source control providers are
 * the plugin's code and go with it.
 */

import type { ModulePluginApiContribution } from "@/types/plugin/module-plugin-api"
import { createChangesetsAPI } from "./changesets-api"
import { clearScmProvidersForPlugin, createSourceControlAPI } from "./source-control-api"

export const pluginApi: ModulePluginApiContribution = {
  namespaces: {
    changesets: (pluginId) => createChangesetsAPI(pluginId),
    sourceControl: (pluginId) => createSourceControlAPI(pluginId),
  },
  unload: clearScmProvidersForPlugin,
}
