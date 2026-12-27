/**
 * Checkpoint store — shadow-copy backups of the files one turn mutated, so the
 * turn's filesystem effects can be rewound.
 *
 * A *segment* is the window of one turn. The first time a path is touched
 * within an open segment, `recordPreMutation` snapshots its current bytes into a
 * shadow file (or notes that nothing stood there). `recordSnapshot` takes the
 * same record from bytes the sidecar read before the tool ran, which is the only
 * ordering-safe source for a write the user did not have to approve.
 * `commitCheckpoint` freezes the segment to a `meta.json`, recording what stood
 * at every touched path when the turn ended, and opens the next segment.
 *
 * A checkpoint is the state *before* its turn, so going back to it undoes that
 * turn and every later one: {@link CheckpointStore.rewindFiles} replays the
 * segments newest-first. Each segment only touches a path whose current state
 * is still the one its turn left, so a later edit by the user is never
 * overwritten, and a directory a turn created is removed only once it is empty.
 *
 * Everything is injectable: the store touches disk only through the supplied
 * {@link CheckpointFs}, and takes `ts`/`seq` as parameters rather than reading
 * the clock. The durable record (shadows + meta) lives under
 * `<home>/checkpoints/<sessionId>/<segment>/`.
 */
import { createHash } from "node:crypto"
import nodeFs from "node:fs"
import path from "node:path"

/** What stands at a path. */
export type PathKind = "file" | "directory" | "absent"

/** Filesystem seam — supply a real implementation in production, a map in tests. */
export interface CheckpointFs {
  /** Read a file's text, or `null` when it does not exist. */
  read(p: string): string | null
  /** Write (creating/overwriting) a file, creating its parent directories. */
  write(p: string, d: string): void
  /**
   * Byte-exact read/write for shadows, so a binary file restores intact. A
   * seam without them falls back to the text methods.
   */
  readBytes?(p: string): Uint8Array | null
  writeBytes?(p: string, d: Uint8Array): void
  /** Optional file permission bits (e.g. `0o755`) for preserving `+x` on restore. */
  mode?(p: string): number | null
  chmod?(p: string, mode: number): void
  /** Optional file size probe so huge files are marked `too-large` before reading into RAM. */
  size?(p: string): number | null
  /** Optional symlink probe so symlinks are never dereferenced outside workspace. */
  isSymlink?(p: string): boolean
  /** What stands at `p` (uses `lstat` on real fs to avoid symlink dereference escapes). */
  kind(p: string): PathKind
  /**
   * Remove a file or a symlink, or a directory only when it is empty. Never
   * removes a tree. Throws when the removal fails for any other reason.
   */
  remove(p: string): "removed" | "not-empty"
  /** Remove one of the store's own segment directories, tree included. */
  removeTree(p: string): void
  /** Ensure a directory (recursively) exists. */
  mkdirp(p: string): void
  /** List every file below `p` (recursively); `[]` when it does not exist. */
  listDir(p: string): string[]
  /**
   * Optional direct-child directory names under `p` (non-recursive); `[]` when
   * `p` does not exist. Lets segment lookup skip walking `<segment>/shadow/`.
   */
  listDirectSubdirs?(p: string): string[]
}

/** What stood at a path when its checkpoint was committed. */
export type AfterState =
  { kind: "file"; sha256: string } | { kind: "directory" } | { kind: "absent" }

/**
 * One path a turn touched: what stood there before the turn (`before`, with
 * the shadow copy of a file's original bytes) and what stood there when the
 * turn ended (`after`), which a rewind checks before touching the path.
 */
export interface ShadowRef {
  absPath: string
  before: PathKind
  /** The shadow copy of the original bytes; set exactly when `before` is `file`. */
  shadowPath: string | null
  /** Original POSIX permission bits (when known) so `+x` survives rewind. */
  mode?: number
  after: AfterState
}

/** A path the checkpoint could not snapshot, so a restore cannot bring it back. */
export interface UnrestorableRef {
  absPath: string
  reason: "too-large" | "unreadable" | "outside-workspace"
}

