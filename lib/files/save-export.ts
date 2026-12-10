"use client"

/**
 * Unified cross-platform single-file saver with location feedback.
 *
 * This is the missing shared unit the codebase needed: a saver that works on
 * ALL three shells (Tauri / Capacitor / web), accepts text *and* binary, and
 * reports *where* the file landed so callers can tell the user. Prior to this
 * module the save logic was duplicated across `use-single-export`,
 * `use-batch-export`, `message-list`, and `mobile-backup-section`, and the
 * Capacitor branch was simply missing — the `<a download>` anchor silently
 * no-ops inside a WKWebView / Android WebView, so mobile exports vanished.
 *
 * It does NOT reimplement primitives — it composes existing ones:
 *   - Tauri:     `@tauri-apps/plugin-dialog` save() + `@tauri-apps/plugin-fs`
 *                + `registerDialogPathInRust` (allowed-roots containment)
 *   - Capacitor: `lib/capacitor/filesystem.writeFile` (+ `encodeBase64`)
 *   - Web:       `lib/files/download.downloadBlob`
 *
 * `lib/files/file-bridge.ts:saveFileAs` is intentionally left untouched: it
 * serves the skills export flow through the Rust-confined write command and a
 * different (boolean) contract.
 */

import { isTauri, isCapacitor, type Platform } from "@/lib/platform/detect"
import { registerDialogPathInRust } from "@/lib/files/allowed-roots-sync"
import {
  appendFile as capacitorAppendFile,
  deleteFile as capacitorDeleteFile,
  listDir as capacitorListDir,
  mkdir as capacitorMkdir,
  writeFile as capacitorWriteFile,
  type Directory,
} from "@/lib/capacitor/filesystem"
import { uniqueFilename } from "@/lib/files/export-filename"
import { downloadBlob } from "@/lib/files/download"
import { encodeBase64 } from "@/lib/share/encoding"

export type ExportData = string | Uint8Array | Blob

export interface SaveExportOptions {
  /** Reject stale operations after a native dialog or another asynchronous step. */
  shouldContinue?: () => boolean
  /** Suggested filename incl. extension (e.g. "cognia-chat-2026-06-17.md"). */
  filename: string
  data: ExportData
  mimeType: string
  /** Tauri save-dialog filter spec; derived from the filename extension when omitted. */
  filters?: { name: string; extensions: string[] }[]
  /**
   * Directory the Tauri save dialog opens in. Without it the dialog lands
   * wherever the user saved last, which is rarely the project they are working
   * in. Ignored on Capacitor and web, whose save paths are not user-chosen.
   */
  defaultDirectory?: string
  /** Capacitor sub-path under the chosen directory. Default "cognia/exports". */
  mobileSubdir?: string
  /** Capacitor base directory. Default "documents" (visible in the Files app). */
  mobileDirectory?: Directory
}

export type SaveExportConfirmation = "written" | "handed-off"

export type SaveExportOutcome =
  | {
      kind: "saved"
      platform: Platform
      location: string
      uri?: string
      filename: string
      /**
       * Distinguishes native disk/filesystem writes (`"written"`) from browser
       * download handoffs (`"handed-off"`), where the web shell cannot confirm
       * whether the user completed or cancelled the browser save.
       */
      confirmation?: SaveExportConfirmation
    }
  | { kind: "cancelled" }
  | { kind: "error"; message: string }

export interface SaveExportStreamOptions {
  shouldContinue?: () => boolean
  filename: string
  stream: AsyncIterable<Uint8Array>
  mimeType: string
  mobileSubdir?: string
  mobileDirectory?: Directory
  /** Chunk size for Capacitor incremental writes (aligned down to a multiple of 3 for base64). */
  mobileChunkBytes?: number
}

export type SaveExportStreamOutcome =
  | {
      kind: "saved"
      platform: Platform
      location: string
      uri?: string
      filename: string
      sizeBytes: number
      confirmation?: SaveExportConfirmation
    }
  | { kind: "cancelled" }
  | { kind: "error"; message: string }

/** Default mobile chunk flush size (192 KiB, evenly divisible by 3 for base64). */
export const MOBILE_STREAM_CHUNK_BYTES = 192 * 1024

