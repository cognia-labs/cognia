// VS Code (GitHub Copilot Chat). Two quirks worth flagging up-front:
//   1. Top-level key is `servers`, not `mcpServers`.
//   2. The on-disk file is JSONC (allows `//` comments and trailing commas).
//      Comments are stripped on parse and won't survive a write — this is
//      documented to users in the import dialog.
//
// Format docs: https://code.visualstudio.com/docs/copilot/customization/mcp-servers

import type { McpServer } from "@cognia/agent-config-types"
import type { McpAgentAdapter } from "./index"
import { parseMcpConfigMap, projectMcpConfigMap } from "./shared"

function parse(value: unknown) {
  return parseMcpConfigMap(value, { key: "servers" })
}

function project(
  existing: unknown | null,
  servers: McpServer[],
  managedNames?: ReadonlySet<string>
): unknown {
  return projectMcpConfigMap(existing, servers, managedNames, { key: "servers" })
}

export const VSCODE_AGENT: McpAgentAdapter = {
  id: "vscode",
  displayName: "VS Code (Copilot)",
  description: "User mcp.json — top-level key `servers`, JSONC",
  writable: true,
  format: "jsonc",
  parse,
  project,
}
