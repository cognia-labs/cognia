// Codex CLI. ~/.codex/config.toml — TOML, not JSON. Rust handles the
// format-level read/write via `toml_edit` to preserve comments and ordering
// outside the `[mcp_servers.*]` tables; the adapter receives the file as a
// JSON tree where each `[mcp_servers.NAME]` table appears under
// `mcp_servers.NAME` and writes back in the same shape.
//
// Codex tolerantly accepts both `[mcp_servers.NAME]` (canonical) and
// `[mcp.servers.NAME]` (typo); on read we honor either; on write we always
// emit the canonical key.
//
// Transport is inferred from fields: `command` → stdio, `url` → http (Codex
// supports streamable HTTP, not SSE; servers with explicit `type` other
// than `streamable-http` get coerced to http).

import type { McpServer } from "@cognia/agent-config-types"
import type { McpImportDraft } from "@/lib/db/mcp-servers"
import type { McpAgentAdapter } from "./index"
import { denormalizeMcpEntry, dropInvalidDrafts, normalizeMcpEntry } from "./shared"

interface RawCodexConfig {
  mcp_servers?: Record<string, unknown>
  /** Tolerated alternate spelling (flat dotted key). */
  "mcp.servers"?: Record<string, unknown>
  /** Nested TOML form decoded from `[mcp.servers.NAME]`. */
  mcp?: { servers?: Record<string, unknown>; [key: string]: unknown }
  [key: string]: unknown
}

function asRoot(value: unknown): RawCodexConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  return value as RawCodexConfig
}

function pickServerMap(root: RawCodexConfig): Record<string, unknown> {
  const a = root.mcp_servers
  if (a && typeof a === "object" && !Array.isArray(a)) return a
  const b = root["mcp.servers"]
  if (b && typeof b === "object" && !Array.isArray(b)) return b
  const c = root.mcp?.servers
  if (c && typeof c === "object" && !Array.isArray(c)) return c
  return {}
}

function parse(value: unknown): McpImportDraft[] {
  const root = asRoot(value)
  if (!root) return []
  const map = pickServerMap(root)
  const out: McpImportDraft[] = []
  for (const [name, raw] of Object.entries(map)) {
    const norm = normalizeMcpEntry(raw)
    if (!norm) continue
    out.push({ name, transport: norm.transport, config: norm.config })
  }
  return dropInvalidDrafts(out)
}

function project(
  existing: unknown | null,
  servers: McpServer[],
  managedNames?: ReadonlySet<string>
): unknown {
  // Validate transports BEFORE mutating any existing config so unsupported
  // servers never erase existing entries prior to failing verification (M01).
  for (const server of servers) {
    if (server.transport === "sse") {
      throw new TypeError(
        `Codex CLI does not support SSE MCP servers (${server.name}); use streamable HTTP or stdio`
      )
    }
  }

  const root: RawCodexConfig = asRoot(existing) ?? {}
  const managedSet = managedNames ?? new Set(servers.map((s) => s.name))

  // Merge whichever map the file used; canonicalize on the way out.
  const merged: Record<string, unknown> = Object.assign(Object.create(null), pickServerMap(root))
  // If the file used the typo'd key, drop it so we don't leave a dupe.
  const nextRoot: RawCodexConfig = { ...root }
  delete nextRoot["mcp.servers"]
  if (nextRoot.mcp && typeof nextRoot.mcp === "object" && "servers" in nextRoot.mcp) {
    const restMcp = { ...nextRoot.mcp }
    delete restMcp.servers
    if (Object.keys(restMcp).length > 0) nextRoot.mcp = restMcp
    else delete nextRoot.mcp
  }

  // Drop every name in our managed set; we'll re-stamp the active subset below.
  for (const name of managedSet) delete merged[name]

  for (const server of servers) {
    merged[server.name] = denormalizeMcpEntry(server.transport, server.config, {
      typeKey: null,
    })
  }

  return { ...nextRoot, mcp_servers: merged }
}

export const CODEX_AGENT: McpAgentAdapter = {
  id: "codex",
  displayName: "Codex CLI",
  description: "~/.codex/config.toml — TOML, [mcp_servers.NAME] tables",
  writable: true,
  format: "toml",
  parse,
  project,
}
