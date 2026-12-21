/**
 * The Host trust file, `<cognia home>/trusted-folders.json` (ADR-0040,
 * 2026-11-24 amendment, D07–D09, D23):
 *
 *   { "enforce": true, "folders": ["/real/path", …], "grants": { "/real/path": "<id>" } }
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
 * Every entry carries a grant id, minted when the entry is written and dropped
 * with it; the desktop binds the approvals a person records inside a trusted
 * folder to it, so withdrawing trust and granting it again does not bring them
 * back. An entry written by hand without an id gets one at the next write.
 *
 * A file that cannot be read or parsed restricts every folder and refuses
 * writes, so a broken file can neither widen trust nor be overwritten.
 *
 * Writers — this CLI and every Host process — take the lock file
 * `trusted-folders.json.lock` around read, change and publish (`withTrustLock`),
 * so a decision one of them confirmed is never overwritten by another's stale
 * copy.
 *
 * `remotes` holds the folders the desktop trusts on machines it reaches over
 * SSH (the lightweight SSH workspace), as `ssh-remote://…` keys the desktop
 * reads (`crates/cognia-hooks/src/trust/remote.rs`). This CLI decides nothing
 * about them, and keeps them, with their grant ids, across every write.
 */
import { randomBytes } from "node:crypto"
import nodeFs from "node:fs"
import os from "node:os"
import path from "node:path"

import { FileLockTimeoutError, withGuardSync } from "../plugin/file-lock"
import { writeAtomicFileSync } from "../util/fs"
import { gitCommonDir, locateGitDir } from "../util/git-dir"

export const TRUST_FILE_NAME = "trusted-folders.json"

/** The file as stored. */
export interface TrustFile {
  enforce: boolean
  folders: string[]
  /** The desktop's remote-folder keys, kept as they are. */
  remotes: string[]
  /** Each entry's grant id, keyed by the entry as stored. */
  grants: Record<string, string>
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
  /** That entry's grant id, when it has one. */
  grant?: string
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

function defaultFile(): TrustFile {
  return { enforce: true, folders: [], remotes: [], grants: {} }
}

/** The stored file; an absent file is the default (enforced, nothing trusted). */
export function readTrustFile(home: string): TrustFile {
  return readWithStamp(trustedFoldersPath(home)).file
}

interface Stamped {
  file: TrustFile
  /** `ino:mtimeMs:ctimeMs:size`, or `null` when the file does not exist. */
  stamp: string | null
}

class StampChangedError extends Error {}

const MAX_TRUST_CACHE_ENTRIES = 32
const trustFileCache = new Map<string, { cacheStamp: string; file: TrustFile }>()

function fileStamp(stat: nodeFs.Stats): string {
  // Include inode and ctime so atomic rename-replaces within the same mtime tick
  // and with identical byte length are detected by both cache and update().
  return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
}

function cloneTrustFile(file: TrustFile): TrustFile {
  return {
    enforce: file.enforce,
    folders: [...file.folders],
    remotes: [...file.remotes],
    grants: { ...file.grants },
  }
}

function readWithStamp(file: string): Stamped {
  let text: string
  let stamp: string
  let fd: number | null = null
  try {
    // Open once and fstat/read the same file descriptor so cache stamps and
    // bytes always belong to the exact same inode (no pathname TOCTOU).
    fd = nodeFs.openSync(file, "r")
    const stat = nodeFs.fstatSync(fd)
    stamp = fileStamp(stat)
    const cached = trustFileCache.get(file)
    if (cached && cached.cacheStamp === stamp) {
      return { file: cloneTrustFile(cached.file), stamp }
    }
    text = nodeFs.readFileSync(fd, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      trustFileCache.delete(file)
      return { file: defaultFile(), stamp: null }
    }
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: ${(error as Error).message}`)
  } finally {
    if (fd !== null) {
      try {
        nodeFs.closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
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
  if (
    record.remotes !== undefined &&
    !(Array.isArray(record.remotes) && record.remotes.every((f) => typeof f === "string"))
  ) {
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: remotes is not a list of keys`)
  }
  if (
    record.grants !== undefined &&
    !(
      typeof record.grants === "object" &&
      record.grants !== null &&
      !Array.isArray(record.grants) &&
      Object.values(record.grants).every((id) => typeof id === "string")
    )
  ) {
    throw new TrustFileError(`${TRUST_FILE_NAME} cannot be used: grants is not a map of ids`)
  }
  const loaded: TrustFile = {
    enforce: record.enforce ?? true,
    folders: (record.folders as string[] | undefined) ?? [],
    remotes: (record.remotes as string[] | undefined) ?? [],
    grants: { ...((record.grants as Record<string, string> | undefined) ?? {}) },
  }
  trustFileCache.delete(file)
  trustFileCache.set(file, { cacheStamp: stamp, file: cloneTrustFile(loaded) })
  if (trustFileCache.size > MAX_TRUST_CACHE_ENTRIES) {
    const oldest = trustFileCache.keys().next().value
    if (oldest !== undefined) trustFileCache.delete(oldest)
  }
  return { file: loaded, stamp }
}

