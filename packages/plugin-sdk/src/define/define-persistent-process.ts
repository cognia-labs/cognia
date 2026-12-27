/**
 * Plugin SDK helper for persistent processes.
 *
 * Pure typesafety pass-through for `manifest.persistentProcesses[]` entries.
 */

import type { PluginPersistentProcessDef } from "@cognia/plugin-contract/types/plugin/plugin-persistent-process"

export function definePersistentProcess(
  def: PluginPersistentProcessDef
): PluginPersistentProcessDef {
  return def
}
