/**
 * Export several Files entries as one zip (ADR-0223), built on this device
 * with fflate — nothing is uploaded.
 *
 * Each entry is written as its download (`downloadPayloadFor`): the original
 * bytes of an image or file, the text of an artifact or canvas document.
 * Entries filed in Folders keep their folder path inside the archive; the rest
 * sit at its root. Two entries with the same path get " (2)", " (3)" … before
 * the extension. Media that is already compressed is stored rather than
 * deflated again.
 *
 * The archive is assembled in memory, so its total size is capped; an export
 * above the cap fails before reading anything rather than exhausting memory
 * halfway.
 *
 * Export runs in two steps (ADR-0262 S2, audit F01). `collectFilesZip` reads
 * every entry it can and names the ones it cannot (too large to move here,
 * content gone, or a read that failed) without stopping; `packFilesZip` writes
 * the archive. The page asks the person to confirm a narrower export between
 * the two, so a zip that lacks some of the selection never reads as complete.
 */

import { zip, type Zippable } from "fflate"

import { ROOT_LIBRARY_FOLDER_ID, type LibraryFolder } from "@/lib/db/files-library-types"

import { downloadPayloadFor, type FilesDownloadPayload } from "./download"
import { libraryFolderPath } from "./folder-tree"
import { safeFilename } from "./safe-filename"
import type { FilesEntry } from "./types"

/** Largest export assembled in memory. */
export const FILES_ZIP_MAX_BYTES = 512 * 1024 * 1024

export class FilesExportError extends Error {
  constructor(readonly code: "files_export_too_large" | "files_export_empty") {
    super(code)
    this.name = "FilesExportError"
  }
}

/** Why an entry is left out of an export. */
export type FilesZipSkipReason =
  /** Larger than this device may move in one piece; not read. */
  | "too_large"
  /** Its content is no longer stored. */
  | "missing"
  /** Reading it failed; `code` names why when the error carried one. */
  | "unreadable"

export interface FilesZipSkipped {
  entry: FilesEntry
  reason: FilesZipSkipReason
  code?: string
}

/** What `collectFilesZip` read, ready for `packFilesZip`. */
export interface FilesZipCollection {
  /** Archive paths and their bytes. */
  files: Zippable
  /** How many entries were read. */
  written: number
  /** The entries that could not be, in selection order. */
  skipped: FilesZipSkipped[]
}

/** Media types whose bytes deflate no further. */
function isCompressed(mediaType: string): boolean {
  const type = mediaType.toLowerCase()
  return (
    type.startsWith("image/") ||
    type.startsWith("video/") ||
    type.startsWith("audio/") ||
    type.includes("zip") ||
    type.includes("compressed") ||
    type === "application/pdf"
  )
}

/** "a.txt" → "a (2).txt" for the n-th entry at the same path. */
export function numberedPath(path: string, n: number): string {
  const slash = path.lastIndexOf("/")
  const dir = path.slice(0, slash + 1)
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? `${dir}${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${dir}${name} (${n})`
}

/** The folder path an entry is written under (no leading or trailing slash). */
export function zipFolderPath(
  entry: Pick<FilesEntry, "folderId">,
  folders: readonly LibraryFolder[]
): string {
  if (!entry.folderId || entry.folderId === ROOT_LIBRARY_FOLDER_ID) return ""
  return libraryFolderPath(folders, entry.folderId)
    .map((folder) => safeFilename(folder.name, "folder"))
    .join("/")
}

export interface FilesZipDependencies {
  payloadFor: (
    entry: FilesEntry,
    options?: { signal?: AbortSignal }
  ) => Promise<FilesDownloadPayload | null>
  signal?: AbortSignal
  onProgress?: (progress: { loadedBytes: number; totalBytes: number }) => void
}

function throwIfZipAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError")
  }
}

export interface FilesZipCollectOptions extends Partial<FilesZipDependencies> {
  /** Largest entry this device may read in one piece; larger ones are skipped unread. */
  maxEntryBytes?: number
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && code.length > 0 ? code : undefined
}

function isAbort(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "AbortError"
}

/**
 * Read every entry that can be read, and name the rest with why. Throws
 * `files_export_too_large` past `FILES_ZIP_MAX_BYTES`, an abort when
 * `signal` fires, and, when nothing could be read, the first read error (so
 * an unreachable host says so) or else `files_export_empty`.
 */
export async function collectFilesZip(
  entries: readonly FilesEntry[],
  folders: readonly LibraryFolder[],
  options: FilesZipCollectOptions = {}
): Promise<FilesZipCollection> {
  throwIfZipAborted(options.signal)
  if (entries.length === 0) throw new FilesExportError("files_export_empty")
  const { maxEntryBytes } = options
  const oversized = (entry: FilesEntry) =>
    maxEntryBytes !== undefined && (entry.byteSize ?? 0) > maxEntryBytes
  const known = entries.reduce(
    (sum, entry) => (oversized(entry) ? sum : sum + (entry.byteSize ?? 0)),
    0
  )
  if (known > FILES_ZIP_MAX_BYTES) throw new FilesExportError("files_export_too_large")
  const payloadFor = options.payloadFor ?? downloadPayloadFor

  const files: Zippable = {}
  const taken = new Set<string>()
  const skipped: FilesZipSkipped[] = []
  let firstReadError: unknown
  let written = 0
  let total = 0
  options.onProgress?.({ loadedBytes: 0, totalBytes: known })
  for (const entry of entries) {
    throwIfZipAborted(options.signal)
    if (oversized(entry)) {
      skipped.push({ entry, reason: "too_large" })
      continue
    }
    let payload: FilesDownloadPayload | null
    try {
      payload = options.signal
        ? await payloadFor(entry, { signal: options.signal })
        : await payloadFor(entry)
    } catch (error) {
      if (isAbort(error) || options.signal?.aborted) throw error
      firstReadError ??= error
      const code = errorCodeOf(error)
      skipped.push({ entry, reason: "unreadable", ...(code ? { code } : {}) })
      continue
    }
    throwIfZipAborted(options.signal)
    if (!payload) {
      skipped.push({ entry, reason: "missing" })
      continue
    }
    total += payload.blob.size
    if (total > FILES_ZIP_MAX_BYTES) throw new FilesExportError("files_export_too_large")
    const folder = zipFolderPath(entry, folders)
    const base = folder ? `${folder}/${payload.filename}` : payload.filename
    // Archive paths compare case-insensitively on the systems people unzip on.
    let path = base
    for (let n = 2; taken.has(path.toLowerCase()); n += 1) path = numberedPath(base, n)
    taken.add(path.toLowerCase())
    const bytes = new Uint8Array(await payload.blob.arrayBuffer())
    files[path] = [bytes, { level: isCompressed(payload.blob.type) ? 0 : 6 }]
    written += 1
    options.onProgress?.({
      loadedBytes: total,
      totalBytes: Math.max(known, total),
    })
  }
  if (written === 0) {
    if (firstReadError !== undefined) throw firstReadError
    throw new FilesExportError("files_export_empty")
  }
  return { files, written, skipped }
}

/** The zip of what `collectFilesZip` read. */
export async function packFilesZip(
  collection: FilesZipCollection,
  signal?: AbortSignal
): Promise<Blob> {
  throwIfZipAborted(signal)
  const archive = await new Promise<Uint8Array>((resolve, reject) => {
    zip(collection.files, (error, data) => (error ? reject(error) : resolve(data)))
  })
  throwIfZipAborted(signal)
  return new Blob([archive as BlobPart], { type: "application/zip" })
}
