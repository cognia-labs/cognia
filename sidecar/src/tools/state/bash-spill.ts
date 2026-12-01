// Session-scoped spill log store for oversized `bash` and `verification_batch`
// outputs.
//
// Replaces flat `os.tmpdir()/cognia-bash-*.log` files with:
//   - a private `0o700` session directory under `os.tmpdir()/cognia-bash-logs`,
//   - exclusive `0o600` (`flags: "wx"`) file creation with cryptographic names,
//   - a per-file byte ceiling that stops writing cleanly and records the exact
//     retained range instead of filling disk or discarding the whole log,
//   - a per-session file-count & total-byte quota with FIFO eviction,
//   - TTL sweep for abandoned session directories and deterministic cleanup on
//     session disposal (`disposeSessionBashSpills`),
//   - session-ownership checks so `read` refuses cross-session spill log access.

import fs, { createWriteStream } from "node:fs"
import type { WriteStream } from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { canonicalisePartial } from "../../platform/fs/paths.ts"

export const BASH_SPILL_ROOT = path.join(os.tmpdir(), "cognia-bash-logs")
export const DEFAULT_MAX_SPILL_FILE_BYTES = 10 * 1024 * 1024 // 10 MiB
export const DEFAULT_MAX_SESSION_SPILL_BYTES = 50 * 1024 * 1024 // 50 MiB
export const DEFAULT_MAX_SESSION_SPILL_FILES = 32
export const DEFAULT_SPILL_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

export interface BashSpillLimits {
  maxFileBytes: number
  maxSessionBytes: number
  maxSessionFiles: number
  ttlMs: number
}

export interface BashSpillRecord {
  path: string
  bytes: number
  retainedBytes: number
  totalBytes: number
  retainedChars: number
  totalChars: number
  truncated: boolean
  createdAtMs: number
}

export interface BashSpillFinal {
  path: string
  ok: boolean
  retainedBytes: number
  totalBytes: number
  retainedChars: number
  totalChars: number
  truncated: boolean
}

export interface BashSpillStreamLike {
  destroyed?: boolean
  write(chunk: string): boolean
  end(cb?: () => void): unknown
  destroy(err?: Error): unknown
  on(event: "error", listener: (err: Error) => void): unknown
  once(event: "drain", listener: () => void): unknown
  removeListener?(event: "drain", listener: () => void): unknown
}

export type SpillStreamFactory = (
  filePath: string,
  options: { flags: "wx"; mode: number; encoding: "utf-8" }
) => BashSpillStreamLike

export interface BashSpillWriter {
  readonly path: string
  /** Write a decoded text chunk. Returns `false` when the stream requests backpressure. */
  write(chunk: string): boolean
  /** Register a one-shot drain listener (fired immediately if already closed/errored). */
  onceDrain(listener: () => void): void
  /** Register an error observer (e.g., to resume paused child pipes on ENOSPC). */
  onError(listener: (err: Error) => void): void
  isOk(): boolean
  /** Flush and finalize the spill file, committing it under the session quota. */
  finish(): Promise<BashSpillFinal>
  /** Abort and unlink the spill file (e.g., when output stayed inline or errored). */
  discard(): Promise<void>
}

export interface BashSpillStore {
  readonly sessionId: string
  readonly rootDir: string
  readonly sessionDir: string
  readonly limits: Readonly<BashSpillLimits>
  createSpillWriter(opts?: {
    prefix?: string | undefined
    createStream?: SpillStreamFactory | undefined
  }): BashSpillWriter
  /** Spill an in-memory string (used by `verification_batch` for budgeted outputs). */
  writeSpillText(text: string, prefix?: string): Promise<BashSpillFinal | null>
  /** True iff `absPath` resolves inside this session's private spill directory. */
  ownsPath(absPath: string): boolean
  /** List currently retained spill files in FIFO order (oldest first). */
  listFiles(): readonly BashSpillRecord[]
  /** Remove stale session directories under `rootDir` older than `ttlMs`. */
  sweepExpired(nowMs?: number): Promise<number>
  /** Delete this session's private spill directory and clear tracked entries. */
  dispose(): Promise<void>
}

