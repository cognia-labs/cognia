/**
 * Content-addressed side-file store (`<root>/binary/<sha256>`) and kernel-backed
 * SQLite writer leases for `sqlite-indexeddb`.
 *
 * Compatible with `crates/cognia-companion/src/backup.rs`:
 * - Side files live at `<root>/binary/<64-hex-sha256>` with `0600` permissions.
 * - Cross-process fencing uses SQLite kernel locks (`BEGIN IMMEDIATE`) on
 *   `.<store>-writer.sqlite` (`.backup-writer.sqlite`, `.binary-writer.sqlite`,
 *   `.sqlite-writer.sqlite`), which the OS releases automatically on process exit.
 * - Async writes (`writeBinaryAsync`) run off the event loop via `fs.promises`
 *   so Blob writes never stall the main thread with `Atomics.wait`.
 */
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

/** Binary values up to this size remain inline in the SQLite row. */
export const INLINE_BINARY_LIMIT = 16 * 1024

/** Grace period before an unreferenced side file may be garbage-collected. */
export const BINARY_PRUNE_GRACE_MS = 60 * 60 * 1000

const SHA256_HEX = /^[a-f0-9]{64}$/

export type WriterLeaseStore =
  "sqlite" | "binary" | "backup" | `eval-${string}` | `worker-${string}`

export class WriterBusyError extends Error {
  readonly code = "writer-busy" as const
  constructor(message: string) {
    super(message)
    this.name = "WriterBusyError"
  }
}

const localSharedLeases = new Map<string, { holders: number; release: () => void }>()

function leaseFile(root: string, store: WriterLeaseStore): string {
  return path.join(root, `.${store}-writer.sqlite`)
}

/**
 * Acquire an OS kernel lock backed by a sidecar SQLite file (`BEGIN IMMEDIATE`).
 * Released automatically by the kernel on process crash.
 */
export function acquireWriterLease(
  root: string,
  store: WriterLeaseStore,
  opts: { shared?: boolean } = {}
): () => void {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const key = path.join(fs.realpathSync(root), path.basename(leaseFile(root, store)))
  if (opts.shared) {
    let lease = localSharedLeases.get(key)
    if (!lease) {
      lease = { holders: 0, release: acquireWriterLease(root, store) }
      localSharedLeases.set(key, lease)
    }
    lease.holders += 1
    let released = false
    return () => {
      if (released) return
      released = true
      if (--lease.holders === 0) {
        try {
          lease.release()
        } finally {
          localSharedLeases.delete(key)
        }
      }
    }
  }
  const db = new DatabaseSync(key)
  try {
    if (process.platform !== "win32") fs.chmodSync(key, 0o600)
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;")
  } catch (error) {
    db.close()
    const code = (error as { errcode?: number }).errcode
    if (code === 5 || code === 6) {
      throw new WriterBusyError(`${store} store has a live writer; stop it before maintenance`)
    }
    throw error
  }
  let released = false
  return () => {
    if (released) return
    released = true
    db.close()
  }
}

export function hasLiveWriter(root: string, store: WriterLeaseStore): boolean {
  if (!fs.existsSync(leaseFile(root, store))) return false
  try {
    acquireWriterLease(root, store)()
    return false
  } catch (error) {
    if (error instanceof WriterBusyError) return true
    throw error
  }
}

export function binaryDir(root: string): string {
  return path.join(root, "binary")
}

/** Make a create, rename or delete inside `dir` survive a power loss. */
export function syncDirectorySync(dir: string): void {
  if (process.platform === "win32") return
  const fd = fs.openSync(dir, "r")
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

async function syncDirectoryAsync(dir: string): Promise<void> {
  if (process.platform === "win32") return
  const handle = await fsp.open(dir, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

const COMPARE_CHUNK_BYTES = 1024 * 1024

/** Same length is not the same content: a damaged file must be replaced, not referenced again. */
function holdsBytesSync(file: string, bytes: Uint8Array): boolean {
  const fd = fs.openSync(file, "r")
  try {
    if (fs.fstatSync(fd).size !== bytes.byteLength) return false
    const chunk = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, bytes.byteLength))
    for (let offset = 0; offset < bytes.byteLength;) {
      const count = fs.readSync(fd, chunk, 0, chunk.byteLength, offset)
      if (count === 0 || !chunk.subarray(0, count).equals(bytes.subarray(offset, offset + count))) {
        return false
      }
      offset += count
    }
    return true
  } finally {
    fs.closeSync(fd)
  }
}

async function holdsBytesAsync(file: string, bytes: Uint8Array): Promise<boolean> {
  const handle = await fsp.open(file, "r")
  try {
    if ((await handle.stat()).size !== bytes.byteLength) return false
    const chunk = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, bytes.byteLength))
    for (let offset = 0; offset < bytes.byteLength;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, offset)
      if (
        bytesRead === 0 ||
        !chunk.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))
      ) {
        return false
      }
      offset += bytesRead
    }
    return true
  } finally {
    await handle.close()
  }
}

