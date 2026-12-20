// Roo Code (VS Code extension). Like Cline, the global config path lives
// inside VS Code's globalStorage and isn't a stable contract. Read-only.
//
// Schema differences from Cline:
//   - explicit `type: "stdio" | "sse" | "streamable-http"` discriminator
//     (we fold streamable-http into our `http` transport)
//   - extra fields: `alwaysAllow`, `disabled`, `disabledTools`, `timeout`,
//     `watchPaths` — round-tripped through normalizeMcpEntry as opaque keys.

import type { McpAgentAdapter } from "./index"
import { parseMcpConfigMap } from "./shared"

function parse(value: unknown) {
  // normalizeMcpEntry already collapses `streamable-http` → `http`.
  return parseMcpConfigMap(value)
}

function project(): unknown {
  throw new Error(
    "roo-code is read-only — globalStorage path is not stable enough for Cognia to safely write"
  )
}

export const ROO_CODE_AGENT: McpAgentAdapter = {
  id: "roo-code",
  displayName: "Roo Code",
  description: "VS Code extension — read-only (path varies)",
  writable: false,
  format: "json",
  parse,
  project,
}
