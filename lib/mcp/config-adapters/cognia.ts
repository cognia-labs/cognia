// Cognia CLI (`@cognia/agent-cli`). MCP servers live in the CLI home at
// `$COGNIA_HOME/mcp.json` (or `~/.cognia/mcp.json`), the user-scope file the
// CLI's loader reads first (see `cli/src/mcp/load-mcp-config.ts`).
//
// Format: `{ "mcpServers": { name: entry } }`. Unlike Claude Desktop, the CLI
// supports remote transports too (its `normalizeMcpEntry` accepts stdio AND
// sse/http), so we keep the `type` discriminator on serialize and never force
// a transport — this is the closest adapter to our own canonical shape.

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
  // Preserve every unmanaged key (the file is MCP-only today, but keeping the
  // existing tree means a future CLI field survives a sync).
  return projectMcpConfigMap(existing, servers, managedNames)
}

export const COGNIA_AGENT: McpAgentAdapter = {
  id: "cognia",
  displayName: "Cognia CLI",
  description: "~/.cognia/mcp.json — the standalone cognia-agent CLI",
  writable: true,
  format: "json",
  parse,
  project,
}
