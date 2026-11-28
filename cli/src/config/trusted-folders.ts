/**
 * The Host trust file, `<cognia home>/trusted-folders.json` (ADR-0040,
 * 2026-11-24 amendment, D07–D09, D23):
 *
 *   { "enforce": true, "folders": ["/real/path", …] }
 *
 * The desktop (`crates/cognia-hooks/src/trust.rs`) and this CLI read and write
 * the same file with the same rules, held together by
 * `hooks/workspace-trust-conformance.json`. Every decision reads it when it is
 * made — the startup gate, a hook load, a sidecar tool call
 * (`workspaceTrust.check`) — so a revocation takes effect at the next one.
 *
 * Keys are real paths (`realpath(3)`: symlinks resolved, and on a
 * case-insensitive disk the stored case). A folder is trusted when an entry is
 * the folder or one of its ancestors, or covers the main repository of the
 * worktree it sits in. A grant records the main repository root when the folder
 * is inside one, else the folder itself. A `.git` at the home directory or above
 * (a dotfiles repository) is not a project. `enforce: false` lets project
 * content run everywhere without trusting anything.
 *
 * A file that cannot be read or parsed restricts every folder and refuses
 * writes, so a broken file can neither widen trust nor be overwritten.
 */
import { randomBytes } from "node:crypto"
import nodeFs from "node:fs"
import os from "node:os"
import path from "node:path"

export const TRUST_FILE_NAME = "trusted-folders.json"

/** The file as stored. */
export interface TrustFile {
  enforce: boolean
  folders: string[]
}

/** What the store says about one folder (the desktop's `TrustStatus`). */
export interface TrustStatus {
  path: string
  /** Its real path. */
  canonical: string
  /** The folder a grant records: the main repository root, else `canonical`. */
  root: string
  /** The entry that covers it, if any. */
  matched?: string
  enforce: boolean
  /** Project content may not run here. */
  restricted: boolean
  /** Why the file could not be used, when it could not. */
  error?: string
}

/** One folder of a turn, as a tool-call check reports it. */
export interface FolderTrust {
  path: string
  restricted: boolean
  error?: string
}

/** A turn's folders at the moment of a tool call: restricted when any is. */
export interface TrustCheck {
  restricted: boolean
  folders: FolderTrust[]
}

/** Where the rules look: the trust file's home and the user's own home. */
export interface TrustLocation {
  /** The cognia home holding the file. */
  home: string
  /** The OS home, below which a `.git` starts a project. Defaults to `os.homedir()`. */
  osHome?: string | null
}

export class TrustFileError extends Error {}

export function trustedFoldersPath(home: string): string {
  return path.join(home, TRUST_FILE_NAME)
}

const DEFAULT_FILE: TrustFile = Object.freeze({ enforce: true, folders: [] }) as TrustFile

/** The stored file; an absent file is the default (enforced, nothing trusted). */
export function readTrustFile(home: string): TrustFile {
  return readWithStamp(trustedFoldersPath(home)).file
}

interface Stamped {
  file: TrustFile
  /** `mtimeMs:size`, or `null` when the file does not exist. */
  stamp: string | null
}

function readWithStamp(file: string): Stamped {
  let text: string
  let stamp: string
  try {
    const stat = nodeFs.statSync(file)
    stamp = `${stat.mtimeMs}:${stat.size}`
    text = nodeFs.readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { file: { ...DEFAULT_FILE, folders: [] }, stamp: null }
    }
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: ${(error as Error).message}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: ${(error as Error).message}`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: not an object`)
  }
  const record = parsed as Record<string, unknown>
  if (record.enforce !== undefined && typeof record.enforce !== "boolean") {
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: enforce is not a boolean`)
  }
  if (
    record.folders !== undefined &&
    !(Array.isArray(record.folders) && record.folders.every((f) => typeof f === "string"))
  ) {
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: folders is not a list of paths`)
  }
  return {
    file: {
      enforce: record.enforce ?? true,
      folders: (record.folders as string[] | undefined) ?? [],
    },
    stamp,
  }
}

/** `child` is `parent` or below it, by whole path components. */
function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * The real path of `target`. A path that does not exist yet resolves through
 * its nearest existing ancestor, the rest appended.
 */
export function canonicalPath(target: string): string {
  const lexical = path.resolve(target)
  const rest: string[] = []
  let existing = lexical
  for (;;) {
    try {
      return path.join(nodeFs.realpathSync.native(existing), ...rest.reverse())
    } catch {
      const parent = path.dirname(existing)
      if (parent === existing) return lexical
      rest.push(path.basename(existing))
      existing = parent
    }
  }
}

