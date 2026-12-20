// Claude Desktop. Stdio-only on disk: remote servers are configured through
// the in-app Connectors UI and never appear in this file. We omit any
// `type` discriminator on serialize since Claude Desktop's parser doesn't
// expect one.
//
//   macOS:   ~/Library/Application Support/Claude/claude_desktop_config.json
//   Windows: %APPDATA%\Claude\claude_desktop_config.json
//   Linux:   not officially supported

import type { McpServer } from "@cognia/agent-config-types"
import type { McpAgentAdapter } from "./index"
import { parseMcpConfigMap, projectMcpConfigMap } from "./shared"

function parse(value: unknown) {
  // Claude Desktop is stdio-only; force the transport even if a stray
  // `url` is present (would have been ignored by Claude Desktop anyway).
  return parseMcpConfigMap(value, { forceTransport: "stdio" })
}

function project(
  existing: unknown | null,
  servers: McpServer[],
  managedNames?: ReadonlySet<string>
): unknown {
  // Validate transports BEFORE mutating any existing config so unsupported
  // remote servers never erase existing entries prior to failing verification (M01).
  for (const server of servers) {
    if (server.transport !== "stdio") {
      throw new TypeError(
        `Claude Desktop only supports stdio MCP servers (${server.name} uses ${server.transport})`
      )
    }
  }

  return projectMcpConfigMap(existing, servers, managedNames, { typeKey: null })
}

export const CLAUDE_DESKTOP_AGENT: McpAgentAdapter = {
  id: "claude-desktop",
  displayName: "Claude Desktop",
  description: "claude_desktop_config.json — stdio servers only",
  writable: true,
  format: "json",
  parse,
  project,
}