function sanitizeSessionSegment(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)
  return cleaned || "session"
}

/** Ensure a directory exists with owner-only `0o700` permissions on POSIX. */
function ensurePrivateDirSync(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      /* best-effort on filesystems without POSIX chmod */
    }
  }
}

/**
 * Slice the longest valid UTF-16 prefix of `text` whose UTF-8 byte length is
 * at most `maxBytes` (never splitting a surrogate pair).
 */
function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ""
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(text.slice(0, mid), "utf-8") <= maxBytes) lo = mid
    else hi = mid - 1
  }
  // Avoid leaving an unpaired leading surrogate at the end of the slice.
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1)
    if (code >= 0xd800 && code <= 0xdbff) lo--
  }
  return text.slice(0, lo)
}

function isSameOrInsideDir(targetAbs: string, dirAbs: string): boolean {
  const realTarget = canonicalisePartial(targetAbs)
  const realDir = canonicalisePartial(dirAbs)
  const rel = path.relative(realDir, realTarget)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** True when `absPath` is the Cognia bash spill root or lies anywhere inside it. */
export function isBashSpillPath(absPath: string, rootDir: string = BASH_SPILL_ROOT): boolean {
  return isSameOrInsideDir(absPath, rootDir)
}

/**
 * Authorize read/list/search access to `absPath` against `store`.
 * Non-spill paths are always allowed here; any path at or under the spill root
 * (including the root directory itself) is allowed ONLY when owned by `store`.
 */
export function checkBashSpillAccess(
  absPath: string,
  store: BashSpillStore | undefined
): { allowed: true } | { allowed: false; reason: string } {
  const inSpillRoot =
    isBashSpillPath(absPath) || (store !== undefined && isBashSpillPath(absPath, store.rootDir))
  if (!inSpillRoot) return { allowed: true }
  if (store?.ownsPath(absPath)) return { allowed: true }
  return {
    allowed: false,
    reason: `access denied: bash spill log ${absPath} is not owned by this session`,
  }
}

const activeSessionDirs = new Set<string>()
const sessionStores = new Map<string, BashSpillStore>()

export function createBashSpillStore(
  options: {
    sessionId?: string | undefined
    rootDir?: string | undefined
    limits?: Partial<BashSpillLimits> | undefined
  } = {}
): BashSpillStore {
  const sessionId = options.sessionId || `anon-${randomBytes(4).toString("hex")}`
  const rootDir = path.resolve(options.rootDir ?? BASH_SPILL_ROOT)
  const limits: BashSpillLimits = {
    maxFileBytes: Math.max(128, options.limits?.maxFileBytes ?? DEFAULT_MAX_SPILL_FILE_BYTES),
    maxSessionBytes: Math.max(
      128,
      options.limits?.maxSessionBytes ?? DEFAULT_MAX_SESSION_SPILL_BYTES
    ),
    maxSessionFiles: Math.max(
      1,
      options.limits?.maxSessionFiles ?? DEFAULT_MAX_SESSION_SPILL_FILES
    ),
    ttlMs: Math.max(1_000, options.limits?.ttlMs ?? DEFAULT_SPILL_TTL_MS),
  }
  const dirName = `${sanitizeSessionSegment(sessionId)}-${process.pid}-${randomBytes(6).toString("hex")}`
  const sessionDir = path.join(rootDir, dirName)
  const files: BashSpillRecord[] = []
  let dirCreated = false
  let sweptOnce = false

  const ensureSessionDir = () => {
    ensurePrivateDirSync(rootDir)
    ensurePrivateDirSync(sessionDir)
    dirCreated = true
    activeSessionDirs.add(path.resolve(sessionDir))
    if (!sweptOnce) {
      sweptOnce = true
      void sweepExpired().catch(() => {})
    }
  }

  const totalSessionBytes = () => files.reduce((sum, entry) => sum + entry.bytes, 0)

  const evictForQuota = async (protectedPath: string) => {
    while (
      files.length > 1 &&
      (files.length > limits.maxSessionFiles || totalSessionBytes() > limits.maxSessionBytes)
    ) {
      const victimIndex = files.findIndex((entry) => entry.path !== protectedPath)
      if (victimIndex < 0) break
      const [victim] = files.splice(victimIndex, 1)
      if (victim) {
        await fsp.unlink(victim.path).catch(() => {})
      }
    }
  }

  const defaultCreateStream: SpillStreamFactory = (filePath, opts) =>
    createWriteStream(filePath, opts) as WriteStream

  function createSpillWriter({
    prefix = "cognia-bash",
    createStream = defaultCreateStream,
  }: {
    prefix?: string | undefined
    createStream?: SpillStreamFactory | undefined
  } = {}): BashSpillWriter {
    ensureSessionDir()
    const filePath = path.join(
      sessionDir,
      `${prefix}-${Date.now()}-${randomBytes(8).toString("hex")}.log`
    )
    let ok = true
    let truncated = false
    let retainedBytes = 0
    let totalBytes = 0
    let retainedChars = 0
    let totalChars = 0
    let closed = false
    const errorListeners = new Set<(err: Error) => void>()
    let stream: BashSpillStreamLike | null = null

    const markError = (err: Error) => {
      ok = false
      for (const listener of [...errorListeners]) {
        try {
          listener(err)
        } catch {
          /* ignore listener failure */
        }
      }
    }

    try {
      stream = createStream(filePath, { flags: "wx", mode: 0o600, encoding: "utf-8" })
      stream.on("error", (err) => {
        markError(err)
      })
    } catch (err) {
      markError(err instanceof Error ? err : new Error(String(err)))
      stream = null
    }

    const write = (chunk: string): boolean => {
      if (!chunk) return true
      const chunkBytes = Buffer.byteLength(chunk, "utf-8")
      totalBytes += chunkBytes
      totalChars += chunk.length
      if (!ok || !stream || closed || truncated) return true

      const remaining = limits.maxFileBytes - retainedBytes
      if (chunkBytes <= remaining) {
        retainedBytes += chunkBytes
        retainedChars += chunk.length
        try {
          return stream.write(chunk)
        } catch (err) {
          markError(err instanceof Error ? err : new Error(String(err)))
          return true
        }
      }

      // Fit as much of the chunk as the single-file byte ceiling allows, then
      // mark truncated so we never exceed the file budget.
      const slice = sliceUtf8Prefix(chunk, remaining)
      if (slice.length > 0) {
        retainedBytes += Buffer.byteLength(slice, "utf-8")
        retainedChars += slice.length
        try {
          stream.write(slice)
        } catch (err) {
          markError(err instanceof Error ? err : new Error(String(err)))
        }
      }
      truncated = true
      return true
    }

    const onceDrain = (listener: () => void) => {
      if (!ok || !stream || closed || stream.destroyed) {
        listener()
        return
      }
      const activeStream = stream
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        errorListeners.delete(onStreamError)
        activeStream.removeListener?.("drain", done)
        listener()
      }
      const onStreamError = () => done()
      errorListeners.add(onStreamError)
      activeStream.once("drain", done)
    }

    const onError = (listener: (err: Error) => void) => {
      if (!ok) {
        listener(new Error("spill stream failed"))
        return
      }
      errorListeners.add(listener)
    }

    const finish = async (): Promise<BashSpillFinal> => {
      if (closed) {
        return {
          path: filePath,
          ok,
          retainedBytes,
          totalBytes,
          retainedChars,
          totalChars,
          truncated,
        }
      }
      closed = true
      if (stream && ok && !stream.destroyed) {
        if (truncated) {
          const trailer = `\n[cognia-bash-spill: retained first ${retainedBytes} of ${totalBytes} bytes (${retainedChars} of ${totalChars} characters); remaining output omitted by single-file log limit]\n`
          try {
            stream.write(trailer)
          } catch {
            ok = false
          }
        }
        await new Promise<void>((resolve) => {
          let settled = false
          const done = () => {
            if (settled) return
            settled = true
            errorListeners.delete(onFinishError)
            resolve()
          }
          const onFinishError = () => done()
          errorListeners.add(onFinishError)
          try {
            stream!.end(done)
          } catch {
            ok = false
            done()
          }
        })
      } else if (stream && !stream.destroyed) {
        try {
          stream.destroy()
        } catch {
          /* already torn down */
        }
      }

      if (!ok) {
        await fsp.unlink(filePath).catch(() => {})
      } else {
        let onDiskBytes = retainedBytes
        try {
          const st = await fsp.stat(filePath)
          onDiskBytes = st.size
          if (process.platform !== "win32") {
            await fsp.chmod(filePath, 0o600).catch(() => {})
          }
        } catch {
          ok = false
        }
        if (ok) {
          files.push({
            path: filePath,
            bytes: onDiskBytes,
            retainedBytes,
            totalBytes,
            retainedChars,
            totalChars,
            truncated,
            createdAtMs: Date.now(),
          })
          await evictForQuota(filePath)
        } else {
          await fsp.unlink(filePath).catch(() => {})
        }
      }

      return { path: filePath, ok, retainedBytes, totalBytes, retainedChars, totalChars, truncated }
    }

    const discard = async (): Promise<void> => {
      closed = true
      ok = false
      if (stream && !stream.destroyed) {
        try {
          stream.destroy()
        } catch {
          /* ignore */
        }
      }
      await fsp.unlink(filePath).catch(() => {})
    }

    return {
      path: filePath,
      write,
      onceDrain,
      onError,
      isOk: () => ok,
      finish,
      discard,
    }
  }

  async function writeSpillText(
    text: string,
    prefix = "cognia-bash"
  ): Promise<BashSpillFinal | null> {
    const writer = createSpillWriter({ prefix })
    if (!writer.isOk()) {
      await writer.discard()
      return null
    }
    writer.write(text)
    const final = await writer.finish()
    return final.ok ? final : null
  }

  function ownsPath(absPath: string): boolean {
    if (!dirCreated) return false
    return isSameOrInsideDir(absPath, sessionDir)
  }

  async function sweepExpired(nowMs = Date.now()): Promise<number> {
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(rootDir, { withFileTypes: true })
    } catch {
      return 0
    }
    let removed = 0
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = path.resolve(rootDir, entry.name)
      if (full === path.resolve(sessionDir) || activeSessionDirs.has(full)) continue
      try {
        const st = await fsp.stat(full)
        if (nowMs - st.mtimeMs >= limits.ttlMs) {
          await fsp.rm(full, { recursive: true, force: true })
          removed++
        }
      } catch {
        /* ignore concurrent removal */
      }
    }
    return removed
  }

  async function dispose(): Promise<void> {
    files.length = 0
    activeSessionDirs.delete(path.resolve(sessionDir))
    if (!dirCreated) return
    dirCreated = false
    await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {})
  }

  return {
    sessionId,
    rootDir,
    sessionDir,
    limits,
    createSpillWriter,
    writeSpillText,
    ownsPath,
    listFiles: () => [...files],
    sweepExpired,
    dispose,
  }
}

/** Look up an existing session's spill store without creating one. */
export function getSessionBashSpillStore(
  sessionId: string | undefined
): BashSpillStore | undefined {
  if (!sessionId) return undefined
  return sessionStores.get(sessionId)
}

/** Return the session's shared spill store (creating one lazily when absent). */
export function getOrCreateSessionBashSpillStore(sessionId: string | undefined): BashSpillStore {
  if (!sessionId) return createBashSpillStore()
  let store = sessionStores.get(sessionId)
  if (!store) {
    store = createBashSpillStore({ sessionId })
    sessionStores.set(sessionId, store)
  }
  return store
}

/** Dispose and remove all spill logs owned by `sessionId` (called at session teardown). */
export async function disposeSessionBashSpills(sessionId: string | undefined): Promise<void> {
  if (!sessionId) return
  const store = sessionStores.get(sessionId)
  sessionStores.delete(sessionId)
  if (store) await store.dispose()
}
