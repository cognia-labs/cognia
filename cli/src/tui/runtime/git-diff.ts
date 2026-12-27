import { lstat, readlink, realpath } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { isPathContainedIn } from "../fs-helpers"
import { GIT_CAPTURE_MIB, runGit, type ExecFn } from "../../agent/run-git"
import { createCliTranslator, type CliLocale } from "../i18n"

/** Git review inventory and legacy document formatting for terminal callers. */

/** A diff section title + raw `git diff` text. */
interface DiffSection {
  heading: string
  diff: string
}

/** Stable patch headers identify distinct files in the legacy document format. */
function changedFiles(diff: string): string[] {
  return diff.split("\n").filter((line) => line.startsWith("diff --git "))
}

/**
 * Compose the `/diff` document from the unstaged + staged `git diff` outputs.
 * Empty / whitespace-only sections are dropped. Returns null when both are empty.
 */
export function buildGitDiffDoc(
  unstaged: string,
  staged: string,
  locale?: CliLocale
): { title: string; body: string } | null {
  const t = createCliTranslator(locale, "cliUiDiff")
  const sections: DiffSection[] = []
  if (staged.trim()) sections.push({ heading: t("staged"), diff: staged.trim() })
  if (unstaged.trim()) sections.push({ heading: t("unstaged"), diff: unstaged.trim() })
  if (sections.length === 0) return null

  const totalFiles = new Set(sections.flatMap((section) => changedFiles(section.diff))).size
  const parts = [
    `# ${t("workingTitle")}`,
    ``,
    t(totalFiles === 1 ? "changedOne" : "changed", { count: totalFiles }),
    ``,
  ]
  for (const s of sections) {
    parts.push(`## ${s.heading}`, ``, "```diff", s.diff, "```", ``)
  }
  return { title: t("title"), body: parts.join("\n").trimEnd() }
}

export type GitDiffScope = "all" | "staged" | "unstaged" | "untracked" | "branch"

export interface GitDiffFile {
  path: string
  /** Only present when this inventory entry points to a regular file in the repo. */
  localPath?: string
  staged: string
  unstaged: string
  untracked: string
  branch?: string
  /** Git lists embedded repositories as opaque untracked directories. */
  untrackedDirectory?: boolean
  /** A preview belongs to the selected path and can be cancelled independently. */
  loadPatch?: Partial<
    Record<Exclude<GitDiffScope, "all">, (signal: AbortSignal) => Promise<string>>
  >
}

export class GitPreviewLimit extends Error {
  constructor() {
    super(`Git preview exceeds ${GIT_CAPTURE_MIB} MiB (maxBuffer)`)
  }
}

export interface GitDiffReview {
  files: GitDiffFile[]
  ignoreWhitespace?: boolean
  /** Explicit comparison base: branch patches show merge-base(base, HEAD)..HEAD. */
  baseRef?: string
}

