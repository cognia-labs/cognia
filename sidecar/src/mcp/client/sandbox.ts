import type { McpServerEntry, McpToolsOptions } from "./types.ts"

const SANDBOX_MCP_SAFE_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "NODE_ENV",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
])

/** Build a scrubbed env map for sandboxed stdio MCP servers (SC05). */
function sandboxedMcpStdioEnv(
  explicit: Record<string, string> | undefined
): Record<string, string> {
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (SANDBOX_MCP_SAFE_ENV_EXACT.has(k) || SANDBOX_MCP_SAFE_ENV_EXACT.has(k.toUpperCase())) {
      base[k] = v
    }
  }
  return explicit ? { ...base, ...explicit } : base
}

/** Apply session restrictions before lazy registration, relay conversion or connection. */
export function sandboxMcpEntry(
  entry: McpServerEntry,
  policy: McpToolsOptions["sandboxPolicy"]
): McpServerEntry | null {
  if ((entry.type === "http" || entry.type === "sse") && policy?.network === "off") return null
  if (policy?.enabled && (entry.type === "stdio" || (!entry.type && entry.command))) {
    return { ...entry, env: sandboxedMcpStdioEnv(entry.env) }
  }
  return entry
}
