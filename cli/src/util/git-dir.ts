/**
 * Where a folder's Git metadata lives, found without spawning `git`: the
 * nearest `.git` at or above the folder. A `.git` directory is the Git
 * directory itself; a `.git` file (a linked worktree, a submodule) points at
 * the real one with a `gitdir: <path>` line, relative to the worktree.
 */
import fs from "node:fs"
import path from "node:path"

export interface GitDirLocation {
  /** The folder that holds `.git`: the worktree's top level. */
  worktree: string
  /** This worktree's own Git directory (its `HEAD`, its index), or null when a
   * `.git` file cannot be read. */
  gitDir: string | null
  /** `.git` is a file pointing elsewhere (linked worktree or submodule). */
  linked: boolean
}

/**
 * Walk up from `start` to the nearest `.git`. `stopAt` ends the walk with null
 * before a folder is examined (a caller that must not look at or above a
 * boundary). Null outside any repository.
 */
export function locateGitDir(
  start: string,
  stopAt?: (dir: string) => boolean
): GitDirLocation | null {
  let dir = path.resolve(start)
  for (;;) {
    if (stopAt?.(dir)) return null
    const dotGit = path.join(dir, ".git")
    let stat: fs.Stats | null = null
    try {
      stat = fs.statSync(dotGit)
    } catch {
      stat = null
    }
    if (stat) {
      return stat.isDirectory()
        ? { worktree: dir, gitDir: dotGit, linked: false }
        : { worktree: dir, gitDir: readGitdirFile(dotGit, dir), linked: true }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function readGitdirFile(dotGit: string, dir: string): string | null {
  try {
    const line = fs
      .readFileSync(dotGit, "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith("gitdir:"))
    return line ? path.resolve(dir, line.slice("gitdir:".length).trim()) : null
  } catch {
    return null
  }
}

/** The shared Git directory a linked worktree's `commondir` names, or null. */
export function gitCommonDir(gitDir: string): string | null {
  try {
    const text = fs.readFileSync(path.join(gitDir, "commondir"), "utf8")
    return path.resolve(gitDir, text.trim())
  } catch {
    return null
  }
}
