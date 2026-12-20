/**
 * The local side of the `files` command's transfers (ADR-0262): files on disk
 * as upload sources, a directory as a list of files, and download targets
 * that resume.
 *
 * A download is written to `<dest>.cognia-part`, with `<dest>.cognia-part.json`
 * naming the version it holds. A later run that asks for the same version
 * continues from the bytes already there (the downloader hashes them again);
 * any other version starts over. Only verified bytes are renamed onto `dest`.
 */

import { randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

import { TeamFileIntegrityError, type TeamFileByteSink } from "@/lib/team-files/download"
import type { TeamFileByteSource } from "@/lib/team-files/upload"

/** A file opened for upload, with what it looked like when opened. */
export interface LocalFileSource {
  source: TeamFileByteSource
  size: number
  mtimeMs: number
  close(): Promise<void>
}

/** Open `file` as a byte source. A short read tells the uploader the file changed. */
export async function openLocalFileSource(file: string): Promise<LocalFileSource> {
  const handle = await fs.open(file, "r")
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error(`${file} is not a regular file`)
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      source: {
        size: stat.size,
        read: async (offset, length) => {
          const buffer = Buffer.alloc(length)
          let filled = 0
          while (filled < length) {
            const { bytesRead } = await handle.read(
              buffer,
              filled,
              length - filled,
              offset + filled
            )
            if (bytesRead === 0) break
            filled += bytesRead
          }
          return new Uint8Array(buffer.buffer, buffer.byteOffset, filled)
        },
      },
      close: () => handle.close(),
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export interface LocalTreeFile {
  absolute: string
  /** `/`-separated, NFC, relative to the walked root. */
  relative: string
}

export interface LocalTreeSkip {
  absolute: string
  reason: "symlink" | "special"
}

/**
 * Every regular file under `root`, sorted by relative path. Symbolic links are
 * not followed and other special files are skipped; both are reported.
 */
export async function walkLocalTree(
  root: string
): Promise<{ files: LocalTreeFile[]; skipped: LocalTreeSkip[] }> {
  const files: LocalTreeFile[] = []
  const skipped: LocalTreeSkip[] = []
  async function visit(dir: string, prefix: string[]): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      const segments = [...prefix, entry.name.normalize("NFC")]
      if (entry.isSymbolicLink()) skipped.push({ absolute, reason: "symlink" })
      else if (entry.isDirectory()) await visit(absolute, segments)
      else if (entry.isFile()) files.push({ absolute, relative: segments.join("/") })
      else skipped.push({ absolute, reason: "special" })
    }
  }
  await visit(root, [])
  files.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))
  return { files, skipped }
}

/** The version a download target holds. */
export interface DownloadedVersion {
  entryId: string
  versionId: string
  byteLength: number
  sha256: string
}

export interface LocalDownloadTarget {
  sink: TeamFileByteSink
  /** Re-verify the active temp file on disk and atomically publish it onto `dest`. */
  commit(): Promise<void>
  /** Save an unfinished partial download back to `<dest>.cognia-part` for later resume. */
  preservePartial(): Promise<void>
  /** Discard this attempt's private temp file without touching `<dest>` or shared partials. */
  abort(): Promise<void>
}

export interface LocalDownloadTargetOptions {
  /** Replace an existing destination file (`--force`); false uses non-clobbering link publish. */
  overwrite?: boolean
}

/** `<dest>.cognia-part`: where an unfinished download of `dest` is kept between runs. */
export function partialDownloadPath(dest: string): string {
  return `${dest}.cognia-part`
}

const READ_CHUNK_BYTES = 1024 * 1024

async function readMeta(file: string): Promise<DownloadedVersion | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<DownloadedVersion>
    return typeof parsed.versionId === "string" &&
      typeof parsed.entryId === "string" &&
      typeof parsed.sha256 === "string" &&
      typeof parsed.byteLength === "number"
      ? (parsed as DownloadedVersion)
      : null
  } catch {
    return null
  }
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await fs.stat(file)).size
  } catch {
    return null
  }
}

async function verifyFileOnDisk(file: string, expected: DownloadedVersion): Promise<void> {
  const hasher = sha256.create()
  let byteLength = 0
  for await (const chunk of readChunks(file)) {
    hasher.update(chunk)
    byteLength += chunk.length
  }
  const actual = bytesToHex(hasher.digest())
  if (byteLength !== expected.byteLength || actual !== expected.sha256.toLowerCase()) {
    throw new TeamFileIntegrityError(
      expected.sha256,
      byteLength !== expected.byteLength ? `length ${byteLength} (${actual})` : actual
    )
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  )
}

/**
 * A resumable download of `version` to `dest`.
 *
 * Each active download owns a private `<dest>.cognia-part.<pid>.<uuid>` file so
 * concurrent downloads targeting the same `dest` can never overwrite each
 * other's bytes or cause ENOENT at commit time. A prior interrupted run's
 * `<dest>.cognia-part` is claimed atomically via rename when its metadata
 * matches `version`, and returned via {@link LocalDownloadTarget.preservePartial}
 * if this attempt is interrupted before commit.
 */
