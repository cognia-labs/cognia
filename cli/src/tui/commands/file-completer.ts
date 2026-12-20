import { execFile, execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fuzzyFilter } from "../runtime/fuzzy-filter"

/**
 * `@path` file-path completion for the composer. Pure single-directory path
 * completion uses an injected `listDir`; repo-wide recursive fuzzy search
 * (`searchRepoFiles`) uses `rg --files` (respecting `.gitignore`) with a
 * bounded fs walk fallback and short TTL cache.
 */
export interface DirEntry {
  name: string
  isDir: boolean
}

export type ListDir = (dir: string) => DirEntry[]

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "out",
  ".cache",
  "target",
  "__pycache__",
  ".venv",
])
const REPO_FILE_CACHE_TTL_MS = 30_000
const REPO_FILE_MAX_ENTRIES = 8_000
const REPO_FILE_CACHE_MAX_REPOS = 8
const repoFileCache = new Map<string, { files: string[]; at: number }>()
const refreshingRepos = new Set<string>()
let repoCacheGeneration = 0

function isTimeoutError(error: unknown): boolean {
  const err = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null
  return Boolean(err && (err.code === "ETIMEDOUT" || (err.killed && err.signal === "SIGTERM")))
}

function storeCachedRepoFiles(key: string, files: string[], at: number, gen: number): void {
  if (gen !== repoCacheGeneration) return
  repoFileCache.delete(key)
  repoFileCache.set(key, { files, at })
  if (repoFileCache.size > REPO_FILE_CACHE_MAX_REPOS) {
    const oldest = repoFileCache.keys().next().value
    if (oldest !== undefined) repoFileCache.delete(oldest)
  }
}

function parseRgFilesOutput(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\\/g, "/").trim())
    .filter(Boolean)
    .slice(0, REPO_FILE_MAX_ENTRIES)
}

async function walkRepoFilesAsync(root: string): Promise<string[]> {
  const out: string[] = []
  const stack = [""]
  while (stack.length > 0 && out.length < REPO_FILE_MAX_ENTRIES) {
    const rel = stack.pop()!
    const abs = rel ? path.join(root, rel) : root
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (out.length >= REPO_FILE_MAX_ENTRIES) break
      if (entry.name.startsWith(".") && entry.name !== ".cognia" && entry.name !== ".claude")
        continue
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) stack.push(nextRel)
      } else if (entry.isFile()) {
        out.push(nextRel)
      }
    }
  }
  return out
}

function scheduleBackgroundRepoRefresh(key: string): void {
  if (refreshingRepos.has(key)) return
  refreshingRepos.add(key)
  const gen = repoCacheGeneration
  execFile(
    "rg",
    ["--files", "--color=never"],
    {
      cwd: key,
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 4 * 1024 * 1024,
    },
    (error, stdout) => {
      if (!error && typeof stdout === "string") {
        storeCachedRepoFiles(key, parseRgFilesOutput(stdout), Date.now(), gen)
        refreshingRepos.delete(key)
        return
      }
      // On non-timeout errors (missing rg, exit 2, ignore errors), fall back asynchronously.
      if (!isTimeoutError(error)) {
        void walkRepoFilesAsync(key)
          .then((files) => storeCachedRepoFiles(key, files, Date.now(), gen))
          .finally(() => refreshingRepos.delete(key))
        return
      }
      refreshingRepos.delete(key)
    }
  )
}

/** Clear cached recursive file indices (called on `/reload` or tests). */
export function invalidateRepoFileCache(cwd?: string): void {
  repoCacheGeneration += 1
  if (cwd === undefined) repoFileCache.clear()
  else repoFileCache.delete(path.resolve(cwd))
}

function walkRepoFilesFallback(root: string): string[] {
  const out: string[] = []
  const stack = [""]
  while (stack.length > 0 && out.length < REPO_FILE_MAX_ENTRIES) {
    const rel = stack.pop()!
    const abs = rel ? path.join(root, rel) : root
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (out.length >= REPO_FILE_MAX_ENTRIES) break
      if (entry.name.startsWith(".") && entry.name !== ".cognia" && entry.name !== ".claude")
        continue
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) stack.push(nextRel)
      } else if (entry.isFile()) {
        out.push(nextRel)
      }
    }
  }
  return out
}

