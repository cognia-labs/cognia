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

export async function saveShareFile(input: DownloadShareBlobInput): Promise<DownloadOutcome> {
  const { entry, signal } = input
  const filename = safeFilename(entry.name, "download")
  throwIfAborted(signal)
  if (isCapacitor()) return saveToMobileCache(input, filename)
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog")
    const { writeBackupStreamFile } = await import("@/lib/files/file-bridge")
    throwIfAborted(signal)
    const path = await save({ defaultPath: filename })
    if (!path) return { kind: "cancelled" }
    await writeBackupStreamFile(path, readShareFileChunks(input), () => throwIfAborted(signal))
    return { kind: "downloaded" }
  }
  const picker = getWindowSaveFilePicker()
  if (picker) {
    const saved = await saveWithFilePicker(picker, filename, async (writable) => {
      for await (const chunk of readShareFileChunks(input)) await writable.write(chunk)
      throwIfAborted(signal)
    })
    return saved ? { kind: "downloaded" } : { kind: "cancelled" }
  }
  const blob = await downloadShareBlob(input)
  throwIfAborted(signal)
  return downloadBlob(blob, filename)
}

async function saveToMobileCache(
  input: DownloadShareBlobInput,
  filename: string
): Promise<DownloadOutcome> {
  const { saveExportStream } = await import("@/lib/files/save-export")
  const { share } = await import("@/lib/capacitor/share")
  const { deleteFile } = await import("@/lib/capacitor/filesystem")
  let readError: unknown
  async function* stream() {
    try {
      yield* readShareFileChunks(input)
    } catch (error) {
      readError = error
      throw error
    }
  }
  const saved = await saveExportStream({
    filename,
    mobileDirectory: "cache",
    mobileSubdir: "share",
    mimeType: input.entry.mime,
    stream: stream(),
    shouldContinue: () => !input.signal?.aborted,
  })
  if (readError) throw readError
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
