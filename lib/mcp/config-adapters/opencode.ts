// opencode. Global config at ~/.config/opencode/opencode.json(c).
//
// OpenCode V2 places MCP servers under `mcp.servers.<name>` with `disabled`
// (inverse of V1 `enabled`) and optional `mcp.timeout`. Legacy V1 placed server
// entries directly under `mcp.<name>` with `enabled`. This adapter parses both
// shapes, writes native V2 `mcp.servers.<name>` + `disabled` for new or V2
// configs, and preserves a pure V1 flat `mcp.<name>` file without mixing
// formats.
//   1. `type` is "local" | "remote" — not "stdio" | "http" | "sse".
//   2. `command` is a single ARRAY with the executable and its args flattened
//      together (["npx", "-y", "pkg"]), not command + args.
//   3. Env vars live under `environment`, not `env`.
//   4. Remote servers use `url` + optional `headers`.
// Verified against https://opencode.ai/docs/mcp-servers/ & /docs/migrate-v1

import type { McpServer } from "@cognia/agent-config-types"
import type { McpImportDraft } from "@/lib/db/mcp-servers"
import type { McpAgentAdapter } from "./index"
import { dropInvalidDrafts } from "./shared"

interface RawOpencodeConfig {
  mcp?: Record<string, unknown>
  [key: string]: unknown
}

const V2_MCP_RESERVED_KEYS = new Set(["servers", "timeout"])

function asRoot(value: unknown): RawOpencodeConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as RawOpencodeConfig
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseEntry(name: string, raw: unknown): McpImportDraft | null {
  const entry = asRecord(raw)
  if (!entry) return null

  if (entry.type === "remote" || typeof entry.url === "string") {
    if (typeof entry.url !== "string") return null
    const config: Record<string, unknown> = { url: entry.url }
    if (entry.headers && typeof entry.headers === "object") config.headers = entry.headers
    return { name, transport: "http", config }
  }

  // Local: split the flattened command array back into command + args.
  const command = entry.command
  if (!Array.isArray(command) || command.length === 0) return null
  const [bin, ...args] = command.filter((c): c is string => typeof c === "string")
  if (!bin) return null
  const config: Record<string, unknown> = { command: bin }
  if (args.length > 0) config.args = args
  if (entry.environment && typeof entry.environment === "object") {
    config.env = entry.environment
  }
  return { name, transport: "stdio", config }
}

function parse(value: unknown): McpImportDraft[] {
  const root = asRoot(value)
  const mcp = asRecord(root?.mcp)
  if (!mcp) return []
  const out: McpImportDraft[] = []
  const seen = new Set<string>()

  // Native V2: `mcp.servers.<name>` takes precedence when both shapes coexist.
  const v2Servers = asRecord(mcp.servers)
  if (v2Servers) {
    for (const [name, raw] of Object.entries(v2Servers)) {
      const draft = parseEntry(name, raw)
      if (draft) {
        seen.add(name)
        out.push(draft)
      }
    }
  }

  // Legacy V1 fallback: `mcp.<name>` directly under `mcp`.
  for (const [name, raw] of Object.entries(mcp)) {
    if (V2_MCP_RESERVED_KEYS.has(name) || seen.has(name)) continue
    const draft = parseEntry(name, raw)
    if (draft) out.push(draft)
  }

  return dropInvalidDrafts(out)
}

function isLegacyFlatV1Config(root: RawOpencodeConfig): boolean {
  const mcp = asRecord(root.mcp)
  if (!mcp) return false
  if ("servers" in mcp || "timeout" in mcp) return false
  if (
    "agents" in root ||
    "providers" in root ||
    "permissions" in root ||
    "plugins" in root ||
    "commands" in root ||
    "snapshots" in root
  ) {
    return false
  }
  return Object.keys(mcp).some((key) => !V2_MCP_RESERVED_KEYS.has(key))
}

function encodeServer(server: McpServer, v2: boolean): Record<string, unknown> {
  const config = server.config as Record<string, unknown>
  const enabled = server.enabled !== false
  const toggle = v2 ? { disabled: !enabled } : { enabled }

  if (server.transport === "stdio") {
    const bin = typeof config.command === "string" ? config.command : ""
    const args = Array.isArray(config.args)
      ? config.args.filter((a): a is string => typeof a === "string")
      : []
    const entry: Record<string, unknown> = {
      type: "local",
      command: [bin, ...args],
      ...toggle,
    }
    const env = config.env
    if (env && typeof env === "object" && Object.keys(env).length > 0) {
      entry.environment = env
    }
    return entry
  }

  // opencode has a single `remote` kind covering http and sse.
  const entry: Record<string, unknown> = {
    type: "remote",
    url: typeof config.url === "string" ? config.url : "",
    ...toggle,
  }
  const headers = config.headers
  if (headers && typeof headers === "object" && Object.keys(headers).length > 0) {
    entry.headers = headers
  }
  return entry
}

function project(
  existing: unknown | null,
  servers: McpServer[],
  managedNames?: ReadonlySet<string>
): unknown {
  const root: RawOpencodeConfig = asRoot(existing) ?? {}
  const managedSet = managedNames ?? new Set(servers.map((s) => s.name))
  const existingMcp = asRecord(root.mcp)

  if (isLegacyFlatV1Config(root)) {
    const next: Record<string, unknown> = Object.create(null)
    if (existingMcp) {
      for (const [name, value] of Object.entries(existingMcp)) {
        if (!managedSet.has(name)) next[name] = value
      }
    }
    for (const server of servers) {
      next[server.name] = encodeServer(server, false)
    }
    return { ...root, mcp: next }
  }

  // Native V2: `mcp.servers.<name>` with `disabled`, preserving `mcp.timeout`
  // and any unmanaged servers.
  const nextServers: Record<string, unknown> = Object.create(null)
  const existingServers = asRecord(existingMcp?.servers)
  if (existingServers) {
    for (const [name, value] of Object.entries(existingServers)) {
      if (!managedSet.has(name)) nextServers[name] = value
    }
  }
  for (const server of servers) {
    nextServers[server.name] = encodeServer(server, true)
  }
  const nextMcp: Record<string, unknown> = {
    ...(existingMcp ?? {}),
    servers: nextServers,
  }
  return { ...root, mcp: nextMcp }
}

export const OPENCODE_AGENT: McpAgentAdapter = {
  id: "opencode",
  displayName: "opencode",
  description: "~/.config/opencode/opencode.json(c) — `mcp.servers` (V2) / `mcp` (V1)",
  writable: true,
  format: "jsonc",
  parse,
  project,
}
