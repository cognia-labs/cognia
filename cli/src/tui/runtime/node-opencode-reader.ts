/**
 * Node-side OpenCode SQLite reader for the standalone CLI.
 *
 * The desktop reads OpenCode's store through the Rust `opencode_sessions_read`
 * command (`src-tauri/src/session_import.rs`), which the CLI can't call. This
 * mirrors that reader over Node's built-in `node:sqlite` (Node 22.5+): same
 * schema-tolerant grouping (session / message / part tables, polymorphic `data`
 * JSON folded into the row) and the same normalized `OpencodeSession[]` shape,
 * incl. the per-turn `model` / `cost` / `tokens` projection.
 *
 * Graceful degradation: if `node:sqlite` is unavailable (Node < 22.5, or the
 * experimental module is disabled) or the DB is absent, it returns `[]` — the
 * CLI's Claude Code / Codex sources are unaffected. Installed via
 * `setOpencodeReader(nodeOpencodeReader)` in the agent-stats controller.
 */
import fs from "node:fs"
import path from "node:path"

import type {
  OpencodeMessage,
  OpencodeBackgroundJob,
  OpencodePart,
  OpencodeSession,
  OpencodeTokens,
} from "@/lib/session-import/adapters/opencode-db"

type Row = Record<string, unknown>

/** Minimal structural view of the `node:sqlite` surface we use. */
interface SqliteDb {
  prepare(sql: string): { all(): unknown[] }
  close(): void
}
interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDb
}

/** Candidate on-disk locations for `opencode.db`, most-specific first. */
export function candidateDbPaths(
  home: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const out: string[] = []
  const push = (candidate: string) => {
    if (!out.includes(candidate)) out.push(candidate)
  }
  const xdg = env.XDG_DATA_HOME?.trim()
  const defaultDataDir = xdg
    ? path.join(xdg, "opencode")
    : path.join(home, ".local", "share", "opencode")
  const explicitDb = env.OPENCODE_DB?.trim()
  if (explicitDb && explicitDb !== ":memory:") {
    push(path.isAbsolute(explicitDb) ? explicitDb : path.join(defaultDataDir, explicitDb))
  }
  if (xdg) push(path.join(xdg, "opencode", "opencode.db"))
  // OpenCode currently uses this XDG-style path on every observed platform.
  push(path.join(home, ".local", "share", "opencode", "opencode.db"))
  // Match `dirs::data_dir()` in the desktop reader without letting a generic
  // platform fallback shadow the known store above.
  if (platform === "win32" && env.APPDATA) {
    push(path.join(env.APPDATA, "opencode", "opencode.db"))
  } else if (platform === "darwin") {
    push(path.join(home, "Library", "Application Support", "opencode", "opencode.db"))
  }
  push(path.join(home, "AppData", "Roaming", "opencode", "opencode.db"))
  return out
}

async function loadSqlite(): Promise<SqliteModule | null> {
  try {
    return (await import("node:sqlite")) as unknown as SqliteModule
  } catch {
    return null
  }
}

/**
 * Whether this Node runtime can read OpenCode's SQLite store (`node:sqlite`,
 * Node 22.5+). Lets the CLI tell the user OpenCode was skipped instead of
 * silently showing zero OpenCode sessions on older Node versions.
 */
export async function isNodeSqliteAvailable(): Promise<boolean> {
  return (await loadSqlite()) !== null
}

function num(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "bigint") return Number(v)
  return 0
}

function firstStr(map: Row, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = map[k]
    if (typeof v === "string" && v) return v
  }
  return undefined
}

function nestedNum(map: Row, obj: string, key: string, flat: string[]): number {
  const o = map[obj]
  if (o && typeof o === "object") {
    const v = (o as Row)[key]
    if (typeof v === "number" || typeof v === "bigint") return num(v)
  }
  for (const k of flat) {
    const v = map[k]
    if (typeof v === "number" || typeof v === "bigint") return num(v)
  }
  return 0
}