/** One pre-mutation snapshot taken before the tool ran (see {@link CheckpointStore.recordSnapshot}). */
export interface PreMutationSnapshot {
  absPath: string
  before: PathKind
  /** The file's original bytes, for `before: "file"`. */
  content?: Uint8Array
  omitted?: UnrestorableRef["reason"]
}

/** A committed checkpoint: the state before one turn, and the files that turn touched. */
export interface Checkpoint {
  id: string
  /** The segment directory that holds this checkpoint's record. */
  segment: number
  seq: number
  sessionId: string
  ts: number
  label: string
  /**
   * How many user entries the session transcript held when the turn began:
   * rewinding the conversation to this checkpoint keeps exactly those.
   */
  userTurns: number
  files: ShadowRef[]
  /** Paths touched in this segment that a restore cannot put back. */
  unrestorable?: UnrestorableRef[]
  /**
   * The turn was removed from the conversation (an edit or a conversation
   * rewind). Its file changes can still be undone; the conversation cannot go
   * back to it.
   */
  detached?: true
}

/** Metadata accepted when committing a segment. `ts`/`seq` are injected. */
export interface CheckpointMeta {
  userTurns: number
  label: string
  ts: number
  seq: number
}

/** Why one path did not come back. */
export type NotRestoredReason =
  "changed" | "not-empty" | "shadow-missing" | "failed" | UnrestorableRef["reason"]

export interface NotRestored {
  absPath: string
  reason: NotRestoredReason
  /** The error message, for `failed`. */
  detail?: string
}

/**
 * Whether the path's backup can still bring it back later: the path moved on
 * (`changed`, `not-empty`) or the write failed. A missing backup or a path that
 * was never snapshotted cannot, so keeping its checkpoint would recover nothing.
 */
export function canRetryRestore(entry: NotRestored): boolean {
  return entry.reason === "changed" || entry.reason === "not-empty" || entry.reason === "failed"
}

/** What a files rewind did, one entry per path. */
export interface RewindFilesReport {
  restored: string[]
  notRestored: NotRestored[]
}

interface RewindFilesOptions {
  force?: boolean
  /** A retry has already restored and checked these paths. */
  skip?: ReadonlySet<string>
}

export interface CheckpointStore {
  /** Open a fresh segment for a session, discarding any uncommitted state. */
  openSegment(sessionId: string): void
  /**
   * Snapshot a file's current bytes the first time it is mutated in the open
   * segment. Subsequent calls for the same path in the same segment are no-ops.
   * If no segment is open one is opened implicitly.
   */
  recordPreMutation(sessionId: string, absPath: string): UnrestorableRef | void
  /**
   * Record a snapshot taken before the tool ran. It wins over a
   * {@link recordPreMutation} disk read of the same path, which can land after
   * the write it means to precede; the first snapshot per path still wins.
   */
  recordSnapshot(sessionId: string, snapshot: PreMutationSnapshot): void
  /** Freeze the open segment into a {@link Checkpoint} and open the next one. */
  commitCheckpoint(sessionId: string, meta: CheckpointMeta): Checkpoint
  /** Committed checkpoints for a session, newest (highest `seq`) first. */
  listCheckpoints(sessionId: string): Checkpoint[]
  /**
   * Put every file back as it was before checkpoint `seq`: undo that turn and
   * each later one, newest first. A path whose current state is not the one a
   * turn left is kept and reported, never overwritten.
   */
  rewindFiles(sessionId: string, seq: number, opts?: RewindFilesOptions): RewindFilesReport
  /** Mark the checkpoints of every turn from `userTurns` on as detached. */
  detachFrom(sessionId: string, userTurns: number): void
  /** Delete checkpoint `seq` and every later one, with their shadows. */
  dropFrom(sessionId: string, seq: number): void
  /** Delete everything recorded for a session, open segment included (the session is gone). */
  forget(sessionId: string): void
}

