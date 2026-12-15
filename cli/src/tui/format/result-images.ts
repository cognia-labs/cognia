/**
 * Pure extractor for image content blocks buried in a tool result. Tools that
 * return screenshots / rendered images (computer-use, screenshot, many MCP
 * servers) deliver base64 image blocks that the text renderer would otherwise
 * dump as a giant base64 string. This walks the result and pulls out every
 * image block so {@link ../components/CellView} can render it inline (on a
 * graphics-capable terminal) or as a compact placeholder.
 *
 * Supports the two common shapes:
 *  - Anthropic content block: `{ type:"image", source:{ type:"base64", media_type, data } }`
 *  - MCP image content:       `{ type:"image", data, mimeType }`
 * Nested arrays / `.content` wrappers are walked recursively.
 */

/** One image pulled out of a tool result. */
export interface ExtractedImage {
  /** Base64 payload (no data-URI prefix). */
  data: string
  /** MIME type, e.g. "image/png". Defaults to "image/png" when unstated. */
  mediaType: string
  /** Decoded byte length, for the "(12.3 KB)" placeholder. */
  bytes: number
}

/** Decoded byte length of a base64 string (no allocation). */
export function base64ByteLength(b64: string): number {
  const len = b64.length
  if (len === 0) return 0
  let padding = 0
  if (b64.endsWith("==")) padding = 2
  else if (b64.endsWith("=")) padding = 1
  return Math.floor((len * 3) / 4) - padding
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null
}

const DATA_URI_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i

function stripDataUri(raw: string, fallbackMime: string): { data: string; mediaType: string } {
  const m = DATA_URI_RE.exec(raw.trim())
  if (m) return { mediaType: m[1].toLowerCase(), data: m[2] }
  return { mediaType: fallbackMime, data: raw }
}

/** Pull an image block out of one node (Anthropic, MCP, OpenAI `image_url`,
 * or AI-SDK `file` image blocks), or null when it isn't one (P38). */
function imageOf(node: Record<string, unknown>): ExtractedImage | null {
  if (node.type === "image") {
    // Anthropic shape: nested under `source`.
    const source = node.source
    if (isRecord(source) && typeof source.data === "string") {
      const fallback = typeof source.media_type === "string" ? source.media_type : "image/png"
      const { data, mediaType } = stripDataUri(source.data, fallback)
      return { data, mediaType, bytes: base64ByteLength(data) }
    }
    // MCP / AI-SDK shape: flat `data` + `mimeType`/`mediaType`.
    if (typeof node.data === "string") {
      const fallback =
        typeof node.mimeType === "string"
          ? node.mimeType
          : typeof node.mediaType === "string"
            ? node.mediaType
            : "image/png"
      const { data, mediaType } = stripDataUri(node.data, fallback)
      return { data, mediaType, bytes: base64ByteLength(data) }
    }
    if (typeof node.image === "string") {
      const { data, mediaType } = stripDataUri(node.image, "image/png")
      return { data, mediaType, bytes: base64ByteLength(data) }
    }
    return null
  }
  // OpenAI shape: `{ type: "image_url", image_url: { url: "data:image/...;base64,..." } | string }`
  if (node.type === "image_url") {
    const rawUrl =
      typeof node.image_url === "string"
        ? node.image_url
        : isRecord(node.image_url) && typeof node.image_url.url === "string"
          ? node.image_url.url
          : null
    if (rawUrl && DATA_URI_RE.test(rawUrl.trim())) {
      const { data, mediaType } = stripDataUri(rawUrl, "image/png")
      return { data, mediaType, bytes: base64ByteLength(data) }
    }
    return null
  }
  // AI-SDK file block: `{ type: "file", mediaType: "image/...", data: "..." }`
  if (node.type === "file" && typeof node.data === "string") {
    const mime =
      typeof node.mediaType === "string"
        ? node.mediaType
        : typeof node.mimeType === "string"
          ? node.mimeType
          : ""
    if (mime.toLowerCase().startsWith("image/") || DATA_URI_RE.test(node.data.trim())) {
      const { data, mediaType } = stripDataUri(node.data, mime || "image/png")
      return { data, mediaType, bytes: base64ByteLength(data) }
    }
  }
  return null
}

/** Recursively collect every image block in a tool result (depth-bounded,
 * symmetric with {@link elideImageData} across all nested object fields, P38). */
export function extractResultImages(result: unknown, depth = 0): ExtractedImage[] {
  if (depth > 6 || result == null) return []
  try {
    if (Array.isArray(result)) {
      return result.flatMap((item) => extractResultImages(item, depth + 1))
    }
    if (!isRecord(result)) return []
    const direct = imageOf(result)
    if (direct) return [direct]
    const out: ExtractedImage[] = []
    for (const value of Object.values(result)) {
      if (value != null && typeof value === "object") {
        out.push(...extractResultImages(value, depth + 1))
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * Return a copy of `result` with every image block's base64 payload replaced by
 * a short marker, so the text renderer shows structure (and any captions)
 * without dumping a multi-KB base64 string. The images themselves render
 * separately via {@link extractResultImages}.
 */
export function elideImageData(result: unknown, depth = 0): unknown {
  if (depth > 6 || result == null) return result
  try {
    if (Array.isArray(result)) return result.map((item) => elideImageData(item, depth + 1))
    if (!isRecord(result)) return result
    if (imageOf(result)) {
      const out: Record<string, unknown> = { ...result }
      if (typeof out.data === "string") out.data = "<image>"
      if (typeof out.image === "string") out.image = "<image>"
      if (isRecord(out.source) && typeof out.source.data === "string") {
        out.source = { ...out.source, data: "<image>" }
      }
      if (typeof out.image_url === "string") {
        out.image_url = "<image>"
      } else if (isRecord(out.image_url) && typeof out.image_url.url === "string") {
        out.image_url = { ...out.image_url, url: "<image>" }
      }
      return out
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(result)) out[k] = elideImageData(v, depth + 1)
    return out
  } catch {
    return result
  }
}

export { formatBytes } from "../../util/disk"
