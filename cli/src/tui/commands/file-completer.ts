import { spawn } from "node:child_process"
import { setImmediate as yieldToInput } from "node:timers/promises"
import ignore, { type Ignore } from "ignore"
import fs from "node:fs"
import path from "node:path"
import { fuzzyScore, NO_MATCH } from "../runtime/fuzzy-filter"

/**
 * `@path` file-path completion for the composer. Pure single-directory path
 * completion uses an injected `listDir`; repo-wide recursive fuzzy search
 * (`searchRepoFiles`) uses `rg --files` (respecting `.gitignore`) with a
 * gitignore-aware async walk fallback and short TTL cache.
 */
export interface DirEntry {
  name: string
  isDir: boolean
}

export type ListDir = (dir: string) => DirEntry[]

const REPO_FILE_CACHE_TTL_MS = 30_000
const REPO_FILE_CACHE_MAX_REPOS = 8
interface FileIndex {
  files: Promise<string[]>
  controller: AbortController
  expires: number
}
const indexes = new Map<string, FileIndex>()

/** rg is optional on installed CLIs. Apply the closest matching rule before
 * visiting a child, including negations in nested .gitignore files. */
export async function walkRepoFiles(root: string, signal: AbortSignal): Promise<string[]> {
  const paths: string[] = []
  type Rules = { prefix: string; matcher: Ignore }[]
  async function visit(prefix: string, parent: Rules) {
    if (signal.aborted) return
    const dir = path.join(root, prefix)
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    let rules = parent
    for (const name of [".gitignore", ".ignore", ".rgignore"]) {
      if (!entries.some((e) => e.isFile() && e.name === name)) continue
      const matcher = ignore().add(await fs.promises.readFile(path.join(dir, name), "utf8"))
      rules = [{ prefix, matcher }, ...rules]
    }
    for (const entry of entries) {
      if (signal.aborted) return
      if (entry.name.startsWith(".")) continue
      const rel = prefix + entry.name + (entry.isDirectory() ? "/" : "")
      let skipped = false
      for (const { prefix: base, matcher } of rules) {
        const match = matcher.test(rel.slice(base.length))
        if (match.unignored || match.ignored) {
          skipped = match.ignored
          break
        }
      }
      if (skipped) continue
      if (entry.isDirectory()) await visit(rel, rules)
      else if (entry.isFile()) paths.push(rel)
    }
  }
  await visit("", [])
  return paths
}

async function scan(cwd: string, signal: AbortSignal): Promise<string[]> {
  const paths: string[] = []
  // NUL records preserve whitespace. Consume chunks as they arrive so one
  // large repository cannot overflow a child_process output buffer.
  const child = spawn("rg", ["--files", "--null", "--no-require-git", "--color=never"], {
    cwd,
    signal,
    stdio: ["ignore", "pipe", "ignore"],
  })
  let tail = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    const records = (tail + chunk).split("\0")
    tail = records.pop()!
    for (const record of records)
      paths.push(path.sep === "/" ? record : record.replaceAll(path.sep, "/"))
  })
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject)
      child.on("close", resolve)
    })
    if (signal.aborted) return []
    // Exit 1 means no files matched. Never walk ignored files on an empty scan.
    if (code === 0 || code === 1) return paths
  } catch (err) {
    if (signal.aborted) return []
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  return walkRepoFiles(cwd, signal)
}

export function invalidateRepoFileCache(cwd?: string): void {
  for (const key of cwd === undefined ? indexes.keys() : [path.resolve(cwd)]) {
    indexes.get(key)?.controller.abort()
    indexes.delete(key)
  }
}

/** One traversal per workspace, shared by successive queries. Invalidating
 * detaches the old promise so its completion cannot overwrite a new index. */
export function listRepoFiles(cwd: string, now = Date.now()): Promise<string[]> {
  const key = path.resolve(cwd)
  const cached = indexes.get(key)
  if (cached && cached.expires > now) {
    indexes.delete(key)
    indexes.set(key, cached)
    return cached.files
  }
  const controller = new AbortController()
  const entry: FileIndex = {
    controller,
    expires: Infinity,
    files: scan(key, controller.signal).then(
      (files) => {
        entry.expires = Date.now() + REPO_FILE_CACHE_TTL_MS
        return files
      },
      (error) => {
        if (indexes.get(key) === entry) indexes.delete(key)
        throw error
      }
    ),
  }
  indexes.delete(key)
  indexes.set(key, entry)
  if (indexes.size > REPO_FILE_CACHE_MAX_REPOS)
    invalidateRepoFileCache(indexes.keys().next().value!)
  return entry.files
}

/** Keep the best N across the full index. Yield between batches and stop
 * ranking when a newer query replaces this one. Preserve scan order on ties. */
export async function searchRepoFiles(
  cwd: string,
  query: string,
  limit = 30,
  filesOverride?: readonly string[],
  signal?: AbortSignal
): Promise<string[]> {
  const q = query.trim()
  if (!q || limit <= 0) return []
  const files = filesOverride ?? (await listRepoFiles(cwd))
  const top: { file: string; score: number }[] = []
  for (let i = 0; i < files.length; i++) {
    if (i && i % 1024 === 0) await yieldToInput()
    if (signal?.aborted) return []
    const file = files[i]
    const score = Math.max(fuzzyScore(q, path.posix.basename(file)), fuzzyScore(q, file))
    if (score === NO_MATCH || (top.length === limit && score <= top[limit - 1].score)) continue
    let at = top.length
    while (at && top[at - 1].score < score) at--
    top.splice(at, 0, { file, score })
    if (top.length > limit) top.pop()
  }
  return top.map((hit) => "@" + hit.file)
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
