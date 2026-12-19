/**
 * Pure helpers shared across the MCP servers panel components — config
 * summarization and the key/value
 * row model used by the editor. Extracted from the legacy
 * `mcp-servers-section.tsx` so the card / list-row / editor can share one
 * implementation instead of each re-deriving it.
 */

import type { McpServer, McpTransport } from "@cognia/agent-config-types"

export interface KvRow {
  key: string
  value: string
}

/** The minimal server shape the editor round-trips (no id/timestamps). */
export type McpEditorInitial = Pick<
  McpServer,
  "name" | "displayName" | "transport" | "config" | "enabled" | "appsEnabled" | "disallowedTools"
>

export function objectToKvRows(obj: unknown): KvRow[] {
  if (!obj || typeof obj !== "object") return []
  return Object.entries(obj as Record<string, unknown>).map(([k, v]) => ({
    key: k,
    value: String(v ?? ""),
  }))
}

export function kvRowsToObject(rows: KvRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) {
    const k = row.key.trim()
    if (k) out[k] = row.value
  }
  return out
}

/**
 * One-line config summary shown under the server name. Pure: returns the
 * technical command/url join, or `""` when nothing is configured — callers
 * supply their own (i18n) fallback for the empty case. Accepts the minimal
 * `transport`/`config` shape so unsaved import drafts can reuse it.
 */
export function summarizeServer(s: Pick<McpServer, "transport" | "config">): string {
  const c = s.config as { command?: string; url?: string; args?: string[] }
  if (s.transport === "stdio") {
    return [c.command, ...(c.args ?? [])].filter(Boolean).join(" ")
  }
  return c.url ?? ""
}

/** Longest MCP namespace (see `isValidMcpNamespace`). */
const MAX_NAMESPACE_LENGTH = 128

/**
 * A namespace for a duplicate of `name` that no existing server uses:
 * `<name>-copy`, then `<name>-copy-2`, `-copy-3`, … The suffix keeps the
 * namespace pattern (letters, digits, `_`, `.`, `-`), and the base is cut so
 * the result still fits in 128 characters. Uniqueness is checked the way the
 * registry checks it: trimmed and case-insensitive.
 */
export function uniqueCopyName(name: string, existingNames: Iterable<string>): string {
  const taken = new Set([...existingNames].map((n) => n.trim().toLocaleLowerCase("en-US")))
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? "-copy" : `-copy-${n}`
    const candidate = `${name.trim().slice(0, MAX_NAMESPACE_LENGTH - suffix.length)}${suffix}`
    if (!taken.has(candidate.toLocaleLowerCase("en-US"))) return candidate
  }
}

/**
 * Build a fresh "clone" draft from an existing server: deep-copies the config,
 * gives it a free `-copy` namespace and the caller's (localized) copy display
 * name, and carries over the per-agent projection so the duplicate lands in
 * the same agent files. Credentials the config references stay references
 * here; saving the duplicate gives it its own copy of each one.
 */
export function cloneServerDraft(
  s: McpServer,
  options: {
    existingNames: Iterable<string>
    copyDisplayName: (displayName: string) => string
  }
): McpEditorInitial {
  return {
    name: uniqueCopyName(s.name, options.existingNames),
    displayName: options.copyDisplayName(s.displayName?.trim() || s.name),
    transport: s.transport,
    config: structuredClone(s.config),
    enabled: s.enabled,
    appsEnabled: { ...(s.appsEnabled ?? {}) },
    disallowedTools: [...(s.disallowedTools ?? [])],
  }
}

export const MCP_TRANSPORT_VALUES: McpTransport[] = ["stdio", "sse", "http"]

export type McpGroupBy = "none" | "transport" | "status"

export interface McpServerGroup {
  /** Stable key for React lists. */
  id: string
  /** How the section header should be rendered. */
  headerKind: "none" | "transport" | "status"
  /** The transport literal or status token; empty for `none`. */
  headerValue: string
  servers: McpServer[]
}

/**
 * Partition + order servers for the list view. Favorites always float to the
 * top *within* each group (preserving the incoming alphabetical order among
 * peers). `none` yields a single header-less group; `transport`/`status`
 * yield one section per bucket in a stable order.
 */
export function groupServers(
  servers: McpServer[],
  groupBy: McpGroupBy,
  isFavorite: (id: string) => boolean
): McpServerGroup[] {
  const floatFavorites = (list: McpServer[]): McpServer[] => {
    const favs = list.filter((s) => isFavorite(s.id))
    const rest = list.filter((s) => !isFavorite(s.id))
    return [...favs, ...rest]
  }

  if (groupBy === "none") {
    return [{ id: "all", headerKind: "none", headerValue: "", servers: floatFavorites(servers) }]
  }

  if (groupBy === "transport") {
    return MCP_TRANSPORT_VALUES.map((tr) => ({
      id: `transport:${tr}`,
      headerKind: "transport" as const,
      headerValue: tr,
      servers: floatFavorites(servers.filter((s) => s.transport === tr)),
    })).filter((g) => g.servers.length > 0)
  }

  // status
  return (["enabled", "disabled"] as const)
    .map((status) => ({
      id: `status:${status}`,
      headerKind: "status" as const,
      headerValue: status,
      servers: floatFavorites(
        servers.filter((s) => (status === "enabled" ? s.enabled : !s.enabled))
      ),
    }))
    .filter((g) => g.servers.length > 0)
}
