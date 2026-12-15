/**
 * Shared filesystem and path helpers for TUI stores and controllers.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Read a UTF-8 text file, or return `null` when missing / unreadable. */
export function readTextFileOrNull(absPath: string): string | null {
  try {
    return fs.readFileSync(absPath, "utf8")
  } catch {
    return null
  }
}

/** Write a UTF-8 text file synchronously. */
export function writeTextFile(absPath: string, data: string): void {
  fs.writeFileSync(absPath, data, "utf8")
}

/** Expand a leading `~`, `~/`, or `~\` prefix against `home` (defaults to `os.homedir()`). */
export function expandTilde(raw: string, home: string = os.homedir()): string {
  if (raw === "~") return home
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(home, raw.slice(2))
  return raw
}

/**
 * True when `target` resolves strictly inside `root` (never equal to `root`,
 * never escaping via `..` or sibling-prefix confusion). When
 * `opts.directChildOnly` is set, `target` must be an immediate child of `root`.
 */
export function isPathContainedIn(
  root: string,
  target: string,
  opts: { directChildOnly?: boolean } = {}
): boolean {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false
  }
  if (opts.directChildOnly) {
    return path.dirname(resolvedTarget) === resolvedRoot
  }
  return true
}
