"use client"

import { asNonThenable } from "./_shared"
import { parseShareId } from "./share-intent"

/**
 * Files a system share carried (F6), through the app-local `CogniaShareIntake` plugin
 * (Android `CogniaShareIntakePlugin.java`; iOS not yet, which reads as `unsupported`).
 *
 * The shell copies the shared streams into its own cache under the share id the deep link
 * carries (`cognia://share?shareId=…&files=1`) and lists them in a manifest; a file is never
 * named on the link. The share screen takes the manifest, reads the copies through the
 * WebView's file server, puts them in a conversation draft, and only then releases them, so
 * a process killed in between finds the files again.
 *
 * Limits follow the composer (`COMPOSER_MAX_ATTACHMENTS`, `COMPOSER_MAX_ATTACHMENT_BYTES` in
 * `lib/chat/attachments/prepare.ts`): the shell copies at most six files of up to 10 MiB and
 * lists the rest with a reason. The reader takes the byte ceiling from its caller, since this
 * foundation module may not import the chat kernel.
 */

export type SharedFileSkipReason = "too_large" | "too_many" | "unreadable"

export interface SharedFile {
  name: string
  mimeType: string
  /** Bytes; absent for an item skipped before its size was known. */
  size?: number
  /** Where the shell put the copy; present exactly when the item was not skipped. */
  path?: string
  skipped?: SharedFileSkipReason
}

export type ShareIntakeResult =
  | { status: "ready"; items: SharedFile[]; title?: string; text?: string; url?: string }
  /** Still copying after the shell's wait; ask again. */
  | { status: "copying" }
  /** The copy never finished (the app was stopped while copying). */
  | { status: "interrupted" }
  /** Released already, expired, or never copied on this device. */
  | { status: "missing" }
  /** No plugin: the browser, the desktop, or a shell without file shares. */
  | { status: "unsupported" }
  | { status: "error"; message: string }

export interface PendingShare {
  shareId: string
  createdAt: number
}

interface ShareIntakePlugin {
  take(options: { shareId: string }): Promise<unknown>
  release(options: { shareId: string }): Promise<unknown>
  pending(): Promise<unknown>
}

export type ShareIntakeLoader = () => Promise<ShareIntakePlugin>

interface CapacitorFiles {
  Capacitor?: {
    Plugins?: { CogniaShareIntake?: ShareIntakePlugin }
    convertFileSrc?: (path: string) => string
  }
}

const defaultLoader: ShareIntakeLoader = async () => {
  // App-local plugin without an npm package or web shim: registerNativePlugins
  // creates its proxy from the native PluginHeaders.
  const plugin = (globalThis as unknown as CapacitorFiles).Capacitor?.Plugins?.CogniaShareIntake
  if (!plugin) throw new Error("CogniaShareIntake is unavailable")
  return asNonThenable(plugin)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

const SKIP_REASONS = new Set<SharedFileSkipReason>(["too_large", "too_many", "unreadable"])

function parseItem(value: unknown): SharedFile | null {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.mimeType !== "string") {
    return null
  }
  const size =
    typeof value.size === "number" && Number.isFinite(value.size) && value.size >= 0
      ? value.size
      : undefined
  if (typeof value.skipped === "string") {
    const reason = value.skipped as SharedFileSkipReason
    return {
      name: value.name,
      mimeType: value.mimeType,
      ...(size !== undefined ? { size } : {}),
      skipped: SKIP_REASONS.has(reason) ? reason : "unreadable",
    }
  }
  if (typeof value.path !== "string" || !value.path.startsWith("/") || size === undefined) {
    return { name: value.name, mimeType: value.mimeType, skipped: "unreadable" }
  }
  return { name: value.name, mimeType: value.mimeType, size, path: value.path }
}