/**
 * Stream an export directly into Capacitor Filesystem via bounded base64-aligned
 * `writeFile` + `appendFile` chunks so mobile WebViews never buffer an entire
 * backup as a contiguous Blob + ArrayBuffer + base64 string.
 */
export async function saveExportStream(
  opts: SaveExportStreamOptions
): Promise<SaveExportStreamOutcome> {
  try {
    if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
    if (isCapacitor()) {
      const outcome = await saveStreamViaCapacitor(opts)
      if (outcome.kind === "unsupported") {
        return { kind: "error", message: "native file system is unavailable" }
      }
      return outcome
    }
    const parts: Blob[] = []
    let sizeBytes = 0
    for await (const chunk of opts.stream) {
      if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
      if (chunk.byteLength === 0) continue
      sizeBytes += chunk.byteLength
      parts.push(new Blob([chunk as BlobPart]))
    }
    const saved = await saveExport({
      filename: opts.filename,
      data: new Blob(parts, { type: opts.mimeType }),
      mimeType: opts.mimeType,
      mobileSubdir: opts.mobileSubdir,
      mobileDirectory: opts.mobileDirectory,
      shouldContinue: opts.shouldContinue,
    })
    if (saved.kind === "saved") return { ...saved, sizeBytes }
    return saved
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) }
  }
}

/** Save a file to disk on whichever platform we're running, returning where it went. */
export async function saveExport(opts: SaveExportOptions): Promise<SaveExportOutcome> {
  try {
    if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
    if (isTauri()) return await saveViaTauri(opts)
    if (isCapacitor()) {
      const outcome = await saveViaCapacitor(opts)
      // `isCapacitor()` is only true inside the native shell, so "unsupported"
      // means the Filesystem plugin is missing from this build. A web download
      // is a silent no-op in that WebView, so falling back to it reported a
      // file that was never written — say the save failed instead.
      if (outcome.kind === "unsupported") {
        return { kind: "error", message: "native file system is unavailable" }
      }
      return outcome
    }
    return saveViaWeb(opts)
  } catch (err) {
    return { kind: "error", message: err instanceof Error ? err.message : String(err) }
  }
}

async function saveViaTauri(opts: SaveExportOptions): Promise<SaveExportOutcome> {
  const { save } = await import("@tauri-apps/plugin-dialog")
  const fs = await import("@tauri-apps/plugin-fs")
  const ext = extOf(opts.filename)
  const filters = opts.filters ?? [{ name: ext.toUpperCase(), extensions: [ext] }]
  if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
  const path = await save({
    defaultPath: opts.defaultDirectory
      ? `${opts.defaultDirectory.replace(/\/+$/, "")}/${opts.filename}`
      : opts.filename,
    filters,
  })
  if (!path) return { kind: "cancelled" }
  if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
  // Bless the dialog-chosen directory so the Rust FS allowed-roots gate treats
  // this user-picked path as in-bounds.
  await registerDialogPathInRust(path)
  if (typeof opts.data === "string") {
    if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
    await fs.writeTextFile(path, opts.data)
  } else {
    const bytes = await toBytes(opts.data)
    if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
    await fs.writeFile(path, bytes)
  }
  return {
    kind: "saved",
    platform: "tauri",
    location: path,
    filename: opts.filename,
    confirmation: "written",
  }
}

type CapacitorSaveOutcome = SaveExportOutcome | { kind: "unsupported" }

type ExistingNames =
  { kind: "ok"; names: string[] } | { kind: "unsupported" } | { kind: "error"; message: string }

/**
 * The names already in the export folder. Listing fails while the folder does
 * not exist yet, so a failed listing creates the folder and lists again; a
 * folder that still cannot be listed is an error, since saving blind could
 * replace a file. (`mkdir` alone proves nothing: with intermediate directories
 * iOS succeeds on a folder that exists, Android fails on one.)
 */
async function existingMobileNames(subdir: string, directory: Directory): Promise<ExistingNames> {
  const first = await capacitorListDir({ path: subdir, directory })
  if (first.kind === "ok") return { kind: "ok", names: first.value.map((entry) => entry.name) }
  if (first.kind === "unsupported") return first
  const created = await capacitorMkdir({ path: subdir, directory, recursive: true })
  if (created.kind === "unsupported") return created
  const second = await capacitorListDir({ path: subdir, directory })
  if (second.kind === "ok") return { kind: "ok", names: second.value.map((entry) => entry.name) }
  if (second.kind === "unsupported") return second
  return { kind: "error", message: `cannot list ${subdir}: ${second.message}` }
}

