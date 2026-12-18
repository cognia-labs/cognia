/**
 * Plugin media for display: gallery screenshots and README images, video and
 * audio.
 *
 * The desktop CSP admits images only from `'self'`, `data:` and `blob:`, and
 * the app registers no asset protocol, so neither a `convertFileSrc` path nor
 * a remote URL loads there. On the desktop shell every item therefore comes
 * through Rust as sniffed, size-capped bytes and is shown from a `blob:` URL:
 * a local entry through `plugin_read_media_entry` (the same no-follow
 * containment as `plugin_read_entry_base64`), a remote one through
 * `plugin_fetch_remote_media` (public HTTPS only, every redirect re-checked,
 * no cookies or `Referer`). A remote item is fetched only when the user asks:
 * loading it tells a third party the page was viewed.
 *
 * Off the desktop shell nothing is proxied: a built-in's media comes from its
 * public mirror, another local path is used as-is (the old
 * `readContainedPluginAsset` fallback), and a remote item keeps its HTTPS URL,
 * which the component renders with `referrerPolicy="no-referrer"`.
 *
 * An `image/svg+xml` handle must only ever be rendered through `<img>`: Rust
 * refuses SVG with script or event handlers, and `<img>` never runs script.
 */

import { decodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import { normalizePluginRelativePath } from "@/lib/plugin/core/plugin-path"
import { isTauri } from "@/lib/platform/detect"
import { resolvePluginIcon } from "@/lib/plugin/utils/icon"

import {
  isUnsafeRelativePath,
  joinPluginPath,
  publicBuiltinScreenshotUrl,
} from "./plugin-file-path"

export type PluginMediaKind = "image" | "video" | "audio"

/**
 * Where a media reference points:
 * - `local`: a file inside an installed plugin's root,
 * - `builtin`: a browser built-in's public mirror,
 * - `remote`: a public HTTPS URL (deferred until the user loads it),
 * - `inline`: a `data:` media URL or a `blob:` URL, usable as-is,
 * - `invalid`: anything this host will not load.
 */
export type PluginMediaSourceClass = "local" | "builtin" | "remote" | "inline" | "invalid"

/** A loadable media URL. `revoke` frees a `blob:` URL; it is a no-op otherwise. */
export interface PluginMediaHandle {
  url: string
  mime: string
  /** Decoded size; 0 when the bytes never passed through the host. */
  bytes: number
  revoke(): void
}

export interface ReadPluginMediaInput {
  pluginId: string
  /** The plugin's install root (`builtin://<id>` for a browser built-in). */
  pluginPath: string
  /** Plugin-relative path of the media file. */
  entry: string
  /** The kind the caller expects; the host refuses bytes of another kind. */
  kind?: PluginMediaKind
}

/** Codes the Rust commands return, plus the bridge's own. */
export type PluginMediaErrorCode =
  | "invalid_argument"
  | "read_failed"
  | "too_large"
  | "unsupported_media"
  | "kind_mismatch"
  | "svg_active_content"
  | "destination_denied"
  | "remote_failed"
  | "timeout"
  | "invalid_source"
  | "unknown"

const HOST_ERROR_CODES: ReadonlySet<string> = new Set<PluginMediaErrorCode>([
  "invalid_argument",
  "read_failed",
  "too_large",
  "unsupported_media",
  "kind_mismatch",
  "svg_active_content",
  "destination_denied",
  "remote_failed",
  "timeout",
])

export class PluginMediaError extends Error {
  readonly code: PluginMediaErrorCode

  constructor(code: PluginMediaErrorCode, message: string) {
    super(message)
    this.name = "PluginMediaError"
    this.code = code
  }
}

/** Normalize whatever a media read rejected with into a `PluginMediaError`. */
export function toPluginMediaError(error: unknown): PluginMediaError {
  if (error instanceof PluginMediaError) return error
  if (typeof error === "object" && error !== null) {
    const { code, message } = error as { code?: unknown; message?: unknown }
    if (typeof code === "string" && HOST_ERROR_CODES.has(code)) {
      return new PluginMediaError(
        code as PluginMediaErrorCode,
        typeof message === "string" ? message : code
      )
    }
    if (typeof message === "string") return new PluginMediaError("unknown", message)
  }
  return new PluginMediaError("unknown", typeof error === "string" ? error : String(error))
}

/** The whitelist the host sniffs for, by extension. Mirrors `MediaKind::from_path`. */
const MEDIA_TYPES_BY_EXTENSION: Readonly<Record<string, { kind: PluginMediaKind; mime: string }>> =
  {
    png: { kind: "image", mime: "image/png" },
    jpg: { kind: "image", mime: "image/jpeg" },
    jpeg: { kind: "image", mime: "image/jpeg" },
    webp: { kind: "image", mime: "image/webp" },
    gif: { kind: "image", mime: "image/gif" },
    avif: { kind: "image", mime: "image/avif" },
    svg: { kind: "image", mime: "image/svg+xml" },
    mp4: { kind: "video", mime: "video/mp4" },
    webm: { kind: "video", mime: "video/webm" },
    mp3: { kind: "audio", mime: "audio/mpeg" },
    ogg: { kind: "audio", mime: "audio/ogg" },
    oga: { kind: "audio", mime: "audio/ogg" },
    opus: { kind: "audio", mime: "audio/ogg" },
    wav: { kind: "audio", mime: "audio/wav" },
  }

const MEDIA_MIME_PREFIX = /^(image|video|audio)\/[a-z0-9.+-]+$/i
const DATA_URL_MEDIA = /^data:((?:image|video|audio)\/[a-z0-9.+-]+)(?:;[^,]*)?,/i

function mediaTypeFromPath(path: string): { kind: PluginMediaKind; mime: string } | null {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? ""
  const name = withoutQuery.split(/[\\/]/).pop() ?? ""
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return null
  return MEDIA_TYPES_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null
}

function mimeFromDataUrl(value: string): string | null {
  return DATA_URL_MEDIA.exec(value)?.[1]?.toLowerCase() ?? null
}

/**
 * The media family a path, URL or `data:` URL names, from its extension or
 * declared type. `null` when it names none of the formats the host accepts.
 */
export function mediaKindFromPath(path: string): PluginMediaKind | null {
  const trimmed = path.trim()
  const dataMime = /^data:/i.test(trimmed) ? mimeFromDataUrl(trimmed) : null
  if (dataMime) return dataMime.split("/", 1)[0] as PluginMediaKind
  if (/^data:/i.test(trimmed)) return null
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return mediaTypeFromPath(new URL(trimmed).pathname)?.kind ?? null
    } catch {
      return null
    }
  }
  return mediaTypeFromPath(trimmed)?.kind ?? null
}

