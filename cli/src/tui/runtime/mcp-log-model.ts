/**
 * Pure presentation model for the `/mcp logs` panel. Filtering, level→palette
 * mapping, filter-cycle transitions, and row formatting live here (Ink-free) so
 * the whole taxonomy unit-tests without a render. The component
 * (`components/McpLogPanel.tsx`) owns only the live view state (query, cursor);
 * everything visible flows from these helpers.
 */
import type { McpLogEntry, McpLogLevel, McpLogSource } from "../state/types"

export type LogLevelFilter = McpLogLevel | "all"

/** Level filter options, in cycle order (`all` first). Shared across `/logs` and `/mcp logs`. */
export const LOG_LEVEL_FILTERS: LogLevelFilter[] = ["all", "error", "warn", "info", "debug"]

/** Alias preserved for `/mcp logs` callers. */
export const MCP_LOG_LEVEL_FILTERS: Array<McpLogLevel | "all"> = LOG_LEVEL_FILTERS

/** Palette token (see `theme/palette.ts`) for a log level's colour. */
export function levelToken(level: McpLogLevel): "danger" | "warning" | "info" | "muted" {
  switch (level) {
    case "error":
      return "danger"
    case "warn":
      return "warning"
    case "info":
      return "info"
    case "debug":
      return "muted"
  }
}

/** Fixed-width upper-case label for a level column (e.g. `ERR `, `WARN`). */
export function levelLabel(level: McpLogLevel): string {
  const map: Record<McpLogLevel, string> = {
    error: "ERR ",
    warn: "WARN",
    info: "INFO",
    debug: "DBG ",
  }
  return map[level]
}

/** Distinct server names present in the buffer, sorted, for the server filter
 * cycle. Entries without a server contribute nothing (they filter under `all`). */
export function distinctServers(logs: McpLogEntry[]): string[] {
  const seen = new Set<string>()
  for (const l of logs) if (l.server) seen.add(l.server)
  return [...seen].sort((a, b) => a.localeCompare(b))
}

/** Per-level counts across any log entry list — shared by `/logs` and `/mcp logs`. */
export function countLogLevels(
  entries: ReadonlyArray<{ level: McpLogLevel }>
): Record<McpLogLevel, number> {
  const counts: Record<McpLogLevel, number> = { error: 0, warn: 0, info: 0, debug: 0 }
  for (const l of entries) counts[l.level]++
  return counts
}

/** Per-level counts across the MCP log buffer — feeds the panel header summary. */
export function levelCounts(logs: McpLogEntry[]): Record<McpLogLevel, number> {
  return countLogLevels(logs)
}

export interface McpLogFilter {
  query: string
  level: McpLogLevel | "all"
  server: string | "all"
}

/**
 * Shared filter core for log buffers: filters by level, optional scope
 * (channel/server), and a case-insensitive substring query. Returns the input
 * array by reference when no filter is active so panel memos keep identity.
 */
