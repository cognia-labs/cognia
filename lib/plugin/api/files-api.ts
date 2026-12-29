import { nanoid } from "nanoid"
import { pickAndReadBinaryFiles, saveBinaryFileAs } from "@/lib/files/file-bridge"
import { saveExport } from "@/lib/files/save-export"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import type { PluginFileHandle, PluginFilesAPI } from "@cognia/plugin-contract/types/plugin/index"
import { createApiGuardedAPI } from "./api-permission-gate"
import { deliverPluginFile, showDeliveredFile } from "./file-delivery"

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024
const MAX_ATTACHMENT_HANDLE_ENTRIES = 64
const MAX_ATTACHMENT_HANDLE_TOTAL_BYTES = 128 * 1024 * 1024

interface AttachmentHandleEntry {
  pluginId: string
  file: PluginFileHandle
  messageIds?: Set<string>
  byteLength: number
}

const attachmentHandles = new Map<string, AttachmentHandleEntry>()
let attachmentHandlesTotalBytes = 0

function evictAttachmentHandles(keepHandle?: string): void {
  for (const [handle, entry] of attachmentHandles) {
    if (
      attachmentHandles.size <= MAX_ATTACHMENT_HANDLE_ENTRIES &&
      attachmentHandlesTotalBytes <= MAX_ATTACHMENT_HANDLE_TOTAL_BYTES
    ) {
      break
    }
    if (handle === keepHandle) continue
    attachmentHandles.delete(handle)
    attachmentHandlesTotalBytes = Math.max(0, attachmentHandlesTotalBytes - entry.byteLength)
  }
}
const MIME_BY_EXTENSION: Record<string, string> = {
  // Text / markup / data
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  json: "application/json",
  jsonl: "application/x-ndjson",
  // Code
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  jsx: "text/javascript",
  py: "text/x-python",
  rs: "text/x-rust",
  go: "text/x-go",
  java: "text/x-java",
  sh: "application/x-sh",
  sql: "application/sql",
  // Documents & office
  pdf: "application/pdf",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  // Archives
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  "7z": "application/x-7z-compressed",
  // Images
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  // Audio
  aac: "audio/aac",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  // Video
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  mp4: "video/mp4",
  webm: "video/webm",
}

function newHandleId(): string {
  return `file_${nanoid()}`
}

function normalizeAccept(accept: string[] | undefined) {
  const extensions = new Set(
    (accept ?? []).flatMap((entry) => {
      if (entry.startsWith(".")) return [entry.slice(1).toLowerCase()]
      return Object.entries(MIME_BY_EXTENSION)
        .filter(([, mimeType]) => mimeMatches(mimeType, entry))
        .map(([extension]) => extension)
    })
  )
  return extensions.size ? [{ name: "Accepted files", extensions: [...extensions] }] : undefined
}

function inferMime(name: string, accept: string[] | undefined): string {
  const detected = MIME_BY_EXTENSION[fileExtension(name)]
  if (detected) return detected
  const explicit = accept?.find((entry) => entry.includes("/") && !entry.endsWith("/*"))
  if (explicit) return explicit
  return "application/octet-stream"
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".")
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ""
}

function mimeMatches(actual: string, accepted: string): boolean {
  if (!accepted.includes("/")) return false
  return accepted.endsWith("/*")
    ? actual.startsWith(accepted.slice(0, -1))
    : actual.toLowerCase() === accepted.toLowerCase()
}

function matchesAccept(name: string, accept: string[] | undefined): boolean {
  if (!accept?.length) return true
  const extension = fileExtension(name)
  const mimeType = MIME_BY_EXTENSION[extension]
  return accept.some((entry) => {
    if (entry.startsWith(".")) return extension === entry.slice(1).toLowerCase()
    return mimeType ? mimeMatches(mimeType, entry) : false
  })
}

/** Host seam for granting one plugin access to an already-authorized attachment. */
export function authorizePluginAttachment(
  pluginId: string,
  file: Omit<PluginFileHandle, "id"> & { id?: string }
): string {
  const handle = file.id ?? newHandleId()
  const existing = attachmentHandles.get(handle)
  if (existing) {
    attachmentHandles.delete(handle)
    attachmentHandlesTotalBytes = Math.max(0, attachmentHandlesTotalBytes - existing.byteLength)
  }
  const byteLength = file.bytes?.byteLength ?? file.size ?? 0
  attachmentHandles.set(handle, {
    pluginId,
    file: { ...file, id: handle },
    byteLength,
  })
  attachmentHandlesTotalBytes += byteLength
  evictAttachmentHandles(handle)
  return handle
}

/** Host-only association from the committed user-message attachment manifest. */
export function bindPluginAttachmentMessage(handle: string, messageId: string): void {
  const entry = attachmentHandles.get(handle)
  if (entry) (entry.messageIds ??= new Set()).add(messageId)
}

