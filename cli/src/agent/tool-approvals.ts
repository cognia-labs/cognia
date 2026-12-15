/**
 * Persistent "Allow always" store for tool approvals, saved to
 * `~/.cognia/tool-approvals.json`.
 *
 * The desktop remembers the user's "always allow" choices in its settings store;
 * the standalone CLI had no equivalent, so picking "Allow always" only allowed
 * that single call and the same tool prompted again on its next use. This module
 * gives the CLI the same memory: when the user picks "Allow always", the tool's
 * namespaced name is recorded here and merged into `suppressApprovalForTools` on
 * every subsequent turn (and future launches), so it never prompts again.
 *
 * Each approval can carry an optional **TTL** (`expiresAt`) and **cwd scope**
 * (`cwd`) so a broad tool like `bash` isn't trusted forever, everywhere, after a
 * single "Allow always". The on-disk shape is the richer
 * `{ "approvals": [{ tool, cwd?, expiresAt? }] }`.
 *
 * Names are the gate's namespaced form (`mcp__cognia-tools__<name>`), matching
 * `lib/settings/builtin-tools.ts:namespaced()` and what the sidecar emits on a
 * `permission_request`.
 */
import nodeFs from "node:fs"
import path from "node:path"

export interface ToolApprovalsFs {
  exists(path: string): boolean
  readText(path: string): string
  writeText(path: string, data: string): void
}

export type ToolRuleEffect = "allow" | "deny" | "ask"

/** One persisted approval or layered rule, optionally scoped to a cwd and/or an expiry (P62). */
export interface ToolApprovalEntry {
  tool: string
  /** Layered rule effect; defaults to `"allow"` for backward compatibility. */
  effect?: ToolRuleEffect
  /** When set, the approval only applies while running in this directory. */
  cwd?: string
  /** Epoch-ms expiry; the approval is ignored once `Date.now()` passes it. */
  expiresAt?: number
}

const defaultFs: ToolApprovalsFs = {
  exists: (p) => nodeFs.existsSync(p),
  readText: (p) => nodeFs.readFileSync(p, "utf8"),
  writeText: (p, data) => {
    nodeFs.mkdirSync(path.dirname(p), { recursive: true })
    nodeFs.writeFileSync(p, data, "utf8")
  },
}

export function toolApprovalsPath(home: string): string {
  return path.join(home, "tool-approvals.json")
}

/** All persisted approval entries (raw — includes expired / other-cwd). */
export function readToolApprovalEntries(
  home: string,
  fs: ToolApprovalsFs = defaultFs
): ToolApprovalEntry[] {
  const file = toolApprovalsPath(home)
  if (!fs.exists(file)) return []
  try {
    const parsed = JSON.parse(fs.readText(file)) as { approvals?: unknown }
    const out: ToolApprovalEntry[] = []
    if (Array.isArray(parsed.approvals)) {
      for (const e of parsed.approvals) {
        if (e && typeof e === "object" && typeof (e as ToolApprovalEntry).tool === "string") {
          const { tool, effect, cwd, expiresAt } = e as ToolApprovalEntry
          out.push({
            tool,
            ...(effect === "allow" || effect === "deny" || effect === "ask" ? { effect } : {}),
            ...(typeof cwd === "string" ? { cwd } : {}),
            ...(typeof expiresAt === "number" ? { expiresAt } : {}),
          })
        }
      }
    }
    return out
  } catch {
    return []
  }
}

function isLive(entry: ToolApprovalEntry, now: number, cwd?: string): boolean {
  if (typeof entry.expiresAt === "number" && now >= entry.expiresAt) return false
  // A cwd-scoped entry only applies in its directory; unscoped entries are global.
  if (
    entry.cwd !== undefined &&
    (cwd === undefined || path.resolve(entry.cwd) !== path.resolve(cwd))
  )
    return false
  return true
}

/**
 * The set of tools effectively always-allowed right now: expired entries are
 * dropped, and (when `cwd` is supplied) cwd-scoped entries that don't match are
 * dropped too. Returns the gate's namespaced names so it can union straight into
 * `suppressApprovalForTools`.
 */
export function readToolApprovals(
  home: string,
  fs: ToolApprovalsFs = defaultFs,
  cwd?: string
): Set<string> {
  const now = Date.now()
  // Only `"allow"` entries belong in `suppressApprovalForTools`; `"deny"` and
  // `"ask"` rules must NEVER be auto-approved.
  const live = readToolApprovalEntries(home, fs).filter(
    (e) => isLive(e, now, cwd) && (e.effect ?? "allow") === "allow"
  )
  return new Set(live.map((e) => e.tool))
}