export async function localDownloadTarget(
  dest: string,
  version: DownloadedVersion,
  options: LocalDownloadTargetOptions = {}
): Promise<LocalDownloadTarget> {
  await fs.mkdir(path.dirname(dest), { recursive: true })
  const part = partialDownloadPath(dest)
  const meta = `${part}.json`
  const active = `${part}.${process.pid}.${randomUUID()}.active`
  const overwrite = options.overwrite ?? true
  let writeHandle: fs.FileHandle | null = null
  let openingHandle: Promise<fs.FileHandle> | null = null

  const openWriteHandle = async (): Promise<fs.FileHandle> => {
    if (writeHandle) return writeHandle
    if (!openingHandle) {
      openingHandle = fs
        .open(active, "a", 0o600)
        .then((handle) => {
          writeHandle = handle
          return handle
        })
        .finally(() => {
          openingHandle = null
        })
    }
    return openingHandle
  }

  const closeWriteHandle = async () => {
    if (openingHandle) {
      try {
        await openingHandle
      } catch {
        openingHandle = null
      }
    }
    if (!writeHandle) return
    const h = writeHandle
    writeHandle = null
    await h.close()
  }

  const writeAll = async (handle: fs.FileHandle, bytes: Uint8Array): Promise<void> => {
    let offset = 0
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset)
      if (bytesWritten <= 0) throw new Error("short write to download staging file")
      offset += bytesWritten
    }
  }

  const ensureActive = async () => {
    await closeWriteHandle()
    await fs.writeFile(active, new Uint8Array(), { mode: 0o600 })
  }

  return {
    sink: {
      held: async () => {
        await closeWriteHandle()
        // Atomically claim a matching saved partial if one exists and nobody else claimed it.
        const recorded = await readMeta(meta)
        const same =
          recorded !== null &&
          recorded.entryId === version.entryId &&
          recorded.versionId === version.versionId &&
          recorded.sha256 === version.sha256 &&
          recorded.byteLength === version.byteLength
        if (same) {
          try {
            await fs.rename(part, active)
            await fs.rm(meta, { force: true }).catch(() => undefined)
            const claimedSize = await sizeOf(active)
            if (claimedSize !== null && claimedSize <= version.byteLength) {
              return claimedSize
            }
          } catch {
            // Another concurrent download claimed or removed the partial first.
          }
        }
        await ensureActive()
        return 0
      },
      readHeld: async function* () {
        await closeWriteHandle()
        yield* readChunks(active)
      },
      append: async (bytes) => {
        const handle = await openWriteHandle()
        await writeAll(handle, bytes)
      },
      reset: () => ensureActive(),
    },
    commit: async () => {
      await closeWriteHandle()
      try {
        // Re-verify the exact file being published on disk before moving it into place.
        await verifyFileOnDisk(active, version)
      } catch (error) {
        await fs.rm(active, { force: true }).catch(() => undefined)
        throw error
      }
      if (overwrite) {
        await fs.rename(active, dest)
        // Clean up any stale shared checkpoint that matched this version.
        const recorded = await readMeta(meta)
        if (recorded && recorded.versionId === version.versionId) {
          await fs.rm(part, { force: true }).catch(() => undefined)
          await fs.rm(meta, { force: true }).catch(() => undefined)
        }
        return
      }
      // Non-overwrite publish: atomic hardlink fails with EEXIST if another
      // download or process already created `dest` concurrently.
      try {
        await fs.link(active, dest)
        await fs.unlink(active)
      } catch (error) {
        if (isErrno(error, "EEXIST")) {
          await fs.rm(active, { force: true }).catch(() => undefined)
          throw error
        }
        if (isErrno(error, "EPERM") || isErrno(error, "ENOSYS") || isErrno(error, "EXDEV")) {
          const exists = await sizeOf(dest)
          if (exists !== null) {
            await fs.rm(active, { force: true }).catch(() => undefined)
            const eexist = Object.assign(new Error(`EEXIST: ${dest}`), { code: "EEXIST" })
            throw eexist
          }
          await fs.rename(active, dest)
          return
        }
        await fs.rm(active, { force: true }).catch(() => undefined)
        throw error
      }
    },
    preservePartial: async () => {
      await closeWriteHandle()
      const size = await sizeOf(active)
      if (size === null || size === 0 || size >= version.byteLength) {
        await fs.rm(active, { force: true }).catch(() => undefined)
        return
      }
      try {
        await fs.rename(active, part)
        const tmpMeta = `${meta}.${process.pid}.${randomUUID()}`
        await fs.writeFile(tmpMeta, JSON.stringify(version), { mode: 0o600 })
        await fs.rename(tmpMeta, meta)
      } catch {
        await fs.rm(active, { force: true }).catch(() => undefined)
      }
    },
    abort: async () => {
      await closeWriteHandle().catch(() => undefined)
      await fs.rm(active, { force: true }).catch(() => undefined)
    },
  }
}

async function* readChunks(file: string): AsyncIterable<Uint8Array> {
  const stream = createReadStream(file, { highWaterMark: READ_CHUNK_BYTES })
  for await (const chunk of stream) {
    const buffer = chunk as Buffer
    yield new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length)
  }
}

/**
 * A sink that writes straight through (standard output). It cannot take
 * bytes back, so once anything is written a restart is refused.
 */
export function streamByteSink(write: (bytes: Uint8Array) => Promise<void>): TeamFileByteSink {
  let written = 0
  return {
    held: async () => 0,
    readHeld: async function* () {},
    append: async (bytes) => {
      await write(bytes)
      written += bytes.length
    },
    reset: async () => {
      if (written > 0) {
        throw new Error("the download broke after part of it was written; run the command again")
      }
    },
  }
}
