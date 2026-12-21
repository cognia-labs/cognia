/**
 * Streaming downloads for Team Files:
 *
 * - **Tauri desktop**: streams directly into the user's Downloads directory
 *   (or a Save-As path) via private `.part` staging + streaming Rust SHA-256
 *   verification + atomic rename (`cognia_files::streaming_download`). Memory
 *   stays O(chunk) and the browser 2 GiB Blob ceiling is lifted.
 * - **Chromium Web (`showSaveFilePicker`)**: streams directly to disk via
 *   `FileSystemWritableFileStream` for explicit "Save as…" or files above the
 *   in-memory Blob threshold (`TEAM_FILES_WEB_BLOB_THRESHOLD_BYTES`), lifting
 *   the 2 GiB Blob ceiling without prompting a Save dialog on tiny files.
 * - **Fallback (Safari/Firefox/mobile)**: preserves the verified Blob sink
 *   with the 2 GiB page ceiling.
 */

import { FilesBackendError, type FilesSavedDownload } from "@/lib/files-library/ops"
import { isTauri } from "@/lib/platform/detect"

import type { TeamFilesClient } from "./client"
import { downloadTeamFile, TeamFileIntegrityError, type TeamFileByteSink } from "./download"

/** Above this size on Chromium Web, automatically switch to `showSaveFilePicker` streaming. */
export const TEAM_FILES_WEB_BLOB_THRESHOLD_BYTES = 128 * 1024 * 1024

/** Chunk size sent per Tauri IPC call (keeps IPC frames responsive and memory bounded). */
const TAURI_IPC_CHUNK_BYTES = 512 * 1024

export type { FilesSavedDownload }

export interface OpenedNativeDownload {
  handleId: string
  targetPath: string
  filename: string
}

export interface CommittedNativeDownload {
  savedPath: string
  filename: string
  byteLength: number
  sha256: string
}

export interface WebFileSystemWritable {
  write(data: Uint8Array): Promise<void>
  truncate?(size: number): Promise<void>
  seek?(position: number): Promise<void>
  close(): Promise<void>
  abort?(reason?: unknown): Promise<void>
}

export interface WebSaveFileHandle {
  name?: string
  createWritable(): Promise<WebFileSystemWritable>
}

export type ShowSaveFilePickerFn = (options?: {
  suggestedName?: string
}) => Promise<WebSaveFileHandle>

export interface NativeDownloadDeps {
  isTauri?: () => boolean
  invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>
  showSaveFilePicker?: ShowSaveFilePickerFn | null
  webBlobThresholdBytes?: number
}

function getWindowSaveFilePicker(): ShowSaveFilePickerFn | null {
  if (typeof window === "undefined") return null
  const fn = (window as unknown as { showSaveFilePicker?: ShowSaveFilePickerFn }).showSaveFilePicker
  return typeof fn === "function" ? fn.bind(window) : null
}

/** True when this runtime can stream files directly to disk without a 2 GiB Blob cap. */
export function supportsStreamingDownload(deps: NativeDownloadDeps = {}): boolean {
  const desktop = (deps.isTauri ?? isTauri)()
  if (desktop) return true
  const picker =
    deps.showSaveFilePicker !== undefined ? deps.showSaveFilePicker : getWindowSaveFilePicker()
  return picker !== null
}

/** True when the UI should offer a "Save as…" action (Tauri or File System Access API). */
export function supportsSaveAsDownload(deps: NativeDownloadDeps = {}): boolean {
  return supportsStreamingDownload(deps)
}

/** Encode arbitrary bytes into standard base64 without exceeding call-stack limits. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ""
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
  }
  const STEP = 0x8000
  let binary = ""
  for (let offset = 0; offset < bytes.length; offset += STEP) {
    const slice = bytes.subarray(offset, offset + STEP)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

async function defaultInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core")
  return invoke<T>(command, args)
}

/** Reveal a Tauri-saved download in the OS file manager (Finder / Explorer). */
export async function revealSavedDownload(
  savedPath: string,
  deps: Pick<NativeDownloadDeps, "isTauri" | "invoke"> = {}
): Promise<void> {
  if (!(deps.isTauri ?? isTauri)()) return
  const invoke = deps.invoke ?? defaultInvoke
  await invoke<void>("browser_download_reveal", { path: savedPath })
}

export function blobByteSink(): TeamFileByteSink & { blob(type: string): Blob } {
  let chunks: Uint8Array[] = []
  return {
    held: async () => chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
    async *readHeld() {
      yield* chunks
    },
    append: async (chunk) => {
      chunks.push(chunk)
    },
    reset: async () => {
      chunks = []
    },
    blob: (type) => new Blob(chunks as BlobPart[], { type }),
  }
}

export interface StreamDownloadTeamFileInput {
  client: TeamFilesClient
  workspaceId: string
  entryId: string
  version: { id: string; byteLength: number; sha256: string; mediaType: string }
  filename: string
  saveAs?: boolean
  /** Ceiling for the in-memory Blob fallback when streaming is unavailable. */
  maxBlobBytes?: number
  signal?: AbortSignal
  onProgress?: (progress: { loadedBytes: number; totalBytes: number }) => void
  deps?: NativeDownloadDeps
}