/** A parseable absolute HTTPS URL without credentials, fragment dropped. */
function parseHttpsUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null
    url.hash = ""
    return url
  } catch {
    return null
  }
}

/**
 * Classify a media reference against a plugin root. Builds on
 * `resolvePluginIcon`, which already sorts icon strings into inline, remote,
 * public and plugin-relative paths under a traversal guard; media is stricter:
 * HTTPS only, `data:` only for media types, no protocol-relative URLs, no
 * absolute paths outside a built-in's mirror, no `..` segments.
 */
export function classifyMediaSource(
  src: string | null | undefined,
  pluginRoot: string | null | undefined
): PluginMediaSourceClass {
  const trimmed = src?.trim()
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("\\\\")) return "invalid"
  const resolved = resolvePluginIcon({ icon: trimmed, pluginRoot })
  if (resolved?.kind !== "image") return "invalid"
  switch (resolved.transport) {
    case "inline":
      return /^blob:/i.test(trimmed) || mimeFromDataUrl(trimmed) ? "inline" : "invalid"
    case "remote":
      return parseHttpsUrl(trimmed) ? "remote" : "invalid"
    case "public": {
      if (!pluginRoot?.startsWith("builtin://")) return "invalid"
      const mirrored = publicBuiltinScreenshotUrl(pluginRoot.slice("builtin://".length), trimmed)
      return mirrored?.startsWith("/") && !mirrored.startsWith("//") ? "builtin" : "invalid"
    }
    case "file":
      return isUnsafeRelativePath(trimmed) ? "invalid" : "local"
    default:
      return "invalid"
  }
}

interface HostMediaPayload {
  mime: string
  base64: string
  bytes: number
}

function urlHandle(url: string, mime: string): PluginMediaHandle {
  return { url, mime, bytes: 0, revoke: () => {} }
}

function blobHandle(payload: unknown): PluginMediaHandle {
  const { mime, base64, bytes } = (payload ?? {}) as Partial<HostMediaPayload>
  if (
    typeof mime !== "string" ||
    !MEDIA_MIME_PREFIX.test(mime) ||
    typeof base64 !== "string" ||
    typeof bytes !== "number"
  ) {
    throw new PluginMediaError("unsupported_media", "host returned an unrecognized media payload")
  }
  // `decodeBase64` builds a fresh ArrayBuffer-backed array on both paths.
  const data = decodeBase64(base64) as Uint8Array<ArrayBuffer>
  const url = URL.createObjectURL(new Blob([data], { type: mime }))
  let revoked = false
  return {
    url,
    mime,
    bytes,
    revoke: () => {
      if (revoked) return
      revoked = true
      URL.revokeObjectURL(url)
    },
  }
}

async function invokeHost(command: string, args: Record<string, unknown>): Promise<unknown> {
  const { invoke } = await import("@tauri-apps/api/core")
  try {
    return await invoke<unknown>(command, args)
  } catch (error) {
    throw toPluginMediaError(error)
  }
}

/** Load one media file from a plugin for display. */
export async function readPluginMedia({
  pluginId,
  pluginPath,
  entry,
  kind,
}: ReadPluginMediaInput): Promise<PluginMediaHandle> {
  if (pluginPath.startsWith("builtin://")) {
    const url = publicBuiltinScreenshotUrl(pluginId, entry.trim())
    if (!url?.startsWith("/") || url.startsWith("//")) {
      throw new PluginMediaError("invalid_argument", `unsafe built-in media path "${entry}"`)
    }
    return urlHandle(url, mediaTypeFromPath(url)?.mime ?? "")
  }
  let relative: string
  try {
    relative = normalizePluginRelativePath(entry)
  } catch {
    throw new PluginMediaError("invalid_argument", `unsafe plugin media path "${entry}"`)
  }
  if (isTauri()) {
    return blobHandle(
      await invokeHost("plugin_read_media_entry", {
        pluginId,
        pluginPath,
        entry: relative,
        ...(kind ? { kind } : {}),
      })
    )
  }
  return urlHandle(joinPluginPath(pluginPath, relative), mediaTypeFromPath(relative)?.mime ?? "")
}

/**
 * Load one remote media item. Call it only after the user asked to load it:
 * the request reaches a third party.
 */
export async function fetchRemoteMedia(url: string): Promise<PluginMediaHandle> {
  const trimmed = url.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new PluginMediaError("invalid_argument", "remote media URL is not a URL")
  }
  const target = parseHttpsUrl(parsed.href)
  if (!target) {
    throw new PluginMediaError(
      "destination_denied",
      "only https URLs without credentials are fetched"
    )
  }
  if (isTauri()) {
    return blobHandle(await invokeHost("plugin_fetch_remote_media", { url: target.href }))
  }
  return urlHandle(target.href, mediaTypeFromPath(target.pathname)?.mime ?? "")
}