/** In-memory state for one open segment. */
interface OpenSegment {
  /** Monotonic segment index within the session. */
  index: number
  /** Recorded paths, keyed by absolute path (dedupes per segment). */
  refs: Map<string, { before: PathKind; shadowPath: string | null; mode?: number }>
  /** Paths whose ref came from a pre-run snapshot rather than a disk read. */
  snapshotted: Set<string>
  unrestorable: Map<string, UnrestorableRef>
}

/** Max file size buffered into a shadow copy (16 MiB, P55). */
export const MAX_SHADOW_FILE_BYTES = 16 * 1024 * 1024

/** Directory for one session's checkpoints. */
function sessionDir(home: string, sessionId: string): string {
  return path.join(home, "checkpoints", sessionId)
}

/** Directory for one segment within a session. */
function segmentDir(home: string, sessionId: string, index: number): string {
  return path.join(sessionDir(home, sessionId), String(index))
}

/**
 * Deterministic, collision-resistant key for an absolute path — 128-bit SHA-256
 * hex prefix replaces the 32-bit FNV-1a hash.
 */
function hashOfPath(absPath: string): string {
  return createHash("sha256").update(absPath).digest("hex").slice(0, 32)
}

const PATH_KINDS: readonly string[] = ["file", "directory", "absent"]

function isAfterState(value: unknown): value is AfterState {
  if (!value || typeof value !== "object") return false
  const after = value as { kind?: unknown; sha256?: unknown }
  if (after.kind === "file") return typeof after.sha256 === "string"
  return after.kind === "directory" || after.kind === "absent"
}

/** A `meta.json` this store wrote. Anything else (a stray or partial file) is not a checkpoint. */
function isCheckpoint(value: unknown): value is Checkpoint {
  if (!value || typeof value !== "object") return false
  const cp = value as Record<string, unknown>
  return (
    typeof cp.id === "string" &&
    typeof cp.segment === "number" &&
    typeof cp.seq === "number" &&
    typeof cp.sessionId === "string" &&
    typeof cp.ts === "number" &&
    typeof cp.label === "string" &&
    typeof cp.userTurns === "number" &&
    Array.isArray(cp.files) &&
    cp.files.every((ref: unknown) => {
      if (!ref || typeof ref !== "object") return false
      const r = ref as Record<string, unknown>
      return (
        typeof r.absPath === "string" &&
        PATH_KINDS.includes(r.before as string) &&
        (r.before === "file" ? typeof r.shadowPath === "string" : r.shadowPath === null) &&
        isAfterState(r.after)
      )
    })
  )
}

function fileState(
  fs: CheckpointFs,
  file: string,
  readBytes: (p: string) => Uint8Array | null
): AfterState {
  const kind = fs.kind(file)
  if (kind !== "file") return { kind }
  const bytes = readBytes(file)
  if (bytes == null) return { kind: "absent" }
  return { kind: "file", sha256: createHash("sha256").update(bytes).digest("hex") }
}
function sameState(a: AfterState, b: AfterState): boolean {
  return a.kind === b.kind && (a.kind !== "file" || (b.kind === "file" && a.sha256 === b.sha256))
}