export function filterLogEntries<T extends { level: McpLogLevel; message: string }>(
  entries: T[],
  opts: {
    query: string
    level: LogLevelFilter
    scope?: string | "all"
    scopeOf?: (entry: T) => string | undefined
    searchTextOf?: (entry: T) => string
  }
): T[] {
  const q = opts.query.trim().toLowerCase()
  const scope = opts.scope ?? "all"
  if (!q && opts.level === "all" && scope === "all") return entries
  return entries.filter((e) => {
    if (opts.level !== "all" && e.level !== opts.level) return false
    if (scope !== "all" && opts.scopeOf?.(e) !== scope) return false
    if (q) {
      const hay = (opts.searchTextOf ? opts.searchTextOf(e) : e.message).toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

/**
 * Filter the buffer by level, server, and a case-insensitive substring query
 * (matched against the message + server name). Preserves insertion order
 * (oldest→newest).
 */
export function filterMcpLogs(logs: McpLogEntry[], filter: McpLogFilter): McpLogEntry[] {
  return filterLogEntries(logs, {
    query: filter.query,
    level: filter.level,
    scope: filter.server,
    scopeOf: (l) => l.server,
    searchTextOf: (l) => `${l.message} ${l.server ?? ""}`,
  })
}

/** Advance a scope filter over `["all", ...values]`, falling back to `all` when stale. */
export function cycleFilterValue<T extends string>(
  current: T | "all",
  values: readonly T[]
): T | "all" {
  const cycle: Array<T | "all"> = ["all", ...values]
  const i = cycle.indexOf(current)
  if (i === -1) return "all"
  return cycle[(i + 1) % cycle.length]
}

/** Advance the level filter to the next value in the cycle. */
export function nextLevelFilter(current: LogLevelFilter): LogLevelFilter {
  const i = LOG_LEVEL_FILTERS.indexOf(current)
  return LOG_LEVEL_FILTERS[(i + 1) % LOG_LEVEL_FILTERS.length]
}

/**
 * Advance the server filter to the next value in `["all", ...distinctServers]`.
 * When the current selection is no longer present (its server left the buffer),
 * falls back to `all`.
 */
export function nextServerFilter(current: string | "all", logs: McpLogEntry[]): string | "all" {
  return cycleFilterValue(current, distinctServers(logs))
}

/** `HH:MM:SS` for a captured line's epoch-ms timestamp. */
export function formatLogTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, "0")
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** Shared plain-text formatter for one log entry with an optional bracketed tag. */
export function formatLogLine(
  entry: { ts: number; level: McpLogLevel; message: string },
  tag?: string
): string {
  const scope = tag ? ` ${tag}` : ""
  return `${formatLogTime(entry.ts)} ${levelLabel(entry.level).trim()}${scope} ${entry.message}`
}

/** Join formatted log rows into a copy-to-clipboard blob. */
export function formatEntriesForCopy<T>(
  entries: readonly T[],
  formatRow: (entry: T) => string
): string {
  return entries.map(formatRow).join("\n")
}

/** One row's plain-text form (for clipboard copy / non-coloured contexts). */
export function formatLogRow(entry: McpLogEntry): string {
  return formatLogLine(entry, entry.server ? `[${entry.server}]` : undefined)
}

/** Join filtered rows into a copy-to-clipboard blob. */
export function formatLogsForCopy(logs: McpLogEntry[]): string {
  return formatEntriesForCopy(logs, formatLogRow)
}

/** One server's status for the panel header summary. */
export interface ServerStatusLite {
  name: string
  /** The probe status (`connected` / `failed` / `needs_auth` / `disabled` /
   * `pending`) — accepted as a plain string so callers needn't import the
   * probe's union. */
  status: string
}

/** Glyph for a server status in the header summary. */
function statusGlyph(status: string): string {
  switch (status) {
    case "connected":
      return "✓"
    case "failed":
      return "✗"
    case "needs_auth":
      return "⚠"
    case "disabled":
      return "○"
    default:
      return "…"
  }
}

/** A compact `✓ github  ✗ db  ○ fs` server-status line for the panel header.
 * Empty when there are no servers. */
export function formatServerStatusSummary(servers: ServerStatusLite[]): string {
  if (servers.length === 0) return ""
  return servers.map((s) => `${statusGlyph(s.status)} ${s.name}`).join("  ")
}

/** Shared one-line summary of active filter dimensions for log panel headers. */
export function describeLogFilterParts(
  total: number,
  shown: number,
  parts: readonly (string | null | undefined)[],
  query: string
): string {
  const bits: string[] = [`${shown}/${total}`]
  for (const part of parts) if (part) bits.push(part)
  const q = query.trim()
  if (q) bits.push(`“${q}”`)
  return bits.join(" · ")
}

/** A one-line summary of the current filter state for the panel header. */
export function describeFilter(filter: McpLogFilter, total: number, shown: number): string {
  return describeLogFilterParts(
    total,
    shown,
    [
      filter.level !== "all" ? `level:${filter.level}` : null,
      filter.server !== "all" ? `server:${filter.server}` : null,
    ],
    filter.query
  )
}

/** Coerce an arbitrary level token to a known {@link McpLogLevel} (defaults to
 * `info`). Accepts the `warning` alias emitted by some servers. */
export function coerceLevel(v: unknown): McpLogLevel {
  if (typeof v === "string") {
    const l = v.toLowerCase()
    if (l === "warning") return "warn"
    if (l === "error" || l === "warn" || l === "info" || l === "debug") return l
  }
  return "info"
}

const MCP_LOG_SOURCES: McpLogSource[] = ["stderr", "diagnostic", "sidecar", "status"]

/**
 * Map a raw sidecar stdout message to a captured MCP log entry (sans `id`, which
 * the reducer stamps), or null when the message isn't a log we surface. Handles
 * the structured `mcp_log` event (stderr / connect-tool diagnostics / status)
 * and the generic `log` stream (tagged `source: "sidecar"`). Pure — the clock is
 * injected so it unit-tests deterministically.
 */
export function sidecarEventToMcpLog(
  payload: unknown,
  now: () => number
): Omit<McpLogEntry, "id"> | null {
  if (!payload || typeof payload !== "object") return null
  const p = payload as Record<string, unknown>
  const message = p.message
  if (p.type === "mcp_log") {
    if (typeof message !== "string") return null
    const source = MCP_LOG_SOURCES.includes(p.source as McpLogSource)
      ? (p.source as McpLogSource)
      : "stderr"
    return {
      ts: typeof p.ts === "number" ? p.ts : now(),
      level: coerceLevel(p.level),
      message,
      source,
      ...(typeof p.server === "string" && p.server ? { server: p.server } : {}),
    }
  }
  if (p.type === "log") {
    // The generic sidecar log stream — not MCP-specific, but the user opted to
    // surface it in the same panel. Empty messages are dropped as noise.
    if (typeof message !== "string" || !message.trim()) return null
    return { ts: now(), level: coerceLevel(p.level), message, source: "sidecar" }
  }
  return null
}

export const MCP_LOG_PANEL_FOOTER =
  "type filter · ↑/↓ scroll · Tab level · ⇧Tab server · ^F follow · ^L clear · ^Y copy · esc close"