function writeEntries(home: string, entries: ToolApprovalEntry[], fs: ToolApprovalsFs): void {
  fs.writeText(toolApprovalsPath(home), JSON.stringify({ approvals: entries }, null, 2))
}

/**
 * Record a tool as always-allowed and persist. `opts.cwd` scopes it to a
 * directory; `opts.ttlMs` expires it after a duration. Re-adding a tool replaces
 * its prior entry (so the newest scope/TTL wins). Returns the live name set.
 */
export function addToolApproval(
  home: string,
  toolName: string,
  fs: ToolApprovalsFs = defaultFs,
  opts: { cwd?: string; ttlMs?: number } = {}
): Set<string> {
  const entries = readToolApprovalEntries(home, fs).filter(
    (e) => e.tool !== toolName || e.cwd !== opts.cwd
  )
  entries.push({
    tool: toolName,
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(typeof opts.ttlMs === "number" ? { expiresAt: Date.now() + opts.ttlMs } : {}),
  })
  writeEntries(home, entries, fs)
  return readToolApprovals(home, fs, opts.cwd)
}

/**
 * Forget a single tool's approval. Returns true when an entry was removed.
 */
export function removeToolApproval(
  home: string,
  toolName: string,
  fs: ToolApprovalsFs = defaultFs
): boolean {
  const entries = readToolApprovalEntries(home, fs)
  const next = entries.filter((e) => e.tool !== toolName)
  if (next.length === entries.length) return false
  writeEntries(home, next, fs)
  return true
}

/**
 * Match a persisted permission rule against a concrete approval key (P62).
 * Supports:
 * - exact match (`Bash(git status)` === `Bash(git status)`)
 * - Claude Code prefix glob (`Bash(pnpm test:*)` matches `Bash(pnpm test foo.ts)`)
 * - wildcard globs (`Edit(src/**)` / `Read(.env*)`)
 * - bare tool matching (`Bash` matches `mcp__cognia-tools__Bash` and vice versa)
 */
export function matchApprovalRule(rule: string, candidate: string): boolean {
  if (rule === candidate) return true
  const stripNs = (s: string) =>
    s.startsWith("mcp__cognia-tools__") ? s.slice("mcp__cognia-tools__".length) : s
  const r = stripNs(rule)
  const c = stripNs(candidate)
  if (r === c) return true

  const parse = (s: string): { tool: string; scope?: string } => {
    const open = s.indexOf("(")
    if (open > 0 && s.endsWith(")")) {
      return { tool: s.slice(0, open), scope: s.slice(open + 1, -1) }
    }
    return { tool: s }
  }
  const pr = parse(r)
  const pc = parse(c)
  if (pr.tool.toLowerCase() !== pc.tool.toLowerCase()) return false
  if (pr.scope === undefined) return true
  if (pc.scope === undefined) return false

  // `prefix:*` syntax (Claude Code convention: matches `prefix` or `prefix ...`).
  if (pr.scope.endsWith(":*")) {
    const prefix = pr.scope.slice(0, -2)
    return pc.scope === prefix || pc.scope.startsWith(`${prefix} `)
  }
  if (pr.scope.includes("*")) {
    const escaped = pr.scope
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, ".*")
      .replace(/\*/g, "[^/]*")
    return new RegExp(`^${escaped}$`).test(pc.scope)
  }
  return pr.scope === pc.scope
}

/**
 * Evaluate layered permission rules with strict precedence: `deny` > `ask` > `allow` (P62).
 */
export function evaluateToolRules(
  entries: readonly ToolApprovalEntry[],
  candidateKey: string,
  opts: { cwd?: string; now?: number } = {}
): ToolRuleEffect | null {
  const now = opts.now ?? Date.now()
  let best: ToolRuleEffect | null = null
  for (const entry of entries) {
    if (!isLive(entry, now, opts.cwd)) continue
    if (!matchApprovalRule(entry.tool, candidateKey)) continue
    const effect: ToolRuleEffect = entry.effect ?? "allow"
    if (effect === "deny") return "deny"
    if (effect === "ask") best = "ask"
    else if (best === null) best = "allow"
  }
  return best
}

/**
 * Forget every persisted "Allow always" choice (writes an empty list). Returns
 * how many were cleared so the caller can report it. The next turn re-resolves
 * options, so the cleared tools start prompting again.
 */
export function clearToolApprovals(home: string, fs: ToolApprovalsFs = defaultFs): number {
  const count = readToolApprovalEntries(home, fs).length
  writeEntries(home, [], fs)
  return count
}