/** Create a checkpoint store backed by the supplied fs seam. */
export function createCheckpointStore(opts: { home: string; fs: CheckpointFs }): CheckpointStore {
  const { home, fs } = opts
  /** Open (uncommitted) segment per session. */
  const open = new Map<string, OpenSegment>()
  /** Next segment index per session, seeded from already-committed segments. */
  const nextIndex = new Map<string, number>()

  /** Highest committed segment index on disk for a session (-1 when none). */
  function maxCommittedIndex(sessionId: string): number {
    const dir = sessionDir(home, sessionId)
    let max = -1
    if (fs.listDirectSubdirs) {
      for (const seg of fs.listDirectSubdirs(dir)) {
        if (/^\d+$/.test(seg)) max = Math.max(max, Number(seg))
      }
      return max
    }
    for (const entry of fs.listDir(dir)) {
      const rel = entry.slice(dir.length).replace(/^[\\/]+/, "")
      const seg = rel.split(/[\\/]/)[0]
      if (/^\d+$/.test(seg)) max = Math.max(max, Number(seg))
    }
    return max
  }

  /** Allocate the next segment index for a session. */
  function allocIndex(sessionId: string): number {
    const idx = nextIndex.get(sessionId) ?? maxCommittedIndex(sessionId) + 1
    nextIndex.set(sessionId, idx + 1)
    return idx
  }

  function openSegment(sessionId: string): void {
    open.set(sessionId, {
      index: allocIndex(sessionId),
      refs: new Map(),
      snapshotted: new Set(),
      unrestorable: new Map(),
    })
  }

  const readBytes = (p: string): Uint8Array | null => {
    if (fs.readBytes) return fs.readBytes(p)
    const text = fs.read(p)
    return text == null ? null : Buffer.from(text, "utf8")
  }
  const writeBytes = (p: string, d: Uint8Array): void => {
    if (fs.writeBytes) fs.writeBytes(p, d)
    else fs.write(p, Buffer.from(d).toString("utf8"))
  }

  /** Write `bytes` as the segment's shadow of `absPath`. */
  function writeShadow(sessionId: string, seg: OpenSegment, absPath: string, bytes: Uint8Array) {
    const shadowPath = path.join(
      segmentDir(home, sessionId, seg.index),
      "shadow",
      hashOfPath(absPath)
    )
    writeBytes(shadowPath, bytes)
    return shadowPath
  }

  /** Get the open segment, opening one implicitly when absent. */
  function ensureSegment(sessionId: string): OpenSegment {
    if (!open.has(sessionId)) openSegment(sessionId)
    return open.get(sessionId)!
  }

  function recordPreMutation(sessionId: string, absPath: string): UnrestorableRef | void {
    const seg = ensureSegment(sessionId)
    if (seg.refs.has(absPath) || seg.unrestorable.has(absPath)) return // first touch wins.
    if (fs.isSymlink?.(absPath)) {
      seg.unrestorable.set(absPath, { absPath, reason: "outside-workspace" })
      return seg.unrestorable.get(absPath)
    }
    const kind = fs.kind(absPath)
    if (kind === "file") {
      const sz = fs.size?.(absPath)
      if (typeof sz === "number" && sz > MAX_SHADOW_FILE_BYTES) {
        seg.unrestorable.set(absPath, { absPath, reason: "too-large" })
        return seg.unrestorable.get(absPath)
      }
      const current = readBytes(absPath)
      if (current == null) {
        seg.refs.set(absPath, { before: "absent", shadowPath: null })
        return
      }
      if (current.byteLength > MAX_SHADOW_FILE_BYTES) {
        seg.unrestorable.set(absPath, { absPath, reason: "too-large" })
        return seg.unrestorable.get(absPath)
      }
      const mode = fs.mode?.(absPath) ?? undefined
      seg.refs.set(absPath, {
        before: "file",
        shadowPath: writeShadow(sessionId, seg, absPath, current),
        ...(mode !== undefined ? { mode } : {}),
      })
      return
    }
    seg.refs.set(absPath, { before: kind, shadowPath: null })
  }

  function recordSnapshot(sessionId: string, snapshot: PreMutationSnapshot): void {
    const seg = ensureSegment(sessionId)
    const { absPath } = snapshot
    if (seg.snapshotted.has(absPath)) return // the first pre-run snapshot wins.
    seg.snapshotted.add(absPath)
    seg.refs.delete(absPath)
    seg.unrestorable.delete(absPath)
    if (snapshot.omitted) {
      seg.unrestorable.set(absPath, { absPath, reason: snapshot.omitted })
      return
    }
    if (snapshot.before === "file") {
      if (!snapshot.content) {
        seg.unrestorable.set(absPath, { absPath, reason: "unreadable" })
        return
      }
      seg.refs.set(absPath, {
        before: "file",
        shadowPath: writeShadow(sessionId, seg, absPath, snapshot.content),
      })
      return
    }
    seg.refs.set(absPath, { before: snapshot.before, shadowPath: null })
  }

  const stateOf = (file: string) => fileState(fs, file, readBytes)

  function writeMeta(cp: Checkpoint): void {
    fs.write(path.join(segmentDir(home, cp.sessionId, cp.segment), "meta.json"), JSON.stringify(cp))
  }

  function commitCheckpoint(sessionId: string, meta: CheckpointMeta): Checkpoint {
    const seg = ensureSegment(sessionId)
    const files: ShadowRef[] = [...seg.refs].map(([absPath, ref]) => ({
      absPath,
      before: ref.before,
      shadowPath: ref.shadowPath,
      ...(ref.mode !== undefined ? { mode: ref.mode } : {}),
      after: stateOf(absPath),
    }))
    const cp: Checkpoint = {
      id: `${sessionId}-${seg.index}`,
      segment: seg.index,
      seq: meta.seq,
      sessionId,
      ts: meta.ts,
      label: meta.label,
      userTurns: meta.userTurns,
      files,
      ...(seg.unrestorable.size > 0 ? { unrestorable: [...seg.unrestorable.values()] } : {}),
    }
    writeMeta(cp)
    // Freeze this segment and open the next, so the next mutation is captured
    // fresh rather than deduped against this one.
    open.delete(sessionId)
    openSegment(sessionId)
    return cp
  }

  function listCheckpoints(sessionId: string): Checkpoint[] {
    const dir = sessionDir(home, sessionId)
    const metaPaths = fs.listDirectSubdirs
      ? fs.listDirectSubdirs(dir).map((seg) => path.join(dir, seg, "meta.json"))
      : fs.listDir(dir).filter((entry) => path.basename(entry) === "meta.json")
    const metas: Checkpoint[] = []
    for (const entry of metaPaths) {
      const raw = fs.read(entry)
      if (raw == null) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        continue // a torn write is not a checkpoint.
      }
      if (isCheckpoint(parsed)) metas.push(parsed)
    }
    return metas.sort((a, b) => b.seq - a.seq)
  }

  /**
   * Undo one turn's effect on one path, if the path still holds what the turn
   * left. Returns `"restored"` or why it did not.
   */
  function undoRef(ref: ShadowRef, force = false): "restored" | NotRestored {
    const { absPath } = ref
    try {
      if (fs.isSymlink?.(absPath)) return { absPath, reason: "changed" }
      if (!force && !sameState(stateOf(absPath), ref.after)) return { absPath, reason: "changed" }
      if (ref.before === "absent") {
        if (ref.after.kind === "absent") return "restored"
        return fs.remove(absPath) === "removed" ? "restored" : { absPath, reason: "not-empty" }
      }
      if (ref.before === "directory") {
        fs.mkdirp(absPath)
        return "restored"
      }
      const bytes = readBytes(ref.shadowPath!)
      if (bytes == null) return { absPath, reason: "shadow-missing" }
      writeBytes(absPath, bytes)
      if (typeof ref.mode === "number") fs.chmod?.(absPath, ref.mode)
      return "restored"
    } catch (error) {
      return {
        absPath,
        reason: "failed",
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Undo one segment: removals deepest-first, then directories, then files. */
  function undoSegment(
    cp: Checkpoint,
    outcome: Map<string, "restored" | NotRestored>,
    force = false
  ): void {
    const depth = (ref: ShadowRef) => ref.absPath.split(/[\\/]/).length
    const removals = cp.files
      .filter((r) => r.before === "absent")
      .sort((a, b) => depth(b) - depth(a))
    const dirs = cp.files
      .filter((r) => r.before === "directory")
      .sort((a, b) => depth(a) - depth(b))
    const files = cp.files.filter((r) => r.before === "file")
    for (const ref of [...removals, ...dirs, ...files])
      outcome.set(ref.absPath, undoRef(ref, force))
    for (const ref of cp.unrestorable ?? []) outcome.set(ref.absPath, ref)
  }

  function rewindFiles(
    sessionId: string,
    seq: number,
    opts?: RewindFilesOptions
  ): RewindFilesReport {
    // Newest first; the oldest segment that touched a path decides its outcome.
    const outcome = new Map<string, "restored" | NotRestored>()
    for (const cp of listCheckpoints(sessionId)) {
      if (cp.seq < seq) break
      const skip = opts?.skip
      if (skip?.size) cp.files = cp.files.filter((ref) => !skip.has(ref.absPath))
      undoSegment(cp, outcome, opts?.force === true)
    }
    const report: RewindFilesReport = { restored: [], notRestored: [] }
    for (const [absPath, result] of outcome) {
      if (result === "restored") report.restored.push(absPath)
      else report.notRestored.push(result)
    }
    return report
  }

  function detachFrom(sessionId: string, userTurns: number): void {
    for (const cp of listCheckpoints(sessionId)) {
      if (cp.userTurns >= userTurns && !cp.detached) writeMeta({ ...cp, detached: true })
    }
  }

  function dropFrom(sessionId: string, seq: number): void {
    for (const cp of listCheckpoints(sessionId)) {
      if (cp.seq >= seq) fs.removeTree(segmentDir(home, sessionId, cp.segment))
    }
  }

  function forget(sessionId: string): void {
    open.delete(sessionId)
    fs.removeTree(sessionDir(home, sessionId))
  }

  return {
    openSegment,
    recordPreMutation,
    recordSnapshot,
    commitCheckpoint,
    listCheckpoints,
    rewindFiles,
    detachFrom,
    dropFrom,
    forget,
  }
}

/** Recursively collect every file path under `dir`. */
function walkFiles(dir: string): string[] {
  let entries: nodeFs.Dirent[]
  try {
    entries = nodeFs.readdirSync(dir, { withFileTypes: true }) as nodeFs.Dirent[]
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw err
  }
  const out: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, String(entry.name))
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code

/** Production {@link CheckpointFs} backed by node's synchronous fs. */
export const realCheckpointFs: CheckpointFs = {
  read: (p) => {
    try {
      return nodeFs.readFileSync(p, "utf8")
    } catch (err) {
      if (errno(err) === "ENOENT") return null
      throw err
    }
  },
  write: (p, d) => {
    nodeFs.mkdirSync(path.dirname(p), { recursive: true })
    nodeFs.writeFileSync(p, d)
  },
  readBytes: (p) => {
    try {
      return nodeFs.readFileSync(p)
    } catch (err) {
      if (errno(err) === "ENOENT") return null
      throw err
    }
  },
  writeBytes: (p, d) => {
    nodeFs.mkdirSync(path.dirname(p), { recursive: true })
    nodeFs.writeFileSync(p, d)
  },
  mode: (p) => {
    try {
      return nodeFs.lstatSync(p).mode & 0o777
    } catch {
      return null
    }
  },
  chmod: (p, mode) => {
    try {
      nodeFs.chmodSync(p, mode)
    } catch {
      // Best-effort on platforms/filesystems without POSIX modes (Windows).
    }
  },
  isSymlink: (p) => {
    try {
      return nodeFs.lstatSync(p).isSymbolicLink()
    } catch {
      return false
    }
  },
  size: (p) => {
    try {
      const st = nodeFs.lstatSync(p)
      return st.isFile() ? st.size : null
    } catch {
      return null
    }
  },
  kind: (p) => {
    try {
      // Use lstatSync (matching `remove`) so symlinks are never silently
      // dereferenced outside the workspace.
      const st = nodeFs.lstatSync(p)
      return st.isDirectory() ? "directory" : "file"
    } catch (err) {
      if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") return "absent"
      throw err
    }
  },
  remove: (p) => {
    try {
      if (nodeFs.lstatSync(p).isDirectory()) nodeFs.rmdirSync(p)
      else nodeFs.unlinkSync(p)
      return "removed"
    } catch (err) {
      if (errno(err) === "ENOTEMPTY" || errno(err) === "EEXIST") return "not-empty"
      throw err
    }
  },
  removeTree: (p) => nodeFs.rmSync(p, { recursive: true, force: true }),
  mkdirp: (p) => nodeFs.mkdirSync(p, { recursive: true }),
  listDir: (p) => walkFiles(p),
  listDirectSubdirs: (p) => {
    let entries: nodeFs.Dirent[]
    try {
      entries = nodeFs.readdirSync(p, { withFileTypes: true }) as nodeFs.Dirent[]
    } catch (err) {
      if (errno(err) === "ENOENT") return []
      throw err
    }
    const out: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) out.push(String(entry.name))
    }
    return out
  },
}

