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

import { createReadStream } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

import type { TeamFileByteSink } from "@/lib/team-files/download"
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
  /** Move the verified bytes onto the destination. */
  commit(): Promise<void>
}

/** `<dest>.cognia-part`: where an unfinished download of `dest` is kept. */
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

/** A resumable download of `version` to `dest`. */
export async function localDownloadTarget(
  dest: string,
  version: DownloadedVersion
): Promise<LocalDownloadTarget> {
  await fs.mkdir(path.dirname(dest), { recursive: true })
  const part = partialDownloadPath(dest)
  const meta = `${part}.json`
  const start = async () => {
    await fs.writeFile(part, new Uint8Array())
    await fs.writeFile(meta, JSON.stringify(version), { mode: 0o600 })
  }
  return {
    sink: {
      held: async () => {
        const recorded = await readMeta(meta)
        const size = await sizeOf(part)
        const same =
          recorded !== null &&
          recorded.entryId === version.entryId &&
          recorded.versionId === version.versionId &&
          recorded.sha256 === version.sha256 &&
          recorded.byteLength === version.byteLength
        if (same && size !== null && size <= version.byteLength) return size
        await start()
        return 0
      },
      readHeld: () => readChunks(part),
      append: (bytes) => fs.appendFile(part, bytes),
      reset: () => fs.writeFile(part, new Uint8Array()),
    },
    commit: async () => {
      await fs.rename(part, dest)
      await fs.rm(meta, { force: true })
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
