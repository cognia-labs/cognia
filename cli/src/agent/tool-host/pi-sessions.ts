/**
 * List the sessions Pi keeps on disk, for the `list_pi_sessions` host command.
 *
 * Pi's RPC protocol has no "list sessions" command (`switch_session` takes a
 * path the caller is expected to already know), and the adapter runs in the
 * renderer under static export, so it cannot look for itself. This is the
 * host's answer, and it deliberately mirrors what Pi's own `SessionManager.list`
 * does rather than inventing a second notion of "a session":
 *
 *   - the store is `$PI_CODING_AGENT_SESSION_DIR`, else `$PI_CODING_AGENT_DIR`
 *     (default `~/.pi/agent`) `/sessions/` — the rule the desktop's vendor-root
 *     table (`crates/cognia-agents/src/paths.rs`) and the session importer use
 *   - one sub-directory per working directory, named by Pi's own encoding
 *     (`--` + path with `/`, `\` and `:` replaced by `-` + `--`)
 *   - one `.jsonl` file per session whose first line is the header
 *     (`{"type":"session","id":...,"cwd":...,"timestamp":...}`)
 *   - the display name, when set, is the LAST `session_info` entry
 *
 * Only headers and names are read. Message bodies never leave this function,
 * and nothing here writes: listing must not be a way for Cognia to touch Pi's
 * store.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export interface PiSessionRecord {
  id: string
  cwd?: string
  name?: string
  createdAt?: string
  updatedAt?: string
}

/** Bytes of a file scanned per chunk for the header line before giving up on it. */
const HEADER_CHUNK_BYTES = 64 * 1024
const MAX_HEADER_BYTES = 1024 * 1024
/** Files larger than this keep their header but skip the name scan. */
const NAME_SCAN_LIMIT = 16 * 1024 * 1024

function canonicalPath(value: string): string {
  const resolved = path.resolve(value)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function isMissingDirError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

function expandLeadingTilde(value: string): string {
  const trimmed = value.trim()
  if (trimmed === "~") return os.homedir()
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function piAgentDir(env: Record<string, string | undefined> = process.env): string {
  const override = env.PI_CODING_AGENT_DIR?.trim()
  return override ? expandLeadingTilde(override) : path.join(os.homedir(), ".pi", "agent")
}

/**
 * Pi's session store: `$PI_CODING_AGENT_SESSION_DIR` relocates it independently
 * of the agent dir; otherwise it is `<agent dir>/sessions`.
 */
export function piSessionsRoot(
  env: Record<string, string | undefined> = process.env,
  agentDir: string = piAgentDir(env)
): string {
  const override = env.PI_CODING_AGENT_SESSION_DIR?.trim()
  return override
    ? expandLeadingTilde(override)
    : path.join(expandLeadingTilde(agentDir), "sessions")
}

/** Pi's session directory name for a working directory (`session-manager.js`). */
export function piSessionDirName(cwd: string): string {
  const resolved = path.resolve(expandLeadingTilde(cwd))
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

function cwdsMatch(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

interface SessionHeader {
  id: string
  cwd?: string
  timestamp?: string
}

function readSettingsSessionDir(settingsPath: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>
    const value = typeof parsed?.sessionDir === "string" ? parsed.sessionDir.trim() : ""
    return value || undefined
  } catch {
    return undefined
  }
}

function resolveSettingsSessionDir(raw: string, cwd?: string): string | undefined {
  const expanded = expandLeadingTilde(raw)
  if (path.isAbsolute(expanded)) return expanded
  return cwd ? path.resolve(cwd, expanded) : undefined
}

function classifyHeaderLine(
  line: string
): { kind: "session"; header: SessionHeader } | { kind: "non-session" } | { kind: "malformed" } {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { kind: "malformed" }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "non-session" }
  }
  const obj = parsed as Record<string, unknown>
  if (obj.type !== "session" || typeof obj.id !== "string" || !obj.id) {
    return { kind: "non-session" }
  }
  return {
    kind: "session",
    header: {
      id: obj.id,
      ...(typeof obj.cwd === "string" ? { cwd: obj.cwd } : {}),
      ...(typeof obj.timestamp === "string" ? { timestamp: obj.timestamp } : {}),
    },
  }
}

function readHeader(file: string): SessionHeader | null {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, "r")
    let carry = ""
    let total = 0
    while (total < MAX_HEADER_BYTES) {
      const buffer = Buffer.alloc(Math.min(HEADER_CHUNK_BYTES, MAX_HEADER_BYTES - total))
      const read = fs.readSync(fd, buffer, 0, buffer.length, total)
      if (read <= 0) break
      total += read
      carry += buffer.subarray(0, read).toString("utf8")
      let nl: number
      while ((nl = carry.indexOf("\n")) >= 0) {
        const line = carry.slice(0, nl).trim()
        carry = carry.slice(nl + 1)
        if (!line) continue
        // Match Pi's `readSessionHeader`: skip blank/malformed lines, stop on
        // the first valid non-session JSON line (linear O(N), never O(N^2)).
        const verdict = classifyHeaderLine(line)
        if (verdict.kind === "session") return verdict.header
        if (verdict.kind === "non-session") return null
      }
    }
    const tail = carry.trim()
    if (tail) {
      const verdict = classifyHeaderLine(tail)
      if (verdict.kind === "session") return verdict.header
    }
    return null
  } catch (error) {
    if (isMissingDirError(error)) return null
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function parseTimestampMs(raw: unknown): { ms: number; iso: string } | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const dt = new Date(raw)
    if (!Number.isNaN(dt.getTime())) return { ms: dt.getTime(), iso: dt.toISOString() }
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim())
    if (!Number.isNaN(ms)) return { ms, iso: new Date(ms).toISOString() }
  }
  return undefined
}