// Per-directory in-flight filename reservation + serialization so two
// concurrent mobile saves with the same requested filename never pick the same
// free slot and overwrite each other before the first write lands on disk (F28).
const mobileDirLocks = new Map<string, Promise<void>>()
const mobileReservedNames = new Map<string, Set<string>>()

async function withMobileDirLock<T>(dirKey: string, task: () => Promise<T>): Promise<T> {
  const prev = mobileDirLocks.get(dirKey) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => next)
  mobileDirLocks.set(dirKey, tail)
  await prev
  try {
    return await task()
  } finally {
    release()
    if (mobileDirLocks.get(dirKey) === tail) {
      mobileDirLocks.delete(dirKey)
    }
  }
}

type MobileReservation =
  | { kind: "ok"; filename: string; release: () => void }
  | { kind: "cancelled" }
  | { kind: "unsupported" }
  | { kind: "error"; message: string }

async function reserveMobileFilename(
  subdir: string,
  directory: Directory,
  requested: string,
  shouldContinue?: () => boolean
): Promise<MobileReservation> {
  const dirKey = `${directory}:${subdir}`
  return withMobileDirLock(dirKey, async () => {
    if (shouldContinue?.() === false) return { kind: "cancelled" }
    const existing = await existingMobileNames(subdir, directory)
    if (existing.kind !== "ok") return existing
    if (shouldContinue?.() === false) return { kind: "cancelled" }
    let reserved = mobileReservedNames.get(dirKey)
    if (!reserved) {
      reserved = new Set<string>()
      mobileReservedNames.set(dirKey, reserved)
    }
    const filename = uniqueFilename(requested, [...existing.names, ...reserved])
    reserved.add(filename)
    let released = false
    return {
      kind: "ok",
      filename,
      release: () => {
        if (released) return
        released = true
        const set = mobileReservedNames.get(dirKey)
        if (!set) return
        set.delete(filename)
        if (set.size === 0) mobileReservedNames.delete(dirKey)
      },
    }
  })
}

/**
 * The phone's save path is fixed, not chosen in a dialog, and the Filesystem
 * plugin overwrites, so an export takes the first free `name (n).ext` in the
 * folder instead of replacing an earlier export with the same title.
 */
async function saveViaCapacitor(opts: SaveExportOptions): Promise<CapacitorSaveOutcome> {
  const subdir = opts.mobileSubdir ?? "cognia/exports"
  const directory = opts.mobileDirectory ?? "documents"
  const base64 = await toBase64(opts.data)
  if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
  const reservation = await reserveMobileFilename(
    subdir,
    directory,
    opts.filename,
    opts.shouldContinue
  )
  if (reservation.kind !== "ok") return reservation
  const { filename, release } = reservation
  try {
    if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
    const out = await capacitorWriteFile({
      path: `${subdir}/${filename}`,
      data: base64,
      encoding: "base64",
      directory,
      recursive: true,
    })
    if (out.kind === "ok") {
      return {
        kind: "saved",
        platform: "mobile",
        location: out.value.uri,
        uri: out.value.uri,
        filename,
        confirmation: "written",
      }
    }
    if (out.kind === "unsupported") return { kind: "unsupported" }
    return { kind: "error", message: out.message }
  } finally {
    release()
  }
}

type CapacitorSaveStreamOutcome = SaveExportStreamOutcome | { kind: "unsupported" }