function readGitdir(dotGit: string, dir: string): string | null {
  try {
    const line = nodeFs
      .readFileSync(dotGit, "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith("gitdir:"))
    return line ? path.resolve(dir, line.slice("gitdir:".length).trim()) : null
  } catch {
    return null
  }
}

function commonDir(gitdir: string): string | null {
  try {
    const text = nodeFs.readFileSync(path.join(gitdir, "commondir"), "utf8")
    return canonicalPath(path.resolve(gitdir, text.trim()))
  } catch {
    return null
  }
}

/**
 * The repository a folder sits in, as the root a grant records: the main
 * worktree's root for a linked worktree, the repository itself otherwise (a
 * submodule is its own repository). `null` outside any repository, and for a
 * `.git` at `home` or above.
 */
export function repositoryRoot(canonical: string, home: string | null): string | null {
  let dir = canonical
  for (;;) {
    if (home !== null && within(dir, home)) return null
    const dotGit = path.join(dir, ".git")
    let stat: nodeFs.Stats | null = null
    try {
      stat = nodeFs.statSync(dotGit)
    } catch {
      stat = null
    }
    if (stat) {
      if (stat.isDirectory()) return dir
      // A `.git` file: `gitdir: <path>`, a linked worktree or a submodule.
      const gitdir = readGitdir(dotGit, dir)
      const common = gitdir ? commonDir(gitdir) : null
      return common && path.basename(common) === ".git" ? path.dirname(common) : dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function osHomeOf(location: TrustLocation): string | null {
  const home = location.osHome === undefined ? os.homedir() : location.osHome
  return home ? canonicalPath(home) : null
}

/** The folder a grant for `canonical` records. */
export function grantKey(canonical: string, osHome: string | null): string {
  return repositoryRoot(canonical, osHome) ?? canonical
}

/** The entries covering a folder, by their canonical form, in file order. */
function coveringEntries(file: TrustFile, canonical: string, root: string): string[] {
  const out: string[] = []
  for (const entry of file.folders) {
    if (!entry.trim()) continue
    const real = canonicalPath(entry)
    if ((within(real, canonical) || within(real, root)) && !out.includes(real)) out.push(real)
  }
  return out
}

/** The store's verdict for `target`. */
export function trustStatus(location: TrustLocation, target: string): TrustStatus {
  const canonical = canonicalPath(target)
  const root = grantKey(canonical, osHomeOf(location))
  try {
    const file = readTrustFile(location.home)
    const matched = coveringEntries(file, canonical, root)[0]
    return {
      path: target,
      canonical,
      root,
      ...(matched ? { matched } : {}),
      enforce: file.enforce,
      restricted: file.enforce && !matched,
    }
  } catch (error) {
    return {
      path: target,
      canonical,
      root,
      enforce: true,
      restricted: true,
      error: (error as Error).message,
    }
  }
}

/** Whether project content may run in `cwd`. */
export function isTrusted(home: string, cwd: string): boolean {
  return cwd.trim() !== "" && !trustStatus({ home }, cwd).restricted
}

/** Each of a turn's folders, and whether the turn is restricted. */
export function checkTrustRoots(location: TrustLocation, roots: readonly string[]): TrustCheck {
  const folders = roots.map((root): FolderTrust => {
    if (!root.trim()) return { path: root, restricted: true, error: "a blank folder path" }
    const status = trustStatus(location, root)
    return {
      path: root,
      restricted: status.restricted,
      ...(status.error ? { error: status.error } : {}),
    }
  })
  return { restricted: folders.some((f) => f.restricted), folders }
}

/**
 * Read, change and write back privately, retrying when another writer (the
 * desktop, a second CLI) changed the file in between. A broken file throws.
 */
function update(home: string, change: (file: TrustFile) => void): void {
  const target = trustedFoldersPath(home)
  nodeFs.mkdirSync(home, { recursive: true })
  for (let attempt = 0; attempt < 5; attempt++) {
    const { file, stamp } = readWithStamp(target)
    change(file)
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    nodeFs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" })
    let now: string | null
    try {
      const stat = nodeFs.statSync(target)
      now = `${stat.mtimeMs}:${stat.size}`
    } catch {
      now = null
    }
    if (now !== stamp) {
      nodeFs.rmSync(tmp, { force: true })
      continue
    }
    nodeFs.renameSync(tmp, target)
    return
  }
  throw new TrustFileError(
    `${TRUST_FILE_NAME} could not be written: another writer kept changing it`
  )
}

/** Trust `cwd`: record its grant key unless an entry already covers it. */
export function trustFolder(home: string, cwd: string, osHome?: string | null): TrustStatus {
  const location = { home, osHome }
  const canonical = canonicalPath(cwd)
  const key = grantKey(canonical, osHomeOf(location))
  update(home, (file) => {
    if (coveringEntries(file, canonical, key).length === 0) file.folders.push(key)
  })
  return trustStatus(location, cwd)
}

/** Withdraw trust from `cwd`: remove every entry that covers it. Returns them. */
export function revokeFolder(home: string, cwd: string, osHome?: string | null): string[] {
  const canonical = canonicalPath(cwd)
  const key = grantKey(canonical, osHomeOf({ home, osHome }))
  const removed: string[] = []
  update(home, (file) => {
    const covering = coveringEntries(file, canonical, key)
    file.folders = file.folders.filter((entry) => {
      const gone = covering.includes(canonicalPath(entry))
      if (gone) removed.push(entry)
      return !gone
    })
  })
  return removed
}

/** Turn enforcement on or off for every runner on this machine (D23). */
export function setTrustEnforced(home: string, enforce: boolean): void {
  update(home, (file) => {
    file.enforce = enforce
  })
}