/**
 * A {@link CheckpointFs} that keeps the store's own record (shadows and
 * `meta.json` under `root`) in memory and reaches every other path, the
 * workspace files a turn touches and a rewind restores, through `base`.
 *
 * `--no-session` uses it: `/rewind` still undoes a turn's file changes, but no
 * shadow copy or prompt label is ever written under `~/.cognia`, and the whole
 * record is gone with the process.
 */
export function createMemoryRootedCheckpointFs(
  root: string,
  base: CheckpointFs = realCheckpointFs
): CheckpointFs {
  const top = path.resolve(root)
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>()
  const owned = (p: string) => {
    const abs = path.resolve(p)
    return abs === top || abs.startsWith(top + path.sep)
  }
  const below = (dir: string) => {
    const prefix = path.resolve(dir) + path.sep
    return [...files.keys()].filter((file) => file.startsWith(prefix))
  }
  const addParents = (file: string) => {
    for (let dir = path.dirname(file); owned(dir); dir = path.dirname(dir)) {
      dirs.add(dir)
      if (dir === top) break
    }
  }
  const put = (p: string, bytes: Uint8Array) => {
    const abs = path.resolve(p)
    files.set(abs, bytes)
    addParents(abs)
  }
  const kind = (p: string): PathKind => {
    const abs = path.resolve(p)
    if (files.has(abs)) return "file"
    return dirs.has(abs) || below(abs).length > 0 ? "directory" : "absent"
  }
  return {
    read: (p) => {
      if (!owned(p)) return base.read(p)
      const bytes = files.get(path.resolve(p))
      return bytes ? Buffer.from(bytes).toString("utf8") : null
    },
    write: (p, d) => (owned(p) ? put(p, Buffer.from(d, "utf8")) : base.write(p, d)),
    readBytes: (p) => {
      if (!owned(p)) {
        if (base.readBytes) return base.readBytes(p)
        const text = base.read(p)
        return text === null ? null : Buffer.from(text)
      }
      const bytes = files.get(path.resolve(p))
      return bytes ? Uint8Array.from(bytes) : null
    },
    writeBytes: (p, d) => {
      if (owned(p)) put(p, Uint8Array.from(d))
      else if (base.writeBytes) base.writeBytes(p, d)
      else base.write(p, Buffer.from(d).toString("utf8"))
    },
    mode: (p) => (owned(p) ? null : (base.mode?.(p) ?? null)),
    chmod: (p, mode) => {
      if (!owned(p)) base.chmod?.(p, mode)
    },
    size: (p) => {
      if (!owned(p)) return base.size?.(p) ?? null
      return files.get(path.resolve(p))?.byteLength ?? null
    },
    isSymlink: (p) => (owned(p) ? false : (base.isSymlink?.(p) ?? false)),
    kind: (p) => (owned(p) ? kind(p) : base.kind(p)),
    remove: (p) => {
      if (!owned(p)) return base.remove(p)
      const abs = path.resolve(p)
      if (files.delete(abs)) return "removed"
      if (below(abs).length > 0) return "not-empty"
      dirs.delete(abs)
      return "removed"
    },
    removeTree: (p) => {
      if (!owned(p)) return base.removeTree(p)
      const abs = path.resolve(p)
      files.delete(abs)
      for (const file of below(abs)) files.delete(file)
      for (const dir of [...dirs]) {
        if (dir === abs || dir.startsWith(abs + path.sep)) dirs.delete(dir)
      }
    },
    mkdirp: (p) => {
      if (!owned(p)) return base.mkdirp(p)
      const abs = path.resolve(p)
      dirs.add(abs)
      addParents(path.join(abs, "_"))
    },
    listDir: (p) => (owned(p) ? below(p) : base.listDir(p)),
  }
}

