import {
  downloadBlob,
  getWindowSaveFilePicker,
  saveWithFilePicker,
  type DownloadOutcome,
} from "@/lib/files/download"
import { safeFilename } from "@/lib/files/safe-filename"
import { throwIfAborted } from "@/lib/network/http-retry"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { downloadShareBlob, readShareFileChunks, type DownloadShareBlobInput } from "./blobs"

/**
 * What came of saving a file that reached this page.
 *
 * `saved` is a file written where the person chose. `downloaded` is a file the
 * browser took over, which does not report whether it was kept. `error` is this
 * device failing to keep it: reading the share again is never the remedy.
 */
export type SaveOutcome = DownloadOutcome | { kind: "saved" }

/** One slice of a held Blob handed to the desktop writer at a time. */
const BLOB_SLICE_BYTES = 4 * 1024 * 1024

/**
 * Stream a shared file onto this device, without holding it in the page where
 * the platform can write as it reads. Rejects when the share could not be read.
 */
export async function saveShareFile(input: DownloadShareBlobInput): Promise<SaveOutcome> {
  const { entry, signal } = input
  const native = isCapacitor() || isTauri()
  const picker = native ? null : getWindowSaveFilePicker()
  if (!native && !picker) {
    return saveHeldFile(await downloadShareBlob(input), entry.name, signal)
  }
  const filename = safeFilename(entry.name, "download")
  let readFailure: unknown
  async function* chunks(): AsyncGenerator<Uint8Array, void> {
    try {
      yield* readShareFileChunks(input)
    } catch (error) {
      readFailure = error
      throw error
    }
  }
  const outcome = await attempt(signal, async () => {
    if (isCapacitor()) return saveToMobileCache(input, filename, chunks())
    if (!picker) return saveToChosenPath(filename, chunks, signal)
    const saved = await saveWithFilePicker(picker, filename, async (writable) => {
      for await (const chunk of chunks()) await writable.write(chunk)
      throwIfAborted(signal)
    })
    return saved ? { kind: "saved" } : { kind: "cancelled" }
  })
  if (readFailure) throw readFailure
  return outcome
}

/** Save a file this page already holds. Nothing is read from the share. */
export async function saveHeldFile(
  blob: Blob,
  name: string,
  signal?: AbortSignal
): Promise<SaveOutcome> {
  const filename = safeFilename(name, "download")
  return attempt(signal, () =>
    isTauri()
      ? saveToChosenPath(filename, () => blobSlices(blob), signal)
      : downloadBlob(blob, filename)
  )
}

/** A device that could not keep the file is an outcome; leaving the page is not. */
async function attempt(
  signal: AbortSignal | undefined,
  save: () => Promise<SaveOutcome>
): Promise<SaveOutcome> {
  throwIfAborted(signal)
  try {
    const outcome = await save()
    throwIfAborted(signal)
    return outcome
  } catch (error) {
    throwIfAborted(signal)
    return { kind: "error", message: error instanceof Error ? error.message : String(error) }
  }
}

async function* blobSlices(blob: Blob): AsyncGenerator<Uint8Array, void> {
  for (let offset = 0; offset < blob.size; offset += BLOB_SLICE_BYTES) {
    yield new Uint8Array(await blob.slice(offset, offset + BLOB_SLICE_BYTES).arrayBuffer())
  }
}

async function saveToChosenPath(
  filename: string,
  chunks: () => AsyncIterable<Uint8Array>,
  signal: AbortSignal | undefined
): Promise<SaveOutcome> {
  const { save } = await import("@tauri-apps/plugin-dialog")
  const { writeBackupStreamFile } = await import("@/lib/files/file-bridge")
  throwIfAborted(signal)
  const path = await save({ defaultPath: filename })
  if (!path) return { kind: "cancelled" }
  await writeBackupStreamFile(path, chunks(), () => throwIfAborted(signal))
  return { kind: "saved" }
}

async function saveToMobileCache(
  input: DownloadShareBlobInput,
  filename: string,
  stream: AsyncIterable<Uint8Array>
): Promise<SaveOutcome> {
  const { saveExportStream } = await import("@/lib/files/save-export")
  const { share } = await import("@/lib/capacitor/share")
  const { deleteFile } = await import("@/lib/capacitor/filesystem")
  const saved = await saveExportStream({
    filename,
    mobileDirectory: "cache",
    mobileSubdir: "share",
    mimeType: input.entry.mime,
    stream,
    shouldContinue: () => !input.signal?.aborted,
  })
  if (saved.kind !== "saved") return saved
  let delivered = false
  try {
    throwIfAborted(input.signal)
    const result = await share({
      title: filename,
      dialogTitle: filename,
      files: [saved.uri ?? saved.location],
    })
    delivered = result.kind === "shared"
    return result.kind === "unsupported"
      ? { kind: "error", message: "Native share unavailable" }
      : result
  } finally {
    if (!delivered) {
      await deleteFile({ directory: "cache", path: "share/" + saved.filename })
    }
  }
}
