// Cline (VS Code extension). The config lives in VS Code's globalStorage,
// at a path that depends on the VS Code distribution and is not officially
// guaranteed stable. Cognia probes the conventional locations on read but
// will NOT write — sync semantics are too fragile. The chip stays
// read-only in the UI.
//
// Schema (per docs.cline.bot): the same `mcpServers` map as the rest of the
// JSON-based agents, with a couple of extra fields we round-trip but don't
// otherwise interpret: `alwaysAllow: string[]`, `disabled: boolean`.

import type { McpAgentAdapter } from "./index"
import { parseMcpConfigMap } from "./shared"

function parse(value: unknown) {
  return parseMcpConfigMap(value)
}

function project(): unknown {
  throw new Error(
    "cline is read-only — globalStorage path is not stable enough for Cognia to safely write"
  )
}

export const CLINE_AGENT: McpAgentAdapter = {
  id: "cline",
  displayName: "Cline",
  description: "VS Code extension — read-only (path varies)",
  writable: false,
  format: "json",
  parse,
  project,
}
