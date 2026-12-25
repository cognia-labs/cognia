/**
 * Plugin SDK helper for endpoints (ADR-0279).
 *
 * Pure typesafety pass-through for `manifest.endpoints[]` entries.
 */

import type { PluginEndpointDef } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"

export function defineEndpoint<Def extends PluginEndpointDef>(def: Def): Def {
  return def
}