/**
 * Scan the last `session_info` display name (empty/whitespace clears it) and
 * the latest user/assistant message timestamp (matching Pi's `buildSessionInfo`,
 * compared numerically in epoch ms so timezone offsets / precision never misorder).
 */
function readMetadata(file: string, size: number): { name?: string; lastMessageTs?: string } {
  if (size > NAME_SCAN_LIMIT) return {}
  let name: string | undefined
  let lastMessage: { ms: number; iso: string } | undefined
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return {}
  }
  for (const line of text.split("\n")) {
    const checkInfo = line.includes('"session_info"')
    const checkMsg = line.includes('"message"')
    if (!checkInfo && !checkMsg) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (checkInfo && parsed.type === "session_info") {
        const trimmed = typeof parsed.name === "string" ? parsed.name.trim() : ""
        name = trimmed || undefined
      } else if (checkMsg && parsed.type === "message") {
        const msg = parsed.message as Record<string, unknown> | undefined
        if (msg?.role === "user" || msg?.role === "assistant") {
          const ts = parseTimestampMs(msg.timestamp) ?? parseTimestampMs(parsed.timestamp)
          if (ts && (!lastMessage || ts.ms > lastMessage.ms)) lastMessage = ts
        }
      }
    } catch {
      // A torn trailing line is neither a name nor a timestamp.
    }
  }
  return { name, lastMessageTs: lastMessage?.iso }
}

function listDir(
  dir: string,
  cwdFilter: { resolved: string; canonical: string } | undefined
): PiSessionRecord[] {
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch (error) {
    if (isMissingDirError(error)) return []
    throw error
  }
  const records: PiSessionRecord[] = []
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue
    const file = path.join(dir, entry)
    let stat: fs.Stats
    try {
      stat = fs.statSync(file)
    } catch (error) {
      if (isMissingDirError(error)) continue
      throw error
    }
    if (!stat.isFile()) continue
    const header = readHeader(file)
    if (!header) continue
    if (cwdFilter) {
      if (!header.cwd) continue
      const headerResolved = path.resolve(expandLeadingTilde(header.cwd))
      const headerCanonical = canonicalPath(expandLeadingTilde(header.cwd))
      if (
        !cwdsMatch(headerResolved, cwdFilter.resolved) &&
        !cwdsMatch(headerCanonical, cwdFilter.canonical)
      ) {
        continue
      }
    }
    const { name, lastMessageTs } = readMetadata(file, stat.size)
    const headerTs = parseTimestampMs(header.timestamp)?.iso
    records.push({
      id: header.id,
      ...(header.cwd ? { cwd: header.cwd } : {}),
      ...(name ? { name } : {}),
      ...(header.timestamp ? { createdAt: header.timestamp } : {}),
      updatedAt: lastMessageTs ?? headerTs ?? stat.mtime.toISOString(),
    })
  }
  return records
}

/**
 * Sessions for one working directory, or for every directory when `cwd` is
 * absent. Newest activity first.
 *
 * When a custom `sessionDir` (`options.sessionDir` or `PI_CODING_AGENT_SESSION_DIR`)
 * is active, Pi stores `.jsonl` files flat directly inside that directory
 * (filtering by `header.cwd`) rather than under `--<encoded-cwd>--/` subdirs.
 */
