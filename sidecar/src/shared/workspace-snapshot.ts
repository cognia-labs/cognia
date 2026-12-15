// Fast, strictly-budgeted dynamic workspace startup snapshot for `SessionStart`
// injection (startup, resume, and external-agent handoffs).
//
// Design principles:
//   - Only emits for actual project/repository directories (skips empty/non-repo
//     directories so plain chats pay zero extra startup tokens).
//   - Never duplicates static instruction files (`AGENTS.md`, `CLAUDE.md`) —
//     only notes their presence alongside live repo state (branch, HEAD, dirty
//     count, top-level layout, key manifests).
//   - Hard wall-clock deadline (`timeoutMs`, default 150 ms) and character
//     budget (`maxChars`, default 1,500 chars ≈ 375 tokens) so SessionStart
//     stays fast and bounded even on huge monorepos or slow disks.

import { execFile } from "node:child_process"
import fsp from "node:fs/promises"
import path from "node:path"

export const DEFAULT_SNAPSHOT_MAX_CHARS = 1_500
export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 150
export const DEFAULT_SNAPSHOT_MAX_ENTRIES = 24

const IGNORED_TOP_LEVEL = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "out",
  "target",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
])

const PROJECT_MANIFESTS = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "Makefile",
  "CMakeLists.txt",
  "pom.xml",
  "build.gradle",
  "AGENTS.md",
  "CLAUDE.md",
])

export type StartupSnapshotSource = "startup" | "resume" | "external"

export interface WorkspaceSnapshotOptions {
  source?: StartupSnapshotSource | undefined
  maxChars?: number | undefined
  timeoutMs?: number | undefined
  maxEntries?: number | undefined
  signal?: AbortSignal | undefined
  /** Injectable git command runner for deterministic tests. */
  runGit?:
    | ((
        cwd: string,
        args: string[],
        timeoutMs: number,
        signal?: AbortSignal
      ) => Promise<string | null>)
    | undefined
}

export interface WorkspaceStartupSnapshot {
  text: string
  truncated: boolean
  isGitRepo: boolean
  branch: string | null
  head: string | null
  dirtyFiles: number | null
  topLevelCount: number
  manifests: string[]
  elapsedMs: number
}

function defaultRunGit(
  cwd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null)
      return
    }
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      },
      (err, stdout) => {
        if (err) {
          resolve(null)
          return
        }
        resolve(stdout.trim())
      }
    )
  })
}

function capSnapshot(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  const note = "\n… (startup snapshot truncated to budget)"
  const keep = Math.max(0, maxChars - note.length)
  return { text: `${text.slice(0, keep)}${note}`, truncated: true }
}

/**
 * Build a fast, budgeted dynamic startup snapshot for `cwd`, or `null` when
 * `cwd` is absent, unreadable, aborted, or not a recognizable project/repo.
 */
export async function buildWorkspaceStartupSnapshot(
  cwd: string | undefined,
  options: WorkspaceSnapshotOptions = {}
): Promise<WorkspaceStartupSnapshot | null> {
  if (!cwd) return null
  if (options.signal?.aborted) return null
  const started = Date.now()
  const maxChars = Math.max(120, options.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS)
  const timeoutMs = Math.max(20, options.timeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS)
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_SNAPSHOT_MAX_ENTRIES)
  const source = options.source ?? "startup"
  const runGit = options.runGit ?? defaultRunGit

  let dirents: Array<{ name: string; isDirectory(): boolean }>
  try {
    dirents = await fsp.readdir(cwd, { withFileTypes: true })
  } catch {
    return null
  }

  const names = new Set(dirents.map((d) => d.name))
  const manifests = [...PROJECT_MANIFESTS].filter((m) => names.has(m)).sort()
  const hasGitDir = names.has(".git")

  // Git walks up to the nearest repository. Never collect a parent project's
  // status when the user only trusted a nested folder.
  const [branchRaw, headRaw, statusRaw] = hasGitDir
    ? await Promise.all([
        runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], timeoutMs, options.signal),
        runGit(cwd, ["rev-parse", "--short", "HEAD"], timeoutMs, options.signal),
        runGit(
          cwd,
          ["status", "--porcelain=v1", "--untracked-files=normal"],
          timeoutMs,
          options.signal
        ),
      ])
    : [null, null, null]
  if (options.signal?.aborted) return null

  const isGitRepo = hasGitDir
  // Skip plain non-project directories (e.g. home dir / scratch tmp) to avoid
  // injecting useless startup tokens when no repo exploration is needed.
  if (!isGitRepo && manifests.length === 0) {
    return null
  }

  const branch = branchRaw || null
  const head = headRaw || null
  const dirtyLines =
    statusRaw === null ? null : statusRaw.length === 0 ? [] : statusRaw.split("\n").filter(Boolean)
  const dirtyFiles = dirtyLines ? dirtyLines.length : null

  const visibleEntries = dirents
    .filter((d) => !IGNORED_TOP_LEVEL.has(d.name))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  const shownEntries = visibleEntries
    .slice(0, maxEntries)
    .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
  const moreEntries = visibleEntries.length - shownEntries.length

  const lines: string[] = [`[Workspace startup snapshot (${source}: ${path.resolve(cwd)})]`]
  if (isGitRepo) {
    const gitParts: string[] = []
    if (branch) gitParts.push(`branch=${branch}`)
    if (head) gitParts.push(`head=${head}`)
    if (dirtyFiles !== null) gitParts.push(`dirty=${dirtyFiles}`)
    lines.push(`Git: ${gitParts.length > 0 ? gitParts.join(" ") : "detected (status timed out)"}`)
    if (dirtyLines && dirtyLines.length > 0) {
      const sample = dirtyLines.slice(0, 6).join("; ")
      const extra = dirtyLines.length > 6 ? ` (+${dirtyLines.length - 6} more)` : ""
      lines.push(`Changed: ${sample}${extra}`)
    }
  }
  if (manifests.length > 0) {
    lines.push(`Manifests: ${manifests.join(", ")}`)
  }
  if (shownEntries.length > 0) {
    const suffix = moreEntries > 0 ? ` (+${moreEntries} more)` : ""
    lines.push(`Top-level: ${shownEntries.join(", ")}${suffix}`)
  }

  const { text, truncated } = capSnapshot(lines.join("\n"), maxChars)
  return {
    text,
    truncated,
    isGitRepo,
    branch,
    head,
    dirtyFiles,
    topLevelCount: visibleEntries.length,
    manifests,
    elapsedMs: Date.now() - started,
  }
}
