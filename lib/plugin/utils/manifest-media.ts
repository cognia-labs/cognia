/**
 * The overview gallery's items, read from a manifest.
 *
 * A manifest describes its previews two ways: `media` (typed items with a
 * caption, poster and theme) and the older image-only `screenshots`. The
 * gallery shows both as one list, `media` first, with a screenshot dropped when
 * a media item already names the same file. Anything malformed (an unknown
 * type, a non-string source, a `javascript:` URL) is skipped here so a bad
 * entry costs one tile, never the gallery.
 *
 * Whether a source can actually be loaded (packaged file, HTTPS, data URL) is
 * decided later by `classifyMediaSource` in `lib/plugin/bridge/plugin-media.ts`,
 * the same check the media reader applies.
 */

import type { PluginManifestMediaItem } from "@cognia/plugin-contract/types/plugin/index"

export type PluginGalleryItemKind = PluginManifestMediaItem["type"]

export interface PluginGalleryItem {
  /** Stable key: the kind and the source as written. */
  key: string
  kind: PluginGalleryItemKind
  src: string
  poster?: string
  caption?: string
  alt?: string
  theme?: "light" | "dark"
  /** Which manifest field the item came from. */
  origin: "media" | "screenshots"
}

const KINDS: ReadonlySet<string> = new Set(["image", "video", "audio"])
const MAX_CAPTION = 200
const MAX_ITEMS = 24

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

/** Schemes a manifest may never point a preview at. */
function isRejectedScheme(src: string): boolean {
  return /^(?:javascript|vbscript|file):/i.test(src)
}

function normalizeSource(value: unknown): string | undefined {
  const src = cleanString(value)
  if (!src || isRejectedScheme(src)) return undefined
  return src
}

/** Comparable form of a source, so `./shots/a.png` and `shots/a.png` match. */
function sourceIdentity(src: string): string {
  return src.replace(/\\/g, "/").replace(/^\.\//, "")
}

export function collectPluginGalleryItems(manifest: unknown): PluginGalleryItem[] {
  if (!manifest || typeof manifest !== "object") return []
  const record = manifest as { media?: unknown; screenshots?: unknown }
  const items: PluginGalleryItem[] = []
  const seen = new Set<string>()

  if (Array.isArray(record.media)) {
    for (const raw of record.media) {
      if (!raw || typeof raw !== "object") continue
      const entry = raw as Record<string, unknown>
      const kind = typeof entry.type === "string" && KINDS.has(entry.type) ? entry.type : null
      const src = normalizeSource(entry.src)
      if (!kind || !src) continue
      const identity = sourceIdentity(src)
      if (seen.has(identity)) continue
      seen.add(identity)
      const caption = cleanString(entry.caption)?.slice(0, MAX_CAPTION)
      const theme = entry.theme === "light" || entry.theme === "dark" ? entry.theme : undefined
      items.push({
        key: `${kind}:${src}`,
        kind: kind as PluginGalleryItemKind,
        src,
        poster: kind === "video" ? normalizeSource(entry.poster) : undefined,
        caption,
        alt: cleanString(entry.alt),
        theme,
        origin: "media",
      })
    }
  }

  if (Array.isArray(record.screenshots)) {
    for (const raw of record.screenshots) {
      const src = normalizeSource(raw)
      if (!src) continue
      const identity = sourceIdentity(src)
      if (seen.has(identity)) continue
      seen.add(identity)
      items.push({ key: `image:${src}`, kind: "image", src, origin: "screenshots" })
    }
  }

  return items.slice(0, MAX_ITEMS)
}

/** The file name a tile prints under its caption: the last path segment. */
export function galleryItemLabel(src: string): string {
  if (/^data:/i.test(src)) return src.slice(0, src.indexOf(",") > 0 ? src.indexOf(",") : 24)
  try {
    if (/^https?:/i.test(src)) {
      const url = new URL(src)
      return `${url.host}${url.pathname}`
    }
  } catch {
    // Fall through to the path form.
  }
  return sourceIdentity(src)
}