export function listPiSessions(
  options: {
    cwd?: string
    agentDir?: string
    sessionDir?: string
    env?: Record<string, string | undefined>
  } = {}
): PiSessionRecord[] {
  const explicitSessionDir = options.sessionDir?.trim()
  const explicitAgentDir = options.agentDir?.trim()
  const env = options.env ?? process.env
  // Explicit per-agent overrides match Rust (`src-tauri/src/pi_sessions.rs`):
  // `sessionDir` wins first; an explicit `agentDir` with no explicit `env`
  // uses `<agentDir>/sessions` rather than letting an unrelated host
  // `PI_CODING_AGENT_SESSION_DIR` shadow it.
  const envSessionDir =
    explicitSessionDir || (explicitAgentDir && options.env === undefined)
      ? undefined
      : env.PI_CODING_AGENT_SESSION_DIR?.trim()
  const expandedCwd = options.cwd ? expandLeadingTilde(options.cwd) : undefined
  const resolvedAgentDir = expandLeadingTilde(explicitAgentDir || piAgentDir(env))
  const projectSettingsSessionDir = expandedCwd
    ? readSettingsSessionDir(path.join(expandedCwd, ".pi", "settings.json"))
    : undefined
  const globalSettingsSessionDir = readSettingsSessionDir(
    path.join(resolvedAgentDir, "settings.json")
  )
  const settingsSessionDir =
    (projectSettingsSessionDir
      ? resolveSettingsSessionDir(projectSettingsSessionDir, expandedCwd)
      : undefined) ??
    (globalSettingsSessionDir
      ? resolveSettingsSessionDir(globalSettingsSessionDir, expandedCwd)
      : undefined)

  const isCustomSessionDir = Boolean(explicitSessionDir || envSessionDir || settingsSessionDir)
  const root = explicitSessionDir
    ? expandLeadingTilde(explicitSessionDir)
    : envSessionDir
      ? expandLeadingTilde(envSessionDir)
      : settingsSessionDir
        ? settingsSessionDir
        : path.join(resolvedAgentDir, "sessions")

  const seen = new Set<string>()
  const records: PiSessionRecord[] = []
  const pushUnique = (batch: PiSessionRecord[]) => {
    for (const record of batch) {
      if (seen.has(record.id)) continue
      seen.add(record.id)
      records.push(record)
    }
  }

  if (expandedCwd) {
    const resolved = path.resolve(expandedCwd)
    const canonical = canonicalPath(expandedCwd)
    let readlinkResolved: string | undefined
    try {
      readlinkResolved = path.resolve(path.dirname(resolved), fs.readlinkSync(resolved))
    } catch {
      readlinkResolved = undefined
    }
    const filter = { resolved, canonical }
    if (isCustomSessionDir) {
      pushUnique(listDir(root, filter))
    }
    const candidateDirs = [
      piSessionDirName(resolved),
      piSessionDirName(canonical),
      ...(readlinkResolved ? [piSessionDirName(readlinkResolved)] : []),
    ]
    const dirs = [...new Set(candidateDirs)]
    for (const dirName of dirs) {
      pushUnique(listDir(path.join(root, dirName), filter))
    }
    if (records.length === 0 && resolved !== canonical) {
      let allDirs: string[]
      try {
        allDirs = fs.readdirSync(root)
      } catch (error) {
        if (isMissingDirError(error)) allDirs = []
        else throw error
      }
      for (const dirName of allDirs) {
        if (dirs.includes(dirName)) continue
        pushUnique(listDir(path.join(root, dirName), filter))
      }
    }
  } else {
    if (isCustomSessionDir) {
      pushUnique(listDir(root, undefined))
    }
    let dirs: fs.Dirent[]
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true })
    } catch (error) {
      if (isMissingDirError(error)) dirs = []
      else throw error
    }
    for (const entry of dirs) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      pushUnique(listDir(path.join(root, entry.name), undefined))
    }
  }
  return records.sort((a, b) => {
    const aMs = parseTimestampMs(a.updatedAt)?.ms ?? Number.NEGATIVE_INFINITY
    const bMs = parseTimestampMs(b.updatedAt)?.ms ?? Number.NEGATIVE_INFINITY
    return bMs - aMs || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")
  })
}
