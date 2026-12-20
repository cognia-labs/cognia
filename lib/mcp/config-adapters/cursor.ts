// Cursor. ~/.cursor/mcp.json (global). Project-scope `.cursor/mcp.json` is
// out of scope for the multi-agent sync — cognia-next isn't project-aware
// and the user can still import from one via the manual import dialog if we
// expose that later. Cursor accepts stdio (`type: "stdio"`) and remote
// (`url`, optional `headers` / `auth`); when `type` is omitted on a remote
// entry, Cursor auto-detects SSE vs HTTP from the response. We collapse to
// `http` for our representation.

import type { McpServer } from "@cognia/agent-config-types"
import type { McpAgentAdapter } from "./index"
import { parseMcpConfigMap, projectMcpConfigMap } from "./shared"

function parse(value: unknown) {
  return parseMcpConfigMap(value)
}

function project(
  existing: unknown | null,
  servers: McpServer[],
  managedNames?: ReadonlySet<string>
): unknown {
  return projectMcpConfigMap(existing, servers, managedNames)
}

export const CURSOR_AGENT: McpAgentAdapter = {
  id: "cursor",
  displayName: "Cursor",
  description: "~/.cursor/mcp.json — global Cursor MCP config",
  writable: true,
  format: "json",
  parse,
  project,
}