/** List repository files under `cwd` (respecting `.gitignore` via `rg --files`
 * when available, falling back to a bounded fs walk). Uses stale-while-revalidate
 * caching (30s TTL, LRU-bounded) so expired caches never freeze the TUI on keystrokes. */
export function listRepoFiles(cwd: string, now = Date.now()): string[] {
  const key = path.resolve(cwd)
  const cached = repoFileCache.get(key)
  if (cached) {
    if (now - cached.at < REPO_FILE_CACHE_TTL_MS) return cached.files
    // Stale-while-revalidate: serve immediately and refresh off the event loop.
    scheduleBackgroundRepoRefresh(key)
    return cached.files
  }
  let files: string[]
  const gen = repoCacheGeneration
  try {
    const raw = execFileSync("rg", ["--files", "--color=never"], {
      cwd: key,
      encoding: "utf8",
      timeout: 800,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    })
    files = parseRgFilesOutput(raw)
  } catch (error) {
    // Only skip the synchronous fs fallback when `rg` actually timed out;
    // for missing `rg` or non-timeout errors (e.g. empty/permission exit 1/2),
    // still fall back cleanly.
    if (isTimeoutError(error)) {
      files = []
      scheduleBackgroundRepoRefresh(key)
    } else {
      files = walkRepoFilesFallback(key)
    }
  }
  storeCachedRepoFiles(key, files, now, gen)
  return files
}

/** Recursive fuzzy search across `cwd`, returning `@<relPath>` matches ranked
 * by `fuzzyFilter` (basename prioritized over full path, P31). */
export function searchRepoFiles(
  cwd: string,
  query: string,
  limit = 30,
  filesOverride?: readonly string[]
): string[] {
  const q = query.trim()
  if (!q) return []
  const files = filesOverride ? [...filesOverride] : listRepoFiles(cwd)
  const ranked = fuzzyFilter(files, q, (file) => [path.posix.basename(file), file])
  return ranked.slice(0, limit).map((file) => `@${file}`)
}

/** Split a `@`-token into the directory to list and the prefix to match. */
export function splitToken(token: string): { dir: string; prefix: string } {
  const body = token.startsWith("@") ? token.slice(1) : token
  const slash = body.lastIndexOf("/")
  if (slash < 0) return { dir: ".", prefix: body }
  return { dir: body.slice(0, slash) || "/", prefix: body.slice(slash + 1) }
}

/**
 * Completions for a path token, each prefixed with `sigil` so it inserts ready
 * to use. The `@` composer reference uses the default sigil; the bash-mode
 * completer ({@link ../commands/bash-completer}) passes `""` for bare paths.
 *
 * Matching is case-insensitive (so `S` finds `src/`), and dotfiles are hidden
 * unless the prefix itself starts with `.` (so a bare prefix skips `.git`/`.env`
 * noise but `.` reveals them). Directories sort first, then alphabetically.
 */
export function completePath(token: string, listDir: ListDir, sigil = "@"): string[] {
  const { dir, prefix } = splitToken(token)
  let entries: DirEntry[]
  try {
    entries = listDir(dir)
  } catch {
    return []
  }
  const base = dir === "." ? "" : dir.replace(/\/$/, "") + "/"
  const lowerPrefix = prefix.toLowerCase()
  const wantsHidden = prefix.startsWith(".")
  return entries
    .filter((e) => {
      if (!wantsHidden && e.name.startsWith(".")) return false
      return e.name.toLowerCase().startsWith(lowerPrefix)
    })
    .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
    .map((e) => sigil + base + e.name + (e.isDir ? "/" : ""))
}

/** Completions for an `@`-token: thin wrapper over {@link completePath}. */
export function completeAtPath(token: string, listDir: ListDir): string[] {
  return completePath(token, listDir, "@")
}