/** Read-only inventory. NUL-delimited names and argv keep unusual paths literal. */
export async function loadGitDiff(
  cwd: string,
  baseRef?: string,
  exec?: ExecFn,
  options: { ignoreWhitespace?: boolean; signal?: AbortSignal } = {}
): Promise<GitDiffReview> {
  const git = async (
    args: string[],
    allowDifference = false,
    input?: string,
    signal?: AbortSignal
  ): Promise<string> => {
    const result = await runGit(args, cwd, exec, input, signal ?? options.signal)
    if (result.overflow) throw new GitPreviewLimit()
    if (
      result.error ||
      (result.code !== 0 && !(allowDifference && result.code === 1 && !result.stderr.trim()))
    ) {
      throw new Error(
        result.error || result.stderr.trim() || `git ${args[0]} failed (${result.code})`
      )
    }
    return result.stdout
  }
  const root = (await git(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "")
  // Git config exits 1 with no diagnostics when the key does not exist.
  // On any other outcome keep Git's own choice of algorithm.
  const configured = await runGit(
    ["config", "--get", "diff.algorithm"],
    cwd,
    exec,
    undefined,
    options.signal
  ).catch(() => undefined)
  const flags = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    ...(configured?.code === 1 &&
    !configured.error &&
    !configured.stderr.trim() &&
    !configured.stdout
      ? ["--diff-algorithm=histogram"]
      : []),
    ...(options.ignoreWhitespace ? ["-w"] : []),
  ]
  // Resolve the revision before passing it to diff. --end-of-options blocks ref-as-option.
  const base = baseRef
    ? (await git(["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`])).trim()
    : undefined
  const comparison = base ? `${base}...HEAD` : undefined
  const commands: Array<{ scope: Exclude<GitDiffScope, "all">; args: string[] }> = [
    { scope: "staged", args: ["diff", "--cached"] },
    { scope: "unstaged", args: ["diff"] },
    ...(comparison ? [{ scope: "branch" as const, args: ["diff", comparison] }] : []),
  ]
  const files = new Map<string, GitDiffFile>()
  const getFile = (path: string): GitDiffFile => {
    let file = files.get(path)
    if (!file) {
      file = { path, staged: "", unstaged: "", untracked: "" }
      files.set(path, file)
    }
    return file
  }
  const FILE_CONCURRENCY = 6
  const scopeResults = await Promise.all(
    commands.map(async ({ scope, args }) => {
      const tracked = [...args, ...flags, "--no-relative", "--no-renames"]
      // Keep the single Git process for normal scopes. If its total patch
      // exceeds the capture budget, list paths and fetch only the selected one.
      let combined: string
      try {
        combined = await git([...tracked, "--raw", "-z", "--patch", "--"])
      } catch (error) {
        if (!(error instanceof GitPreviewLimit)) throw error
        const names = await git([...tracked, "--name-only", "-z", "--"])
        for (const p of names.split("\0").filter(Boolean)) {
          const file = getFile(p)
          const loaders = (file.loadPatch ??= {})
          loaders[scope] = (signal) =>
            git([...tracked, "--", `:(top,literal)${p}`], false, undefined, signal)
        }
        return []
      }
      const patches = splitRawGitDiff(combined)
      if (patches) {
        return patches.map((patch) => ({ scope, path: patch.path, body: patch.body }))
      }
      // Combined/unmerged diff formats vary. Preserve their full git output
      // with literal per-path queries instead of guessing a file association.
      const names = await git([...tracked, "--name-only", "-z", "--"])
      const uniquePaths = [...new Set(names.split("\0").filter(Boolean))]
      const fallback: Array<{ scope: typeof scope; path: string; body: string }> = []
      for (let i = 0; i < uniquePaths.length; i += FILE_CONCURRENCY) {
        const batch = uniquePaths.slice(i, i + FILE_CONCURRENCY)
        const bodies = await Promise.all(
          batch.map((p) => git([...tracked, "--", `:(top,literal)${p}`]))
        )
        for (let j = 0; j < batch.length; j += 1) {
          if (bodies[j]) fallback.push({ scope, path: batch[j]!, body: bodies[j]! })
        }
      }
      return fallback
    })
  )
  for (const entries of scopeResults) {
    for (const entry of entries) getFile(entry.path)[entry.scope] = entry.body
  }
  const untracked = await git([
    "ls-files",
    "--others",
    "--exclude-standard",
    "--full-name",
    "-z",
    "--",
    ":(top)**",
  ])
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null"
  const untrackedPaths = untracked.split("\0").filter(Boolean)
  const loadUntracked = async (filePath: string, signal: AbortSignal): Promise<string> => {
    // Never pass a directory to --no-index with /dev/null: Git would compare
    // against <directory>/null. Keep the boundary Git reported without traversing it.
    const target = resolve(canonicalRoot ?? root, filePath)
    // The file list can stay open while a directory is replaced by a link.
    if (!canonicalRoot || (await realpath(dirname(target))) !== dirname(target))
      throw new Error(`Preview directory changed for ${filePath}`)
    const info = await lstat(target)
    if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`Cannot preview ${filePath}`)
    // Git treats a symlink to a directory as a directory argument. Compare
    // the link text itself, never the target (even for a dangling symlink).
    const link = info.isSymbolicLink() ? await readlink(target) : undefined
    let patch = await git(
      ["diff", "--no-index", ...flags, "--", nullDevice, link === undefined ? target : "-"],
      true,
      link,
      signal
    )
    if (link !== undefined && patch) {
      const hunk = patch.indexOf("\n@@ ")
      if (hunk < 0) throw new Error(`Invalid link patch for ${filePath}`)
      const path = JSON.stringify(`b/${filePath}`)
      patch = `diff --git ${JSON.stringify(`a/${filePath}`)} ${path}\nnew file mode 120000\n--- /dev/null\n+++ ${path}${patch.slice(hunk)}`
    }
    if (!patch) {
      // Some Git versions produce no patch for an empty new file. Only synthesize
      // metadata after verifying that no content or special file is being hidden.
      const stat = await lstat(`${root}/${filePath}`)
      if (!stat.isFile() || stat.size !== 0)
        throw new Error(`Git returned no patch for ${filePath}`)
      const mode = stat.mode & 0o111 ? "100755" : "100644"
      patch = `diff --git ${JSON.stringify(`a/${filePath}`)} ${JSON.stringify(`b/${filePath}`)}\nnew file mode ${mode}\n`
    }
    return patch
  }
  for (const filePath of untrackedPaths) {
    const file = getFile(filePath)
    // ls-files reports embedded Git repositories with a trailing separator.
    if (filePath.endsWith("/")) file.untrackedDirectory = true
    else
      file.loadPatch = { ...file.loadPatch, untracked: (signal) => loadUntracked(filePath, signal) }
  }
  const inventory = [...files.values()].sort((a, b) => a.path.localeCompare(b.path))
  const canonicalRoot = await realpath(root).catch(() => undefined)
  if (canonicalRoot) {
    const linkFile = async (file: GitDiffFile) => {
      if (file.untrackedDirectory) return
      const target = resolve(canonicalRoot, file.path)
      if (!isPathContainedIn(canonicalRoot, target)) return
      // Reject symlinked parents too. Links are optional for missing/deleted files.
      if ((await realpath(target).catch(() => undefined)) !== target) return
      if ((await lstat(target).catch(() => undefined))?.isFile()) file.localPath = target
    }
    for (let i = 0; i < inventory.length; i += FILE_CONCURRENCY) {
      options.signal?.throwIfAborted()
      await Promise.all(inventory.slice(i, i + FILE_CONCURRENCY).map(linkFile))
    }
  }
  return {
    files: inventory,
    ...(options.ignoreWhitespace ? { ignoreWhitespace: true } : {}),
    ...(baseRef ? { baseRef } : {}),
  }
}

export function gitDiffFileBody(
  file: GitDiffFile,
  scope: GitDiffScope,
  locale?: CliLocale
): string {
  if (file.untrackedDirectory && (scope === "all" || scope === "untracked")) {
    return createCliTranslator(locale, "cliUiDiff")("directoryDetails")
  }
  return scope === "all"
    ? [file.staged, file.unstaged, file.untracked].filter(Boolean).join("\n")
    : (file[scope] ?? "")
}

/** Git emits raw NUL-delimited path records followed by patches in the same order. */
export function splitRawGitDiff(output: string): Array<{ path: string; body: string }> | null {
  if (!output) return []
  const boundary = output.indexOf("\0\0")
  if (boundary < 0) return null
  const records = output.slice(0, boundary).split("\0")
  if (records.length % 2 !== 0) return null
  const paths: string[] = []
  for (let index = 0; index < records.length; index += 2) {
    // --no-renames guarantees exactly one path per ordinary record.
    // Unmerged and combined records deliberately fall back to git itself.
    if (!/^:[0-7]{6} [0-7]{6} [a-f0-9]+ [a-f0-9]+ [ACDMT]$/.test(records[index])) return null
    paths.push(records[index + 1])
  }
  const patches = output.slice(boundary + 2).split(/(?=^diff --git )/m)
  if (patches.length !== paths.length || patches.some((patch) => !patch.startsWith("diff --git ")))
    return null
  return paths.map((path, index) => ({ path, body: patches[index] }))
}

/** Count changed lines inside hunks only; metadata and binary payloads are not lines. */
export function gitDiffFileStats(
  file: GitDiffFile,
  scope: GitDiffScope
): { additions: number; deletions: number; binary: boolean; hunks: number } {
  const stats = { additions: 0, deletions: 0, binary: false, hunks: 0 }
  let columns = 0
  for (const line of gitDiffFileBody(file, scope).split("\n")) {
    if (/^diff --(?:git|cc|combined) /.test(line)) columns = 0
    const hunk = /^(@{2,}) .* \1(?: |$)/.exec(line)
    if (hunk) {
      columns = hunk[1].length - 1
      stats.hunks++
    } else if (columns) {
      const prefix = line.slice(0, columns)
      if (prefix.length === columns && /^[ +\-]+$/.test(prefix)) {
        if (prefix.includes("+")) stats.additions++
        if (prefix.includes("-")) stats.deletions++
      }
    } else if (/^(?:Binary files .* differ|GIT binary patch)$/.test(line)) stats.binary = true
  }
  return stats
}