/**
 * Restart the GC grace period of a side file a pending write is about to
 * reference again. False when the file is gone or cut short, in which case the
 * caller has to persist the bytes anew.
 */
export async function retainBinaryAsync(
  root: string,
  reference: string,
  byteLength: number
): Promise<boolean> {
  const release = acquireWriterLease(root, "binary", { shared: true })
  try {
    const file = path.join(binaryDir(root), reference)
    const now = new Date()
    // Touch by path before looking at the size: once this succeeds the sweep
    // leaves the file alone for longer than any transaction stays open.
    await fsp.utimes(file, now, now)
    return (await fsp.stat(file)).size === byteLength
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  } finally {
    release()
  }
}

/** Persist `bytes` synchronously and durably, returning its 64-hex SHA-256 ref. */
export function writeBinarySync(root: string, bytes: Uint8Array): string {
  const release = acquireWriterLease(root, "binary", { shared: true })
  try {
    const reference = createHash("sha256").update(bytes).digest("hex")
    const dir = binaryDir(root)
    const file = path.join(dir, reference)
    if (fs.existsSync(file) && holdsBytesSync(file, bytes)) {
      const now = new Date()
      fs.utimesSync(file, now, now)
      syncDirectorySync(dir)
      return reference
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const staging = path.join(dir, `.tmp-${randomUUID()}`)
    const fd = fs.openSync(staging, "wx", 0o600)
    try {
      let written = 0
      while (written < bytes.byteLength) {
        written += fs.writeSync(fd, bytes, written, bytes.byteLength - written)
      }
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.renameSync(staging, file)
    } catch (error) {
      fs.rmSync(staging, { force: true })
      throw error
    }
    syncDirectorySync(dir)
    return reference
  } finally {
    release()
  }
}

/**
 * Persist `bytes` asynchronously off the event loop (`fs.promises`), returning
 * its 64-hex SHA-256 ref. Atomic temp-file + `fsync` + `rename` + dir `fsync`.
 */
export async function writeBinaryAsync(root: string, bytes: Uint8Array): Promise<string> {
  const release = acquireWriterLease(root, "binary", { shared: true })
  try {
    const reference = createHash("sha256").update(bytes).digest("hex")
    const dir = binaryDir(root)
    const file = path.join(dir, reference)
    try {
      const now = new Date()
      // Before reading: a sweep between two awaits must not take the file.
      await fsp.utimes(file, now, now)
      if (await holdsBytesAsync(file, bytes)) {
        await syncDirectoryAsync(dir)
        return reference
      }
    } catch {
      // File absent — write below.
    }
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    const staging = path.join(dir, `.tmp-${randomUUID()}`)
    const handle = await fsp.open(staging, "wx", 0o600)
    try {
      let written = 0
      while (written < bytes.byteLength) {
        const res = await handle.write(bytes, written, bytes.byteLength - written)
        written += res.bytesWritten
      }
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await fsp.rename(staging, file)
    } catch (error) {
      await fsp.rm(staging, { force: true }).catch(() => {})
      throw error
    }
    await syncDirectoryAsync(dir)
    return reference
  } finally {
    release()
  }
}

/** Read and integrity-verify one side file (length + SHA-256). */
export function readBinarySync(
  root: string,
  reference: string,
  byteLength: number
): Uint8Array<ArrayBuffer> {
  if (!SHA256_HEX.test(reference)) {
    throw new Error("invalid durability binary reference")
  }
  const file = path.join(binaryDir(root), reference)
  if (!fs.existsSync(file)) {
    throw new Error(`durability binary ${reference} is missing`)
  }
  const buf = fs.readFileSync(file)
  const bytes = new Uint8Array(new ArrayBuffer(buf.byteLength))
  bytes.set(buf)
  if (bytes.byteLength !== byteLength) {
    throw new Error(`durability binary ${reference} has the wrong length`)
  }
  if (createHash("sha256").update(bytes).digest("hex") !== reference) {
    throw new Error(`durability binary ${reference} does not match its content hash`)
  }
  return bytes
}

/** Verify that a side file exists, has the right byte length, and matches SHA-256. */
export function verifyBinarySync(root: string, reference: string, byteLength: number): void {
  readBinarySync(root, reference, byteLength)
}

/** Shared kernel lock of the processes that read side files through a copy of the store. */
const BINARY_READERS_FILE = ".binary-readers.lock"

/**
 * Keep every side file in place for a process that is about to copy the store
 * and read rows from the copy: the owner cannot see which files such a copy
 * still needs. Take it before copying. The kernel drops it with the process.
 */
export function holdBinaries(root: string): () => void {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = path.join(root, BINARY_READERS_FILE)
  const db = new DatabaseSync(file)
  try {
    if (process.platform !== "win32") fs.chmodSync(file, 0o600)
    // A read inside a transaction holds SQLite's SHARED lock until it ends.
    // The timeout outlasts a removal that is already in progress.
    db.exec("PRAGMA busy_timeout = 5000; BEGIN;")
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()
  } catch (error) {
    db.close()
    throw error
  }
  let released = false
  return () => {
    if (released) return
    released = true
    db.close()
  }
}

/** Shut out `holdBinaries` while files are removed; null while someone holds them. */
function excludeBinaryHolders(root: string): (() => void) | null {
  const file = path.join(root, BINARY_READERS_FILE)
  // Whoever creates it from here on copies the store after this removal.
  if (!fs.existsSync(file)) return () => {}
  const db = new DatabaseSync(file)
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;")
  } catch (error) {
    db.close()
    const code = (error as { errcode?: number }).errcode
    if (code === 5 || code === 6) return null
    throw error
  }
  return () => db.close()
}