/** Fold a `data` JSON column into the row; existing row columns win (like Rust). */
function foldData(row: Row): Row {
  const data = row.data
  if (typeof data === "string") {
    try {
      const inner = JSON.parse(data)
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        return { ...(inner as Row), ...row }
      }
    } catch {
      // Non-JSON `data` — leave the row as-is.
    }
  }
  return row
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`
}

function tableNames(db: SqliteDb): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND (sql IS NULL OR UPPER(sql) NOT LIKE 'CREATE VIRTUAL TABLE%')"
      )
      .all() as Row[]
  )
    .map((r) => (typeof r.name === "string" ? r.name : ""))
    .filter((name) => Boolean(name) && !isAuxiliaryTable(name))
}

function rowsAsMaps(db: SqliteDb, table: string): Row[] {
  return (db.prepare(`SELECT * FROM ${quoteIdent(table)}`).all() as Row[]).map(foldData)
}

function extractModelString(map: Row): string | undefined {
  const formatObj = (obj: Row): string | undefined => {
    const id = firstStr(obj, ["id", "modelID", "model"])
    if (!id) return undefined
    const provider = firstStr(obj, ["providerID", "provider"])
    return provider ? `${provider}/${id}` : id
  }
  for (const key of ["modelID", "model"]) {
    const value = map[key]
    if (typeof value === "string" && value) {
      if (value.trimStart().startsWith("{")) {
        try {
          const parsed = JSON.parse(value)
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const formatted = formatObj(parsed as Row)
            if (formatted) return formatted
          }
        } catch {
          // Not JSON — keep string verbatim.
        }
      }
      return value
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const formatted = formatObj(value as Row)
      if (formatted) return formatted
    }
  }
  return undefined
}

function extractDirectory(map: Row): string | undefined {
  const direct = firstStr(map, ["directory", "cwd"])
  if (direct) return direct
  const location = map.location
  if (location && typeof location === "object" && !Array.isArray(location)) {
    return firstStr(location as Row, ["directory", "cwd"])
  }
  return undefined
}

function messageRole(map: Row): string {
  const role = firstStr(map, ["role"])
  if (role) return role
  switch (firstStr(map, ["type"])) {
    case "assistant":
      return "assistant"
    case "user":
      return "user"
    case "shell":
      return "tool"
    case "system":
    case "synthetic":
    case "skill":
    case "compaction":
    case "agent-switched":
    case "model-switched":
    case "location-switched":
      return "system"
    default:
      return "user"
  }
}

function inlinePartsFromMessage(map: Row): OpencodePart[] {
  if (Array.isArray(map.content) && map.content.length > 0) {
    return map.content.filter(
      (item): item is OpencodePart => !!item && typeof item === "object" && !Array.isArray(item)
    )
  }
  const kind = firstStr(map, ["type"])
  const parts: OpencodePart[] = []
  if (kind === "user") {
    const text = firstStr(map, ["text"])
    if (text) parts.push({ type: "text", text })
    if (Array.isArray(map.files)) {
      for (const file of map.files) {
        if (!file || typeof file !== "object" || Array.isArray(file)) continue
        const obj = file as Row
        const mime = firstStr(obj, ["mime", "mediaType"]) ?? "application/octet-stream"
        const source =
          obj.source && typeof obj.source === "object" && !Array.isArray(obj.source)
            ? (obj.source as Row)
            : undefined
        const url =
          firstStr(obj, ["url"]) ??
          (source ? firstStr(source, ["uri"]) : undefined) ??
          (typeof obj.data === "string" ? `data:${mime};base64,${obj.data}` : undefined)
        if (url) {
          parts.push({
            type: "file",
            mime,
            filename: firstStr(obj, ["filename", "name"]),
            url,
          })
        }
      }
    }
  } else if (kind === "shell") {
    const status = firstStr(map, ["status"]) ?? "completed"
    const command = firstStr(map, ["command"]) ?? ""
    const output = firstStr(map, ["output"]) ?? ""
    const exit = asInteger(map.exit)
    const failed = status === "timeout" || status === "killed" || (exit !== null && exit !== 0)
    parts.push({
      type: "tool",
      tool: "shell",
      callID: firstStr(map, ["shellID", "shell_id", "id"]) ?? "shell",
      state: {
        status: failed ? "error" : status,
        input: { command },
        ...(failed ? { error: output || status } : { output }),
      },
    })
  } else if (kind === "compaction") {
    parts.push({
      type: "compaction",
      id: firstStr(map, ["id"]),
      text: firstStr(map, ["summary", "text"]) ?? "",
    })
  } else if (kind === "system" || kind === "synthetic" || kind === "skill") {
    const text = firstStr(map, ["text"])
    if (text) parts.push({ type: "text", text })
  }
  return parts
}

/** Project an assistant `data.tokens` block into the normalized shape, or `undefined`. */
function messageTokens(m: Row): OpencodeTokens | undefined {
  const tk = m.tokens
  if (!tk || typeof tk !== "object") return undefined
  const t = tk as Row
  const cache = (t.cache && typeof t.cache === "object" ? t.cache : {}) as Row
  const input = num(t.input)
  const output = num(t.output)
  // Reasoning tokens are billed output-side; dropping them undercounts
  // thinking-heavy models (mirrors the Rust reader and the live adapter).
  const reasoning = num(t.reasoning)
  const cacheRead = num(cache.read)
  const cacheWrite = num(cache.write)
  if (!input && !output && !reasoning && !cacheRead && !cacheWrite) return undefined
  return { input, output, reasoning, cacheRead, cacheWrite }
}

/**
 * Build normalized sessions from an open DB. Exported for tests (which seed an
 * in-memory `DatabaseSync`).
 */
function isAuxiliaryTable(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower.includes("_fts") ||
    lower.startsWith("fts_") ||
    lower.startsWith("sqlite_") ||
    lower.endsWith("_vec")
  )
}

function findOrderedTables(
  tables: string[],
  exactAllowlist: readonly string[],
  fallbackPredicate: (lower: string) => boolean,
  preferLater: (lower: string) => boolean
): string[] {
  let matched = tables.filter((t) => exactAllowlist.includes(t.toLowerCase()))
  if (matched.length === 0) {
    matched = tables.filter((t) => fallbackPredicate(t.toLowerCase()))
  }
  return matched.sort(
    (a, b) => Number(preferLater(a.toLowerCase())) - Number(preferLater(b.toLowerCase()))
  )
}

function readAndMergeTables(db: SqliteDb, tableList: string[]): Row[] {
  if (tableList.length === 0) return []
  if (tableList.length === 1) return rowsAsMaps(db, tableList[0])
  const merged: Row[] = []
  const prevTablesById = new Map<string, { slot: number; updated: number }>()
  for (const tbl of tableList) {
    const currentEntries: Array<{ id: string; slot: number; updated: number }> = []
    for (const row of rowsAsMaps(db, tbl)) {
      const id = firstStr(row, ["id"])
      if (id) {
        const updated =
          nestedNum(row, "time", "updated", [
            "updated",
            "time_updated",
            "updated_at",
            "updatedAt",
          ]) ||
          nestedNum(row, "time", "created", ["created", "time_created", "created_at", "createdAt"])
        const prev = prevTablesById.get(id)
        if (prev) {
          if (updated >= prev.updated) {
            merged[prev.slot] = row
            prev.updated = updated
          }
        } else {
          currentEntries.push({ id, slot: merged.length, updated })
          merged.push(row)
        }
      } else {
        merged.push(row)
      }
    }
    for (const entry of currentEntries) {
      if (!prevTablesById.has(entry.id)) {
        prevTablesById.set(entry.id, { slot: entry.slot, updated: entry.updated })
      }
    }
  }
  return merged
}

function asInteger(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (typeof raw === "bigint") return Number(raw)
  return null
}

function partOrdinal(row: Row): number | null {
  return asInteger(row.ordinal) ?? asInteger(row.index)
}

export function buildSessions(db: SqliteDb): OpencodeSession[] {
  const tables = tableNames(db)
  const sessionTbls = findOrderedTables(
    tables,
    ["session", "sessions", "session_v2"],
    (l) =>
      l.includes("session") &&
      !l.includes("message") &&
      !l.includes("part") &&
      !l.includes("inbox") &&
      !l.includes("asset") &&
      !l.includes("codemode") &&
      !l.includes("repl"),
    (l) => l === "session_v2"
  )
  const messageTbls = findOrderedTables(
    tables,
    ["message", "messages", "session_message", "session_messages"],
    (l) => l.endsWith("_message") || l.endsWith("_messages"),
    (l) => l.includes("session_message")
  )
  const partTbls = findOrderedTables(
    tables,
    ["part", "parts", "session_part", "session_parts"],
    (l) => l.endsWith("_part") || l.endsWith("_parts"),
    (l) => l.includes("session_part")
  )

  const sessions = readAndMergeTables(db, sessionTbls)
  const messages = readAndMergeTables(db, messageTbls)
  const parts = readAndMergeTables(db, partTbls)
  const jobTbl = tables.find((table) => {
    const name = table.toLowerCase()
    return (
      name === "job" || name === "jobs" || name === "background_job" || name === "background_jobs"
    )
  })
  const jobs = jobTbl ? rowsAsMaps(db, jobTbl) : []

  const jobsBySession = new Map<string, OpencodeBackgroundJob[]>()
  for (const job of jobs) {
    const sessionId = firstStr(job, ["sessionID", "session_id", "sessionId"])
    const id = firstStr(job, ["id", "jobID", "job_id"])
    if (!sessionId || !id) continue
    const value: OpencodeBackgroundJob = {
      id,
      status: firstStr(job, ["status", "state"]),
      description: firstStr(job, ["description", "title", "name"]),
      parentId: firstStr(job, ["parentID", "parent_id", "parentId"]),
      dependencies: Array.isArray(job.dependencies)
        ? job.dependencies.filter((item): item is string => typeof item === "string")
        : Array.isArray(job.blockedBy)
          ? job.blockedBy.filter((item): item is string => typeof item === "string")
          : undefined,
      createdAt: nestedNum(job, "time", "created", ["created", "time_created"]),
      updatedAt: nestedNum(job, "time", "updated", ["updated", "time_updated"]),
      error: firstStr(job, ["error", "errorText"]),
    }
    const grouped = jobsBySession.get(sessionId) ?? []
    grouped.push(value)
    jobsBySession.set(sessionId, grouped)
  }

  // `SELECT *` gives table-scan order — sort parts by id (lexicographically
  // ordered ULIDs) and messages by createdAt for a deterministic transcript.
  const partsByMsg = new Map<
    string,
    Array<{ ordinal: number | null; pid: string; part: OpencodePart }>
  >()
  for (const p of parts) {
    const mid = firstStr(p, ["messageID", "message_id", "messageId"])
    if (!mid) continue
    const arr = partsByMsg.get(mid) ?? []
    arr.push({
      ordinal: partOrdinal(p),
      pid: firstStr(p, ["id"]) ?? "",
      part: p as unknown as OpencodePart,
    })
    partsByMsg.set(mid, arr)
  }
  for (const arr of partsByMsg.values()) {
    const allHaveOrdinal = arr.every((entry) => entry.ordinal !== null)
    arr.sort((a, b) => {
      if (allHaveOrdinal && a.ordinal !== b.ordinal) {
        return (a.ordinal as number) - (b.ordinal as number)
      }
      return a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0
    })
  }

  const msgsBySession = new Map<string, OpencodeMessage[]>()
  for (const m of messages) {
    const sid = firstStr(m, ["sessionID", "session_id", "sessionId"])
    if (!sid) continue
    const mid = firstStr(m, ["id"]) ?? ""
    const rowParts = (partsByMsg.get(mid) ?? []).map((e) => e.part)
    const msg: OpencodeMessage = {
      role: messageRole(m),
      createdAt: nestedNum(m, "time", "created", ["created", "time_created"]),
      parts: rowParts.length > 0 ? rowParts : inlinePartsFromMessage(m),
    }
    const model = extractModelString(m)
    if (model) msg.model = model
    if (typeof m.cost === "number") msg.cost = m.cost
    const tokens = messageTokens(m)
    if (tokens) msg.tokens = tokens
    const arr = msgsBySession.get(sid) ?? []
    arr.push(msg)
    msgsBySession.set(sid, arr)
  }
  for (const arr of msgsBySession.values()) {
    arr.sort((a, b) => a.createdAt - b.createdAt)
  }

  const out: OpencodeSession[] = []
  for (const s of sessions) {
    const id = firstStr(s, ["id"])
    if (!id) continue
    const created = nestedNum(s, "time", "created", ["created", "time_created"])
    const updated = nestedNum(s, "time", "updated", ["updated", "time_updated"])
    out.push({
      id,
      title: firstStr(s, ["title"]) ?? "OpenCode session",
      cwd: extractDirectory(s),
      model: extractModelString(s),
      parentId: firstStr(s, ["parentID", "parent_id", "parentId"]),
      createdAt: created,
      updatedAt: updated !== 0 ? updated : created,
      messages: msgsBySession.get(id) ?? [],
      jobs: jobsBySession.get(id),
    })
  }
  return out
}

/** Read every OpenCode session from the local SQLite store. `[]` off-support. */
export async function nodeOpencodeReader(home: string): Promise<OpencodeSession[]> {
  const dbPath = candidateDbPaths(home).find((p) => fs.existsSync(p))
  if (!dbPath) return []
  const sqlite = await loadSqlite()
  if (!sqlite) return []
  // Strictly read-only so a running OpenCode instance is never mutated.
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
  try {
    try {
      db.prepare("PRAGMA busy_timeout = 5000").all()
    } catch {
      // Best-effort pragma on read-only handles.
    }
    return buildSessions(db)
  } finally {
    try {
      db.close()
    } catch {
      // Best-effort close.
    }
  }
}