/** The manifest of a share's files, once the shell has copied them. */
export async function takeSharedFiles(
  shareId: string,
  loader: ShareIntakeLoader = defaultLoader
): Promise<ShareIntakeResult> {
  const id = parseShareId(shareId)
  if (!id) return { status: "error", message: "invalid share id" }
  let plugin: ShareIntakePlugin
  try {
    plugin = await loader()
  } catch {
    return { status: "unsupported" }
  }
  try {
    const result = await plugin.take({ shareId: id })
    if (!isRecord(result)) return { status: "error", message: "unreadable manifest" }
    switch (result.status) {
      case "ready": {
        const items = Array.isArray(result.items)
          ? result.items.map(parseItem).filter((item): item is SharedFile => item !== null)
          : []
        const title =
          typeof result.title === "string" && result.title.trim().length > 0
            ? result.title
            : undefined
        const text =
          typeof result.text === "string" && result.text.trim().length > 0 ? result.text : undefined
        const url =
          typeof result.url === "string" && result.url.trim().length > 0 ? result.url : undefined
        return {
          status: "ready",
          items,
          ...(title ? { title } : {}),
          ...(text ? { text } : {}),
          ...(url ? { url } : {}),
        }
      }
      case "copying":
      case "interrupted":
      case "missing":
        return { status: result.status }
      default:
        return { status: "error", message: "unreadable manifest" }
    }
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) }
  }
}

/** Delete the shell's copies of a share. False when they could not be (or no plugin). */
export async function releaseSharedFiles(
  shareId: string,
  loader: ShareIntakeLoader = defaultLoader
): Promise<boolean> {
  const id = parseShareId(shareId)
  if (!id) return false
  try {
    await (await loader()).release({ shareId: id })
    return true
  } catch {
    return false
  }
}

/** Copied shares nobody released yet, oldest first. Empty without the plugin. */
export async function listPendingShares(
  loader: ShareIntakeLoader = defaultLoader
): Promise<PendingShare[]> {
  try {
    const result = await (await loader()).pending()
    const shares = isRecord(result) && Array.isArray(result.shares) ? result.shares : []
    return shares.flatMap((share) => {
      if (!isRecord(share)) return []
      const shareId = parseShareId(typeof share.shareId === "string" ? share.shareId : undefined)
      const createdAt = typeof share.createdAt === "number" ? share.createdAt : 0
      return shareId ? [{ shareId, createdAt }] : []
    })
  } catch {
    return []
  }
}

/**
 * The share to offer again on launch: the newest copied share the person never finished
 * (the app was swiped away from the share screen). Copies of finished shares that are still
 * there (their release failed) are released on the way.
 */
export async function nextPendingFileShare(
  isFinished: (shareId: string) => boolean,
  loader: ShareIntakeLoader = defaultLoader
): Promise<string | null> {
  let next: string | null = null
  for (const share of await listPendingShares(loader)) {
    if (isFinished(share.shareId)) void releaseSharedFiles(share.shareId, loader)
    else next = share.shareId
  }
  return next
}

export interface ReadSharedFileDeps {
  /** Largest file accepted, in bytes: the composer's per-attachment ceiling. */
  maxBytes: number
  convertFileSrc?: (path: string) => string
  fetch?: typeof fetch
}

/** A copied file read back, as a draft attachment stores it. */
export interface SharedFileContents {
  name: string
  mimeType: string
  size: number
  bytes: Uint8Array
}

/**
 * Read one copied file through the WebView's file server. Throws when it is gone, its size
 * disagrees with the manifest, or it exceeds `maxBytes`.
 */
export async function readSharedFile(
  item: SharedFile,
  deps: ReadSharedFileDeps
): Promise<SharedFileContents> {
  if (!item.path || item.skipped) throw new Error("shared file was not copied")
  const convert =
    deps.convertFileSrc ?? (globalThis as unknown as CapacitorFiles).Capacitor?.convertFileSrc
  if (!convert) throw new Error("no file server")
  const response = await (deps.fetch ?? fetch)(convert(item.path))
  if (!response.ok) throw new Error(`shared file unreadable (${response.status})`)
  const blob = await response.blob()
  if (blob.size > deps.maxBytes) throw new Error("shared file too large")
  if (item.size !== undefined && blob.size !== item.size) throw new Error("shared file changed")
  return { name: item.name, mimeType: item.mimeType, size: blob.size, bytes: await blobBytes(blob) }
}

/** Through `FileReader`, which every WebView and jsdom have (`Blob.arrayBuffer` is not in jsdom). */
function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error ?? new Error("shared file unreadable"))
    reader.readAsArrayBuffer(blob)
  })
}