/** Whether `name` in `binary/` is a side file or an abandoned staging file. */
export function isCollectableBinary(name: string): boolean {
  return SHA256_HEX.test(name) || name.startsWith(".tmp-")
}

/** Whether nothing wrote or retained the file during the last `graceMs`. */
export function isBinaryAged(
  root: string,
  name: string,
  now: number,
  graceMs: number = BINARY_PRUNE_GRACE_MS
): boolean {
  const stat = fs.statSync(path.join(binaryDir(root), name), { throwIfNoEntry: false })
  return stat !== undefined && now - stat.mtimeMs >= graceMs
}

/**
 * Remove the files in `names` whose grace period is over, and return them.
 * Removes nothing while a Host backup copies the store (`.backup-writer.sqlite`)
 * or a follower reads a copy of it (`holdBinaries`).
 */
export function removeBinaries(
  root: string,
  names: Iterable<string>,
  now: number = Date.now(),
  graceMs: number = BINARY_PRUNE_GRACE_MS
): string[] {
  const releases: Array<() => void> = []
  try {
    const releaseHolders = excludeBinaryHolders(root)
    if (!releaseHolders) return []
    releases.push(releaseHolders)
    releases.push(acquireWriterLease(root, "backup"))
    releases.push(acquireWriterLease(root, "binary", { shared: true }))
    const removed: string[] = []
    for (const name of names) {
      if (!isBinaryAged(root, name, now, graceMs)) continue
      fs.rmSync(path.join(binaryDir(root), name), { force: true })
      removed.push(name)
    }
    if (removed.length > 0) syncDirectorySync(binaryDir(root))
    return removed.sort()
  } catch (error) {
    if (error instanceof WriterBusyError) return []
    throw error
  } finally {
    for (const release of releases.reverse()) release()
  }
}

/** Remove every side and staging file that `keep` does not list; see `removeBinaries`. */
export function pruneBinaries(
  root: string,
  keep: ReadonlySet<string>,
  now: number = Date.now(),
  graceMs: number = BINARY_PRUNE_GRACE_MS
): string[] {
  const dir = binaryDir(root)
  if (!fs.existsSync(dir)) return []
  const names = fs.readdirSync(dir)
  return removeBinaries(
    root,
    names.filter((name) => isCollectableBinary(name) && !keep.has(name)),
    now,
    graceMs
  )
}