/** A fresh grant id: 32 lowercase hex characters, the desktop's shape too. */
function newGrantId(): string {
  return randomBytes(16).toString("hex")
}

/** One grant id per entry: drop ids whose entry is gone, mint the missing. */
function settleGrants(file: TrustFile): void {
  const grants: Record<string, string> = {}
  for (const entry of [...file.folders, ...file.remotes]) {
    grants[entry] = file.grants[entry] ?? newGrantId()
  }
  file.grants = grants
}

/** The file's bytes: `grants` only when there is one, as the desktop writes it. */
function serialize(file: TrustFile): string {
  const body: Record<string, unknown> = { enforce: file.enforce, folders: file.folders }
  if (file.remotes.length > 0) body.remotes = file.remotes
  if (Object.keys(file.grants).length > 0) {
    body.grants = Object.fromEntries(
      Object.entries(file.grants).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    )
  }
  return `${JSON.stringify(body, null, 2)}\n`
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

/**
 * The repository a folder sits in, as the root a grant records: the main
 * worktree's root for a linked worktree, the repository itself otherwise (a
 * submodule is its own repository). `null` outside any repository, and for a
 * `.git` at `home` or above.
 */
export function repositoryRoot(canonical: string, home: string | null): string | null {
  const found = locateGitDir(canonical, (dir) => home !== null && within(dir, home))
  if (!found) return null
  if (!found.linked || !found.gitDir) return found.worktree
  // A `.git` file: a linked worktree records its main repository's `.git` as
  // its common directory; a submodule has none and is its own repository.
  try {
    const dotGit = path.join(found.worktree, ".git")
    if (!nodeFs.lstatSync(dotGit).isFile()) return found.worktree
    const admin = nodeFs.realpathSync.native(found.gitDir)
    const shared = gitCommonDir(admin)
    if (!shared) return found.worktree
    const common = nodeFs.realpathSync.native(shared)
    const root = path.dirname(common)
    if (
      path.basename(common) !== ".git" ||
      path.dirname(admin) !== path.join(common, "worktrees") ||
      path.dirname(root) === root ||
      (home !== null && within(root, home))
    ) {
      return found.worktree
    }
    // Only the main repository can confirm this checkout's registration.
    const backlink = nodeFs.readFileSync(path.join(admin, "gitdir"), "utf8").trim()
    return nodeFs.realpathSync.native(path.resolve(admin, backlink)) === dotGit
      ? root
      : found.worktree
  } catch {
    return found.worktree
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

interface Covering {
  /** The entry's canonical form. */
  real: string
  /** The entry as stored: the key of its grant id. */
  stored: string
}

/** The entries covering a folder, by their canonical form, in file order. */
function coveringEntries(file: TrustFile, canonical: string, root: string): Covering[] {
  const out: Covering[] = []
  for (const stored of file.folders) {
    if (!stored.trim()) continue
    const real = canonicalPath(stored)
    if ((within(real, canonical) || within(real, root)) && !out.some((c) => c.real === real)) {
      out.push({ real, stored })
    }
  }
  return out
}

/** The store's verdict for `target`. */
export function trustStatus(location: TrustLocation, target: string): TrustStatus {
  const canonical = canonicalPath(target)
  const root = grantKey(canonical, osHomeOf(location))
  try {
    const file = readTrustFile(location.home)
    const covering = coveringEntries(file, canonical, root)[0]
    const grant = covering ? file.grants[covering.stored] : undefined
    return {
      path: target,
      canonical,
      root,
      ...(covering ? { matched: covering.real } : {}),
      ...(grant ? { grant } : {}),
      enforce: file.enforce,
      restricted: file.enforce && !covering,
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
 * Read, change and write back privately under the writers' lock, retrying when
 * a writer that does not take it (a hand edit) changed the file in between. A
 * broken file throws.
 */
function update(home: string, change: (file: TrustFile) => void, lockWaitMs?: number): void {
  const target = trustedFoldersPath(home)
  nodeFs.mkdirSync(home, { recursive: true })
  withTrustLock(trustLockPath(target), lockWaitMs ?? TRUST_LOCK_WAIT_MS, (assertHeld) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { file, stamp } = readWithStamp(target)
      change(file)
      settleGrants(file)
      try {
        writeAtomicFileSync(target, serialize(file), 0o600, () => {
          let now: string | null
          try {
            now = fileStamp(nodeFs.statSync(target))
          } catch {
            now = null
          }
          if (now !== stamp) throw new StampChangedError()
          // A lock taken over as stale (this writer stalled past it) must not
          // publish over its successor's decision.
          assertHeld()
        })
      } catch (error) {
        if (error instanceof StampChangedError) continue
        throw error
      }
      trustFileCache.delete(target)
      return
    }
    throw new TrustFileError(
      `${TRUST_FILE_NAME} could not be written: another writer kept changing it`
    )
  })
}

/** How long a write waits for another writer's lock. */
export const TRUST_LOCK_WAIT_MS = 5_000
/** Past this age a lock is abandoned, whatever process it names. */
export const TRUST_LOCK_STALE_MS = 30_000

/** `<trust file>.lock`, the lock every writer takes (`crates/cognia-hooks/src/trust.rs`). */
export function trustLockPath(trustFile: string): string {
  return `${trustFile}.lock`
}

interface LockRecord {
  pid: number
  at: number
  token: string
}

function readLockRecord(lock: string): LockRecord | null {
  try {
    const value = JSON.parse(nodeFs.readFileSync(lock, "utf8")) as Partial<LockRecord>
    return Number.isSafeInteger(value.pid) &&
      typeof value.at === "number" &&
      typeof value.token === "string"
      ? (value as LockRecord)
      : null
  } catch {
    return null
  }
}

function processGone(pid: number): boolean {
  if (process.platform === "win32") return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // EPERM: it exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

/** Whether the lock whose bytes are `raw` is abandoned. */
function lockIsStale(raw: Buffer, modifiedMs: number): boolean {
  let record: LockRecord | null = null
  try {
    const value = JSON.parse(raw.toString("utf8")) as Partial<LockRecord>
    if (
      Number.isSafeInteger(value.pid) &&
      typeof value.at === "number" &&
      typeof value.token === "string"
    ) {
      record = value as LockRecord
    }
  } catch {
    record = null
  }
  if (!record) return Date.now() - modifiedMs > TRUST_LOCK_STALE_MS
  return processGone(record.pid) || Date.now() - record.at > TRUST_LOCK_STALE_MS
}

/** Publish a complete lock for `token`; false while another writer holds it. */
function tryCreateLock(lock: string, token: string): boolean {
  const temporary = `${lock}.${process.pid}.${token}.tmp`
  try {
    nodeFs.writeFileSync(
      temporary,
      JSON.stringify({ pid: process.pid, at: Date.now(), token } satisfies LockRecord),
      { mode: 0o600, flag: "wx" }
    )
    try {
      nodeFs.linkSync(temporary, lock)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
      throw error
    }
  } finally {
    nodeFs.rmSync(temporary, { force: true })
  }
}

/**
 * Run `task` holding the trust writers' lock at `lock` (the protocol is the
 * desktop's `trust::lock`): a complete lock is published by hard-linking a
 * private temporary file, a lock whose process is gone or that is older than
 * {@link TRUST_LOCK_STALE_MS} is removed while holding the guard, and release removes the lock only
 * while it still carries this holder's token.
 */
export function withTrustLock<T>(
  lock: string,
  waitMs: number,
  task: (assertHeld: () => void) => T
): T {
  const deadline = Date.now() + waitMs
  try {
    return withGuardSync(
      lock + ".guard",
      () => {
        const token = randomBytes(16).toString("hex")
        const sleeper = new Int32Array(new SharedArrayBuffer(4))
        for (;;) {
          if (tryCreateLock(lock, token)) break
          let raw: Buffer
          let modifiedMs: number
          let fd: number | null = null
          try {
            // Read and stat the same open inode to avoid pathname TOCTOU.
            fd = nodeFs.openSync(lock, "r")
            raw = nodeFs.readFileSync(fd)
            modifiedMs = nodeFs.fstatSync(fd).mtimeMs
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
            continue // released in between: try again at once
          } finally {
            if (fd !== null) {
              try {
                nodeFs.closeSync(fd)
              } catch {
                // Ignore close errors.
              }
            }
          }
          if (lockIsStale(raw, modifiedMs)) {
            try {
              nodeFs.unlinkSync(lock)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
            }
            continue
          }
          if (Date.now() >= deadline) {
            const holder = readLockRecord(lock)
            throw new TrustFileError(
              `${TRUST_FILE_NAME} could not be written: another writer is changing it${
                holder ? ` (process ${holder.pid})` : ""
              }; try again`
            )
          }
          Atomics.wait(sleeper, 0, 0, 10)
        }
        const assertHeld = () => {
          if (readLockRecord(lock)?.token !== token) {
            throw new TrustFileError(
              `${TRUST_FILE_NAME} could not be written: another writer took over its lock`
            )
          }
        }
        try {
          return task(assertHeld)
        } finally {
          if (readLockRecord(lock)?.token === token) nodeFs.rmSync(lock, { force: true })
        }
      },
      waitMs
    )
  } catch (error) {
    if (error instanceof FileLockTimeoutError)
      throw new TrustFileError(
        `${TRUST_FILE_NAME} could not be written: another writer is changing it; try again`
      )
    throw error
  }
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
    const covering = coveringEntries(file, canonical, key).map((c) => c.real)
    file.folders = file.folders.filter((entry) => {
      const gone = covering.includes(canonicalPath(entry))
      if (gone) removed.push(entry)
      return !gone
    })
  })
  return removed
}

/** Turn enforcement on or off for every runner on this machine. */
export function setTrustEnforced(home: string, enforce: boolean): void {
  update(home, (file) => {
    file.enforce = enforce
  })
}
