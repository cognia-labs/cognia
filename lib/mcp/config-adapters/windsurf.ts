// Windsurf (Codeium). ~/.codeium/windsurf/mcp_config.json. Quirk: remote
// servers use `serverUrl` instead of `url`. We canonicalize to `url` on read
// (via `normalizeMcpEntry({ urlKey: "serverUrl" })`) and re-stamp it back to
// `serverUrl` on write.

import type { McpServer } from "@cognia/agent-config-types"
import type { McpAgentAdapter } from "./index"
import { parseMcpConfigMap, projectMcpConfigMap } from "./shared"

function parse(value: unknown) {
  return parseMcpConfigMap(value, { urlKey: "serverUrl" })
}

function project(
  existing: unknown | null,
  servers: McpServer[],
  managedNames?: ReadonlySet<string>
): unknown {
  // Windsurf doesn't use a `type` discriminator at all; transport is
  // inferred from `command` vs `serverUrl`.
  return projectMcpConfigMap(existing, servers, managedNames, {
    typeKey: null,
    urlKey: "serverUrl",
  })
}

export const WINDSURF_AGENT: McpAgentAdapter = {
  id: "windsurf",
  displayName: "Windsurf",
  description: "~/.codeium/windsurf/mcp_config.json — uses `serverUrl`",
  writable: true,
  format: "json",
  parse,
  project,
}