async function saveStreamViaCapacitor(
  opts: SaveExportStreamOptions
): Promise<CapacitorSaveStreamOutcome> {
  const subdir = opts.mobileSubdir ?? "cognia/exports"
  const directory = opts.mobileDirectory ?? "documents"
  const reservation = await reserveMobileFilename(
    subdir,
    directory,
    opts.filename,
    opts.shouldContinue
  )
  if (reservation.kind !== "ok") return reservation
  const { filename, release } = reservation
  const path = `${subdir}/${filename}`
  const flushBytes = Math.max(
    3,
    Math.floor((opts.mobileChunkBytes ?? MOBILE_STREAM_CHUNK_BYTES) / 3) * 3
  )

  const pending: Uint8Array[] = []
  let pendingBytes = 0
  let sizeBytes = 0
  let wroteFirst = false
  let savedUri = ""

  const takeBytes = (count: number): Uint8Array => {
    const out = new Uint8Array(count)
    let offset = 0
    while (offset < count && pending.length > 0) {
      const head = pending[0]!
      const need = count - offset
      if (head.byteLength <= need) {
        out.set(head, offset)
        offset += head.byteLength
        pending.shift()
      } else {
        out.set(head.subarray(0, need), offset)
        pending[0] = head.subarray(need)
        offset += need
      }
    }
    pendingBytes -= count
    return out
  }

  const cleanupPartial = async () => {
    if (wroteFirst) {
      await capacitorDeleteFile({ path, directory }).catch(() => undefined)
    }
  }

  const writeSlice = async (slice: Uint8Array): Promise<CapacitorSaveStreamOutcome | null> => {
    if (opts.shouldContinue?.() === false) {
      await cleanupPartial()
      return { kind: "cancelled" }
    }
    const base64 = encodeBase64(slice)
    if (!wroteFirst) {
      const out = await capacitorWriteFile({
        path,
        data: base64,
        encoding: "base64",
        directory,
        recursive: true,
      })
      if (out.kind === "unsupported") return { kind: "unsupported" }
      if (out.kind === "error") return { kind: "error", message: out.message }
      wroteFirst = true
      savedUri = out.value.uri
      return null
    }
    const out = await capacitorAppendFile({
      path,
      data: base64,
      encoding: "base64",
      directory,
    })
    if (out.kind === "unsupported") {
      await cleanupPartial()
      return { kind: "unsupported" }
    }
    if (out.kind === "error") {
      await cleanupPartial()
      return { kind: "error", message: out.message }
    }
    return null
  }

  try {
    for await (const chunk of opts.stream) {
      if (opts.shouldContinue?.() === false) {
        await cleanupPartial()
        return { kind: "cancelled" }
      }
      if (chunk.byteLength === 0) continue
      pending.push(chunk)
      pendingBytes += chunk.byteLength
      sizeBytes += chunk.byteLength
      while (pendingBytes >= flushBytes) {
        const failed = await writeSlice(takeBytes(flushBytes))
        if (failed) return failed
      }
    }
    if (pendingBytes > 0) {
      const failed = await writeSlice(takeBytes(pendingBytes))
      if (failed) return failed
    } else if (!wroteFirst) {
      const failed = await writeSlice(new Uint8Array(0))
      if (failed) return failed
    }
    if (opts.shouldContinue?.() === false) {
      await cleanupPartial()
      return { kind: "cancelled" }
    }
    return {
      kind: "saved",
      platform: "mobile",
      location: savedUri,
      uri: savedUri,
      filename,
      sizeBytes,
      confirmation: "written",
    }
  } catch (err) {
    await cleanupPartial()
    throw err
  } finally {
    release()
  }
}

function saveViaWeb(opts: SaveExportOptions): SaveExportOutcome {
  const blob =
    opts.data instanceof Blob
      ? opts.data
      : new Blob([opts.data as BlobPart], { type: opts.mimeType })
  if (opts.shouldContinue?.() === false) return { kind: "cancelled" }
  void downloadBlob(blob, opts.filename)
  return {
    kind: "saved",
    platform: "web",
    location: "downloads",
    filename: opts.filename,
    confirmation: "handed-off",
  }
}

// --- data conversion (reuses encodeBase64 — no bespoke base64 impl) ---------

async function toBytes(data: Exclude<ExportData, string>): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data
  return new Uint8Array(await data.arrayBuffer())
}

async function toBase64(data: ExportData): Promise<string> {
  if (typeof data === "string") return encodeBase64(new TextEncoder().encode(data))
  return encodeBase64(await toBytes(data))
}

function extOf(filename: string): string {
  const dot = filename.lastIndexOf(".")
  return dot >= 0 ? filename.slice(dot + 1) : "txt"
}