function isUserAbort(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  )
}

function mapNativeCommitError(error: unknown, expectedSha: string): unknown {
  const msg = typeof error === "string" ? error : error instanceof Error ? error.message : ""
  if (msg.includes("integrity_mismatch")) {
    return new TeamFileIntegrityError(expectedSha, msg)
  }
  return error
}

export async function streamDownloadTeamFile(
  input: StreamDownloadTeamFileInput
): Promise<FilesSavedDownload> {
  const deps = input.deps ?? {}
  const desktop = (deps.isTauri ?? isTauri)()

  // 1. Tauri desktop: stream directly to disk via Rust `.part` + SHA-256 + atomic publish.
  if (desktop) {
    const invoke = deps.invoke ?? defaultInvoke
    const opened = await invoke<OpenedNativeDownload | null>("team_files_download_open", {
      filename: input.filename,
      expectedBytes: input.version.byteLength,
      expectedSha256: input.version.sha256,
      saveAs: Boolean(input.saveAs),
    })
    if (!opened) return { kind: "cancelled" }
    const handleId = opened.handleId
    let committed = false
    const sink: TeamFileByteSink = {
      held: async () => 0,
      async *readHeld() {
        // Fresh handle holds 0 bytes; nothing to rehash.
      },
      append: async (chunk) => {
        for (let offset = 0; offset < chunk.byteLength; offset += TAURI_IPC_CHUNK_BYTES) {
          const slice =
            offset === 0 && chunk.byteLength <= TAURI_IPC_CHUNK_BYTES
              ? chunk
              : chunk.subarray(offset, offset + TAURI_IPC_CHUNK_BYTES)
          await invoke<number>("team_files_download_write_chunk", {
            handleId,
            chunkBase64: bytesToBase64(slice),
          })
        }
      },
      reset: async () => {
        await invoke<void>("team_files_download_reset", { handleId })
      },
    }
    try {
      await downloadTeamFile({
        client: input.client,
        workspaceId: input.workspaceId,
        entryId: input.entryId,
        version: input.version,
        sink,
        ...(input.signal ? { signal: input.signal } : {}),
        onProgress: (done, total) => input.onProgress?.({ loadedBytes: done, totalBytes: total }),
      })
      const result = await invoke<CommittedNativeDownload>("team_files_download_commit", {
        handleId,
      })
      committed = true
      return {
        kind: "saved",
        filename: result.filename || input.filename,
        savedPath: result.savedPath,
        reveal: () => revealSavedDownload(result.savedPath, deps),
      }
    } catch (error) {
      if (!committed) {
        await invoke<void>("team_files_download_abort", { handleId }).catch(() => undefined)
      }
      throw mapNativeCommitError(error, input.version.sha256)
    }
  }

  // 2. Chromium Web: stream via File System Access API for "Save as…" or large files.
  const picker =
    deps.showSaveFilePicker !== undefined ? deps.showSaveFilePicker : getWindowSaveFilePicker()
  const webThreshold = deps.webBlobThresholdBytes ?? TEAM_FILES_WEB_BLOB_THRESHOLD_BYTES
  if (picker && (input.saveAs || input.version.byteLength > webThreshold)) {
    let handle: WebSaveFileHandle
    try {
      handle = await picker({ suggestedName: input.filename })
    } catch (error) {
      if (isUserAbort(error)) return { kind: "cancelled" }
      throw error
    }
    const writable = await handle.createWritable()
    let closed = false
    const sink: TeamFileByteSink = {
      held: async () => 0,
      async *readHeld() {
        // Fresh writable stream holds 0 bytes.
      },
      append: async (chunk) => {
        await writable.write(chunk)
      },
      reset: async () => {
        if (writable.truncate) await writable.truncate(0)
        if (writable.seek) await writable.seek(0)
      },
    }
    try {
      await downloadTeamFile({
        client: input.client,
        workspaceId: input.workspaceId,
        entryId: input.entryId,
        version: input.version,
        sink,
        ...(input.signal ? { signal: input.signal } : {}),
        onProgress: (done, total) => input.onProgress?.({ loadedBytes: done, totalBytes: total }),
      })
      await writable.close()
      closed = true
      return { kind: "saved", filename: handle.name || input.filename }
    } catch (error) {
      if (!closed) {
        await (writable.abort ? writable.abort(error) : writable.close()).catch(() => undefined)
      }
      throw error
    }
  }

  // 3. Fallback Blob sink (enforces browser page ceiling before issuing network requests).
  if (input.maxBlobBytes !== undefined && input.version.byteLength > input.maxBlobBytes) {
    throw new FilesBackendError("team_files_page_too_large")
  }
  const sink = blobByteSink()
  await downloadTeamFile({
    client: input.client,
    workspaceId: input.workspaceId,
    entryId: input.entryId,
    version: input.version,
    sink,
    ...(input.signal ? { signal: input.signal } : {}),
    onProgress: (done, total) => input.onProgress?.({ loadedBytes: done, totalBytes: total }),
  })
  return {
    kind: "blob",
    blob: sink.blob(input.version.mediaType),
    filename: input.filename,
  }
}