/** A rewind can detach or drop an entire segment. Keep its metadata and
 * original shadows alongside the workspace changes so a redo is rewindable. */
export function checkpointRecordPaths(
  home: string,
  id: string,
  cp: Checkpoint,
  includeShadows: boolean
): string[] {
  const dir = segmentDir(home, id, cp.segment)
  const files = [path.join(dir, "meta.json")]
  if (includeShadows) {
    for (const ref of cp.files) {
      if (ref.shadowPath && path.dirname(ref.shadowPath) === path.join(dir, "shadow"))
        files.push(ref.shadowPath)
    }
  }
  return files
}

/** Reuse the checkpoint store in reverse, entirely in memory. Capture before
 * rewind, then seal against the actual post-rewind bytes, including modes. */
export function prepareRedoFiles(home: string, base: CheckpointFs, paths: Iterable<string>) {
  const root = path.join(home, ".redo")
  const fs = createMemoryRootedCheckpointFs(root, base)
  const store = createCheckpointStore({ home: root, fs })
  const id = "reverse"
  const skipped: string[] = []
  const parentLinks = new Map<string, string | null>()
  const links = (file: string) => {
    const result: string[] = []
    for (let p = path.dirname(file); p !== path.dirname(p); p = path.dirname(p)) {
      if (fs.isSymlink?.(p)) result.push(p, nodeFs.readlinkSync(p))
    }
    return result.length ? JSON.stringify(result) : null
  }
  for (const file of new Set(paths)) {
    parentLinks.set(file, links(file))
    if (store.recordPreMutation(id, file)) skipped.push(file)
  }
  return {
    skipped,
    finish() {
      const cp = store.commitCheckpoint(id, { seq: 0, userTurns: 0, label: "", ts: 0 })
      const completed = new Set<string>()
      const expected = cp.files.map((ref) => ({
        state: ref.after,
        mode: fs.mode?.(ref.absPath),
      }))
      return {
        conflicts() {
          const conflicts: string[] = []
          const removed = new Set(
            cp.files.filter((ref) => ref.before === "absent").map((ref) => ref.absPath)
          )
          cp.files.forEach((ref, i) => {
            const p = ref.absPath
            const { state, mode } = expected[i]!
            if (
              links(p) !== parentLinks.get(p) ||
              fs.isSymlink?.(p) ||
              fs.mode?.(p) !== mode ||
              !sameState(fileState(fs, p, fs.readBytes!), state) ||
              (removed.has(p) &&
                state.kind === "directory" &&
                fs.listDir(p).some((child) => !removed.has(child)))
            )
              conflicts.push(p)
          })
          return conflicts
        },
        restore() {
          const report = store.rewindFiles(id, 0, { skip: completed })
          // A later file or transcript write may fail. Advance only successful
          // paths, using our private shadow as the expected bytes so we never
          // adopt a concurrent edit as the new baseline.
          const restored = new Set(report.restored)
          cp.files.forEach((ref, i) => {
            if (!restored.has(ref.absPath)) return
            completed.add(ref.absPath)
            expected[i] = {
              state:
                ref.before === "file"
                  ? fileState(fs, ref.shadowPath!, fs.readBytes!)
                  : { kind: ref.before },
              mode: ref.mode ?? fs.mode?.(ref.absPath),
            }
          })
          return report
        },
      }
    },
  }
}