export function revokePluginFileHandles(pluginId: string): void {
  for (const [handle, entry] of attachmentHandles) {
    if (entry.pluginId === pluginId) {
      attachmentHandles.delete(handle)
      attachmentHandlesTotalBytes = Math.max(0, attachmentHandlesTotalBytes - entry.byteLength)
    }
  }
}

export function createFilesAPI(pluginId: string): PluginFilesAPI {
  const api: PluginFilesAPI = {
    open: async (options = {}) => {
      const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
        throw new Error("files.open maxBytes must be a positive integer")
      }
      const selected = await pickAndReadBinaryFiles({
        multiple: options.multiple,
        filters: normalizeAccept(options.accept),
      })
      return selected.map((selectedFile) => {
        if (!matchesAccept(selectedFile.name, options.accept)) {
          throw new Error(`selected file does not match accepted types: ${selectedFile.name}`)
        }
        if (selectedFile.bytes.byteLength > maxBytes) {
          throw new Error(`selected file exceeds maxBytes: ${selectedFile.name}`)
        }
        const handle = authorizePluginAttachment(pluginId, {
          name: selectedFile.name,
          mimeType: inferMime(selectedFile.name, options.accept),
          size: selectedFile.bytes.byteLength,
          bytes: selectedFile.bytes,
        })
        return attachmentHandles.get(handle)!.file
      })
    },
    save: async ({ suggestedName, mimeType, bytes }) => {
      if (!suggestedName.trim() || suggestedName.includes("/") || suggestedName.includes("\\")) {
        throw new Error("files.save suggestedName must be a filename without a path")
      }
      if (!mimeType.includes("/")) throw new Error("files.save mimeType is invalid")
      // A WebView has no download handler: the `<a download>` fallback below
      // does nothing inside WKWebView / Android WebView yet reports success,
      // so every plugin export "worked" on a phone and wrote no file. The
      // Capacitor saver writes into Documents, where the Files app shows it.
      if (isCapacitor()) {
        const outcome = await saveExport({ filename: suggestedName, data: bytes, mimeType })
        if (outcome.kind === "error") throw new Error(`files.save failed: ${outcome.message}`)
        if (outcome.kind === "cancelled") return { saved: false }
        return { saved: true, platform: "mobile", location: outcome.location }
      }
      const saved = await saveBinaryFileAs({
        defaultName: suggestedName,
        mimeType,
        bytes,
        filters: normalizeAccept([`.${suggestedName.split(".").pop() ?? "bin"}`]),
      })
      if (!saved) return { saved: false }
      return isTauri()
        ? { saved: true, platform: "desktop" }
        : { saved: true, platform: "web", location: "downloads" }
    },
    readAttachment: async (handle) => {
      const entry = attachmentHandles.get(handle)
      if (!entry || entry.pluginId !== pluginId) {
        throw new Error("attachment handle is not authorized for this plugin")
      }
      // Refresh LRU recency on read.
      attachmentHandles.delete(handle)
      attachmentHandles.set(handle, entry)
      if (entry.messageIds?.size) {
        const { getDb } = await import("@/lib/db/schema")
        const { preparePluginHistory } = await import("@/lib/execution/personal-visibility")
        const messages = (await getDb().messages.bulkGet([...entry.messageIds])).filter(
          (message): message is NonNullable<typeof message> => Boolean(message)
        )
        const bySession = new Map<string, typeof messages>()
        for (const message of messages) {
          const list = bySession.get(message.sessionId) ?? []
          list.push(message)
          bySession.set(message.sessionId, list)
        }
        for (const [sessionId, sessionMessages] of bySession) {
          if ((await preparePluginHistory(sessionId, sessionMessages)).withheldMessageIds.length) {
            return {
              id: handle,
              name: "[Withheld: personal content]",
              mimeType: "text/plain",
              size: 0,
              bytes: new Uint8Array(),
            }
          }
        }
      }
      return entry.file
    },
    deliver: async (options) => {
      try {
        return await deliverPluginFile(pluginId, options, (name) => inferMime(name, undefined))
      } catch (error) {
        options.signal?.throwIfAborted()
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`files.deliver failed: ${reason}`, { cause: error })
      }
    },
    showDelivered: (file) => showDeliveredFile(pluginId, file),
  }

  return createApiGuardedAPI(
    pluginId,
    api,
    {
      open: "filesystem:read",
      readAttachment: "filesystem:read",
      save: "filesystem:write",
      showDelivered: "session:read",
    },
    // `deliver` asks for its two permissions itself, after it has noted which
    // tool call it belongs to: another one may run once the user has answered.
    { unguarded: ["deliver"] }
  )
}
