// Which files of a repository the index covers.
//
// The rules are git's: a `.gitignore` applies below its own directory, the last
// matching pattern in the deepest file wins, `!pattern` takes a file back in, and
// nothing below an ignored directory can be taken back in. On top of them,
// dot files, dependencies, credentials and symbolic links are never read,
// whether a repository ignores them or not.

import fs from "node:fs"
import path from "node:path"

import ignore, { type Ignore } from "ignore"

import { isSecretPath } from "../../platform/fs/secret-paths.ts"
import { isSupportedFile } from "./languages/index.ts"
import { isResolutionConfig } from "./specifiers.ts"

/** What a path is to the index. */
export type PathKind =
  | "source"
  /** Decides how imports resolve (`package.json`, `tsconfig.json`, …). */
  | "config"
  /** Decides which files count (`.gitignore`). */
  | "rules"
  | "directory"
  /** Not covered, or not there. */
  | "none"

export interface CoveredFiles {
  /** Files to index. */
  sources: string[]
  /** Files that decide how imports resolve. */
  configs: string[]
  /** The directories they were looked for in, the start included. */
  directories: string[]
}

export interface SourceFiles {
  /** Every covered file below `dir` (default: the root), in path order. */
  list(dir?: string): CoveredFiles
  classify(rel: string): PathKind
  /**
   * What a path would be by its name and the rules alone, there or gone. `other`
   * can only matter as a directory.
   */
  expected(rel: string): "source" | "config" | "rules" | "other" | "none"
  /** Read the ignore files again. */
  refresh(): void
}

const RULES_FILE = ".gitignore"

/** Names that are never entered or read, wherever they are. */
const isHidden = (name: string): boolean => name.startsWith(".") || name === "node_modules"

/** Files that hold tests, by the names test runners look for. */
export function isTestFile(rel: string): boolean {
  return (
    /(^|\/)(__tests__|__mocks__|tests?|e2e|spec)\//.test(rel) ||
    /[._-](test|tests|spec|e2e|stories)\.[^/.]+$/.test(rel) ||
    /(^|\/)test_[^/]+\.py$/.test(rel) ||
    /(^|\/)conftest\.py$/.test(rel)
  )
}

/**
 * The absolute path of a covered file below `root` (which has no symbolic link
 * in it), or null when a link, a hidden name or a credential is on the way.
 */
export function resolveSourcePath(root: string, rel: string): string | null {
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).some((part) => !part || isHidden(part)))
    return null
  try {
    const expected = path.join(root, rel)
    if (isSecretPath(expected)) return null
    if (fs.realpathSync(expected) !== expected || !fs.lstatSync(expected).isFile()) return null
    return expected
  } catch {
    return null
  }
}

export function createSourceFiles(root: string): SourceFiles {
  /** Each directory's own rules; null where it has none. */
  const rules = new Map<string, Ignore | null>()

  function rulesOf(dir: string): Ignore | null {
    let own = rules.get(dir)
    if (own === undefined) {
      try {
        own = ignore().add(fs.readFileSync(path.join(root, dir, RULES_FILE), "utf8"))
      } catch {
        own = null
      }
      rules.set(dir, own)
    }
    return own
  }

  /** Whether the rules above `rel` leave it out, its parents being in. */
  function isIgnored(rel: string, isDirectory: boolean): boolean {
    for (let dir = path.posix.dirname(rel); ; dir = path.posix.dirname(dir)) {
      const base = dir === "." ? "" : dir
      const own = rulesOf(base)
      if (own) {
        const below = (base ? rel.slice(base.length + 1) : rel) + (isDirectory ? "/" : "")
        const { ignored, unignored } = own.test(below)
        if (ignored || unignored) return ignored
      }
      if (!base) return false
    }
  }

  function kindOf(rel: string): "source" | "config" | "none" {
    if (isSecretPath(path.join(root, rel))) return "none"
    if (isResolutionConfig(rel)) return "config"
    return isSupportedFile(rel) ? "source" : "none"
  }

  function list(from = ""): CoveredFiles {
    const sources: string[] = []
    const configs: string[] = []
    const directories: string[] = []
    const walk = (dir: string): void => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true })
      } catch {
        // Removed or made unreadable while walking.
        return
      }
      directories.push(dir)
      // One order on every system, so that two builds are alike.
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const entry of entries) {
        if (isHidden(entry.name)) continue
        const rel = dir ? `${dir}/${entry.name}` : entry.name
        // A link is neither: its target is covered under its own path, if at all.
        if (entry.isDirectory()) {
          if (!isIgnored(rel, true)) walk(rel)
        } else if (entry.isFile()) {
          const kind = kindOf(rel)
          if (kind === "none" || isIgnored(rel, false)) continue
          ;(kind === "source" ? sources : configs).push(rel)
        }
      }
    }
    if (!from || classify(from) === "directory") walk(from)
    return { sources, configs, directories }
  }

  function expected(rel: string): ReturnType<SourceFiles["expected"]> {
    const parts = rel.split("/")
    const name = parts[parts.length - 1]!
    if (parts.slice(0, -1).some(isHidden)) return "none"
    for (let depth = 1; depth < parts.length; depth += 1)
      if (isIgnored(parts.slice(0, depth).join("/"), true)) return "none"
    if (name === RULES_FILE) return "rules"
    if (isHidden(name)) return "none"
    const isFileIgnored = isIgnored(rel, false)
    const kind = kindOf(rel)
    if (kind !== "none" && !isFileIgnored) return kind
    // `*` with `!*/` leaves out a file and takes in a directory of that name.
    return isFileIgnored && isIgnored(rel, true) ? "none" : "other"
  }

  function classify(rel: string): PathKind {
    const kind = expected(rel)
    if (kind === "none" || kind === "rules") return kind
    let stat: fs.Stats
    try {
      const absolute = path.join(root, rel)
      if (fs.realpathSync(absolute) !== absolute) return "none"
      stat = fs.lstatSync(absolute)
    } catch {
      return "none"
    }
    if (stat.isDirectory()) return isIgnored(rel, true) ? "none" : "directory"
    return stat.isFile() && kind !== "other" ? kind : "none"
  }

  return {
    list,
    classify,
    expected,
    refresh: () => rules.clear(),
  }
}
