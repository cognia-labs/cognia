/**
 * Image and page-range helpers shared across OCR providers.
 *
 * Two layers of responsibility live here:
 *   1. Normalize an `OcrSource` into raw `{ bytes, mimeType }` providers can
 *      hand to a cloud API or a native binding (`normalizeImage`,
 *      `decodeDataUrl`, `bytesToBase64`, `bytesToDataUrl`).
 *   2. Pure value helpers reused by `auto-router`, `index`, and provider
 *      implementations (page-range parsing, language normalization, format
 *      resolution, MIME predicates, multi-page combine).
 *
 * Browser-side resize uses `OffscreenCanvas` when available, else `<canvas>`.
 * The resize call degrades gracefully under jsdom (no canvas): it returns the
 * input unchanged so tests don't need a polyfill.
 */

import type { OcrInput, OcrSource } from "./types"
import { readBlobAsArrayBuffer } from "./blob-utils"

// ─── Data-URL decoding ──────────────────────────────────────────────────────

export interface DecodedDataUrl {
  bytes: Uint8Array
  mimeType: string
}

const DATA_URL_RE = /^data:([^;,]+)(?:;[^,]*)*;base64,(.+)$/

/** Decode a `data:<mime>;base64,<payload>` URL into bytes + mime. */
export function decodeDataUrl(dataUrl: string): DecodedDataUrl | null {
  const match = DATA_URL_RE.exec(dataUrl)
  if (!match) return null
  const mimeType = match[1]!
  const b64 = match[2]!
  const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary")
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return { bytes, mimeType }
}

// ─── Source normalization ───────────────────────────────────────────────────

export interface NormalizedImageInput {
  bytes: Uint8Array
  mimeType: string
  /** Filename hint (basename only) when the source carried one. */
  name?: string
}

/**
 * Resolve an inline `OcrSource` to raw bytes. `file-path` and
 * `attachment-id` sources have to be resolved upstream — they need access to
 * the Tauri fs / attachment store this module doesn't import. The discriminant
 * is preserved in the thrown error so callers can route correctly.
 */
export async function normalizeImage(source: OcrSource): Promise<NormalizedImageInput> {
  if (source.kind === "blob") {
    const buf = await readBlobAsArrayBuffer(source.blob)
    const bytes = new Uint8Array(buf)
    return { bytes, mimeType: source.mimeType || source.blob.type || "application/octet-stream" }
  }
  if (source.kind === "data-url") {
    const decoded = decodeDataUrl(source.dataUrl)
    if (!decoded) throw new Error("normalizeImage: data URL must be base64-encoded")
    return { bytes: decoded.bytes, mimeType: source.mimeType || decoded.mimeType }
  }
  if (source.kind === "file-path") {
    throw new Error("normalizeImage: file-path source must be read into a blob/data-url first")
  }
  throw new Error("normalizeImage: attachment-id source must be resolved by the caller first")
}

/**
 * Test-friendly variant: returns null for sources that need upstream
 * resolution (file-path / attachment-id) instead of throwing. Used in places
 * where the caller wants a fast "is this inline?" check before dispatching.
 */
export async function sourceToBytes(source: OcrSource): Promise<DecodedDataUrl | null> {
  if (source.kind === "data-url") return decodeDataUrl(source.dataUrl)
  if (source.kind === "blob") {
    const buf = await readBlobAsArrayBuffer(source.blob)
    return { bytes: new Uint8Array(buf), mimeType: source.mimeType || source.blob.type || "" }
  }
  return null
}

// ─── Base64 encoding ────────────────────────────────────────────────────────

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64")
  }
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  if (typeof btoa === "function") return btoa(bin)
  throw new Error("bytesToBase64: no Buffer or btoa available")
}

export function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  return `data:${mimeType};base64,${bytesToBase64(bytes)}`
}

// ─── Page-range parsing ─────────────────────────────────────────────────────

/**
 * Parse "1,3-5,9" syntax into a 1-based, sorted, deduplicated list. Returns
 * null when the spec is undefined or empty (caller should treat as "all
 * pages"). Throws on malformed input. When `totalPages` is provided, pages
 * beyond `totalPages` are dropped silently.
 */
export function parsePageRange(spec: string | undefined, totalPages?: number): number[] | null {
  const ranges = parsePageRanges(spec)
  if (!ranges) return null
  if (totalPages !== undefined && (!Number.isInteger(totalPages) || totalPages < 1)) {
    throw new Error(`Invalid totalPages: ${totalPages}`)
  }
  const pages = new Set<number>()
  for (const [start, end] of ranges) {
    const last = Math.min(end, totalPages ?? end)
    if (last - start >= 100_000) throw new Error("Page range is too large")
    for (let p = start; p <= last; p++) pages.add(p)
  }
  return Array.from(pages).sort((a, b) => a - b)
}

/** Parse inclusive one-based intervals without expanding large ranges. */
export function parsePageRanges(spec: string | undefined): [number, number][] | null {
  if (!spec?.trim()) return null
  return spec
    .split(",")
    .filter((part) => part.trim())
    .map((part) => {
      const segment = part.trim()
      const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(segment)
      const start = Number(match?.[1])
      const end = Number(match?.[2] ?? match?.[1])
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        const field = segment.includes("-") ? "page range segment" : "page number"
        throw new Error(`Invalid ${field}: "${segment}"`)
      }
      return [start, end]
    })
}

// ─── Language normalization ─────────────────────────────────────────────────

export const DEFAULT_OCR_LANGUAGES = ["en"] as const

export function normalizeLanguages(
  inputLangs: readonly string[] | undefined,
  settingsLangs: readonly string[] | undefined
): string[] {
  const source =
    inputLangs && inputLangs.length > 0
      ? inputLangs
      : settingsLangs && settingsLangs.length > 0
        ? settingsLangs
        : DEFAULT_OCR_LANGUAGES
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of source) {
    if (typeof raw !== "string") continue
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function effectiveFormat(
  input: Pick<OcrInput, "format">,
  fallback: OcrInput["format"]
): NonNullable<OcrInput["format"]> {
  return input.format ?? fallback ?? "markdown"
}

// ─── MIME predicates ────────────────────────────────────────────────────────

export function isImageMimeType(mime: string): boolean {
  return (
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/jpg" ||
    mime === "image/webp" ||
    mime === "image/gif" ||
    mime === "image/bmp" ||
    mime === "image/tiff" ||
    mime === "image/heic" ||
    mime === "image/heif"
  )
}

export function isPdfMimeType(mime: string): boolean {
  return mime === "application/pdf"
}

// ─── Multi-page combine ─────────────────────────────────────────────────────

export function combinePageMarkdown(
  pages: Array<{ pageNumber: number; markdown: string }>
): string {
  if (pages.length === 0) return ""
  if (pages.length === 1) return pages[0]!.markdown
  return pages.map((p) => `<!-- page ${p.pageNumber} -->\n${p.markdown}`).join("\n\n---\n\n")
}

export function combinePageText(pages: Array<{ pageNumber: number; text: string }>): string {
  if (pages.length === 0) return ""
  if (pages.length === 1) return pages[0]!.text
  return pages.map((p) => p.text).join("\n\n")
}

// ─── Downscale (canvas-backed) ──────────────────────────────────────────────

/**
 * Downscale `bytes` so the long edge is at most `maxLongEdge` pixels. Returns
 * the original payload unchanged when the input is already small enough or
 * when the runtime can't decode images (jsdom + node). A canvas codec may
 * choose a fallback output type; the returned mime type always describes the
 * returned bytes.
 */
export async function downscaleImage(
  bytes: Uint8Array,
  mimeType: string,
  maxLongEdge: number
): Promise<NormalizedImageInput> {
  if (!Number.isFinite(maxLongEdge) || maxLongEdge <= 0) {
    return { bytes, mimeType }
  }
  if (typeof document === "undefined" && typeof OffscreenCanvas === "undefined") {
    return { bytes, mimeType }
  }
  const bitmap = await decodeBitmap(bytes, mimeType)
  if (!bitmap) return { bytes, mimeType }
  try {
    return await fitBitmap(bitmap, bytes, mimeType, maxLongEdge)
  } finally {
    closeBitmap(bitmap)
  }
}

async function fitBitmap(
  bitmap: ImageBitmapLike,
  bytes: Uint8Array,
  mimeType: string,
  maxLongEdge: number
): Promise<NormalizedImageInput> {
  const longEdge = Math.max(bitmap.width, bitmap.height)
  if (longEdge <= maxLongEdge) return { bytes, mimeType }
  const scale = maxLongEdge / longEdge
  const targetW = Math.max(1, Math.round(bitmap.width * scale))
  const targetH = Math.max(1, Math.round(bitmap.height * scale))
  try {
    const blob = await rasterToBlob(bitmap, targetW, targetH, mimeType)
    if (!blob) return { bytes, mimeType }
    const buf = await blob.arrayBuffer()
    // Some canvas codecs can make an already-efficient source larger. The
    // purpose of this path is transport/token reduction, so retain the source
    // whenever re-encoding would regress its byte size.
    if (buf.byteLength >= bytes.byteLength) return { bytes, mimeType }
    return { bytes: new Uint8Array(buf), mimeType: blob.type || mimeType }
  } catch {
    return { bytes, mimeType }
  }
}

/** A picture this many times taller than wide is a scrolled page, not a photo. */
const TALL_IMAGE_ASPECT = 3
/** Fitting that keeps at least this much of the width is still readable. */
const READABLE_FIT_SCALE = 2 / 3
/**
 * The most pieces one tall image becomes. Some providers refuse a request with
 * more than five images, and each full piece costs about as much as an ordinary
 * screenshot, so a taller image is shrunk to fit four rather than cut further.
 */
const MAX_TALL_IMAGE_SLICES = 4
/** Shared by neighbouring pieces, so a line of text cut by one is whole in the other. */
const TALL_IMAGE_SLICE_OVERLAP = 96

export interface TallImageSlicePlan {
  /** Output width of every piece. */
  width: number
  /** Output height of every piece. */
  height: number
  /** Source rows each piece covers, top to bottom. */
  rows: Array<{ top: number; height: number }>
}

/**
 * How to cut a tall image so its text survives, or null when fitting it whole
 * is good enough.
 *
 * Fitting a scrolled screenshot to `maxLongEdge` takes the width down with the
 * height: 1080×12000 becomes 141×1568, which no model can read. Every piece
 * planned here is within `maxLongEdge` on both sides, so nothing downstream
 * shrinks it again.
 */
export function planTallImageSlices(
  width: number,
  height: number,
  maxLongEdge: number
): TallImageSlicePlan | null {
  if (!(width > 0) || !(height > 0) || !Number.isFinite(maxLongEdge)) return null
  if (maxLongEdge <= TALL_IMAGE_SLICE_OVERLAP * 2) return null
  if (height / width < TALL_IMAGE_ASPECT || maxLongEdge / height >= READABLE_FIT_SCALE) return null
  const capacity =
    MAX_TALL_IMAGE_SLICES * (maxLongEdge - TALL_IMAGE_SLICE_OVERLAP) + TALL_IMAGE_SLICE_OVERLAP
  const scale = Math.min(1, maxLongEdge / width, capacity / height)
  const total = Math.floor(height * scale)
  const count = Math.ceil(
    (total - TALL_IMAGE_SLICE_OVERLAP) / (maxLongEdge - TALL_IMAGE_SLICE_OVERLAP)
  )
  if (count < 2) return null
  const pieceHeight = Math.ceil((total + (count - 1) * TALL_IMAGE_SLICE_OVERLAP) / count)
  const sourceHeight = Math.min(height, pieceHeight / scale)
  const step = (height - sourceHeight) / (count - 1)
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: pieceHeight,
    rows: Array.from({ length: count }, (_, index) => ({
      top: index * step,
      height: sourceHeight,
    })),
  }
}

async function sliceBitmap(
  bitmap: ImageBitmapLike,
  mimeType: string,
  maxLongEdge: number
): Promise<NormalizedImageInput[] | null> {
  const plan = planTallImageSlices(bitmap.width, bitmap.height, maxLongEdge)
  if (!plan) return null
  const slices: NormalizedImageInput[] = []
  try {
    for (const row of plan.rows) {
      const blob = await rasterToBlob(bitmap, plan.width, plan.height, mimeType, row)
      if (!blob) return null
      slices.push({
        bytes: new Uint8Array(await blob.arrayBuffer()),
        mimeType: blob.type || mimeType,
      })
    }
    return slices
  } catch {
    return null
  }
}

/**
 * An image as the model should receive it: the pieces of a tall one, top to
 * bottom, or a single {@link downscaleImage} result for any other. A tall image
 * this runtime cannot cut is fitted whole.
 */
export async function fitImageForModel(
  bytes: Uint8Array,
  mimeType: string,
  maxLongEdge: number
): Promise<[NormalizedImageInput, ...NormalizedImageInput[]]> {
  const whole: [NormalizedImageInput] = [{ bytes, mimeType }]
  if (!Number.isFinite(maxLongEdge) || maxLongEdge <= 0) return whole
  if (typeof document === "undefined" && typeof OffscreenCanvas === "undefined") return whole
  const bitmap = await decodeBitmap(bytes, mimeType)
  if (!bitmap) return whole
  try {
    const [first, ...rest] = (await sliceBitmap(bitmap, mimeType, maxLongEdge)) ?? []
    return first ? [first, ...rest] : [await fitBitmap(bitmap, bytes, mimeType, maxLongEdge)]
  } finally {
    closeBitmap(bitmap)
  }
}

/**
 * The raster formats every image-reading model API and agent accepts. Anything
 * else (BMP, TIFF, HEIC) is refused by most of them, or by the adapter in
 * front of them, so it travels re-encoded.
 */
const PORTABLE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

export function isPortableImageType(mimeType: string): boolean {
  const mime = mimeType.toLowerCase()
  return PORTABLE_IMAGE_TYPES.has(mime === "image/jpg" ? "image/jpeg" : mime)
}

/**
 * `bytes` in a portable raster format: unchanged when it already is one
 * (`image/jpg` named `image/jpeg`), otherwise decoded and re-encoded as PNG at
 * its own size. `null` when it is not portable and this runtime cannot decode
 * it, so a caller can say the image did not go rather than send what the
 * receiver will refuse.
 */
export async function toPortableImage(
  bytes: Uint8Array,
  mimeType: string
): Promise<NormalizedImageInput | null> {
  if (isPortableImageType(mimeType)) {
    return { bytes, mimeType: mimeType.toLowerCase() === "image/jpg" ? "image/jpeg" : mimeType }
  }
  const bitmap = await decodeBitmap(bytes, mimeType)
  if (!bitmap) return null
  try {
    const blob = await rasterToBlob(bitmap, bitmap.width, bitmap.height, "image/png")
    if (!blob || (blob.type && blob.type !== "image/png")) return null
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: "image/png" }
  } catch {
    return null
  } finally {
    closeBitmap(bitmap)
  }
}

/**
 * Intrinsic pixel size of an encoded image, or null when the runtime cannot
 * decode it (jsdom / node, or an unsupported format).
 *
 * Shares `decodeBitmap` with `downscaleImage` rather than re-deriving the
 * decode-with-fallback dance. Callers that persist an image need the
 * dimensions to reserve layout space for it before the bytes are fetched;
 * `downscaleImage` only reports bytes and mime type.
 */
export async function measureImage(
  bytes: Uint8Array,
  mimeType: string
): Promise<{ width: number; height: number } | null> {
  const bitmap = await decodeBitmap(bytes, mimeType)
  if (!bitmap) return null
  try {
    return { width: bitmap.width, height: bitmap.height }
  } finally {
    closeBitmap(bitmap)
  }
}

interface ImageBitmapLike {
  width: number
  height: number
  close?(): void
}

async function decodeBitmap(bytes: Uint8Array, mimeType: string): Promise<ImageBitmapLike | null> {
  const blob = new Blob([bytes as BlobPart], { type: mimeType })
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob)
    } catch {
      // Older WebViews expose createImageBitmap but fail for formats their
      // <img> decoder supports. Fall through to the DOM decoder.
    }
  }
  if (
    typeof Image === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null
  }
  return await new Promise<ImageBitmapLike | null>((resolve) => {
    const objectUrl = URL.createObjectURL(blob)
    const image = new Image()
    const settle = (value: ImageBitmapLike | null) => {
      URL.revokeObjectURL(objectUrl)
      resolve(value)
    }
    image.onload = () => settle(image)
    image.onerror = () => settle(null)
    image.src = objectUrl
  })
}

function closeBitmap(bitmap: ImageBitmapLike): void {
  if (typeof bitmap.close === "function") bitmap.close()
}

async function rasterToBlob(
  bitmap: ImageBitmapLike,
  width: number,
  height: number,
  mimeType: string,
  /** Source rows to draw. The whole bitmap when omitted. */
  rows?: { top: number; height: number }
): Promise<Blob | null> {
  const draw = (ctx: Pick<CanvasRenderingContext2D, "drawImage">) => {
    const image = bitmap as unknown as CanvasImageSource
    if (rows) ctx.drawImage(image, 0, rows.top, bitmap.width, rows.height, 0, 0, width, height)
    else ctx.drawImage(image, 0, 0, width, height)
  }
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext("2d") as
      | (CanvasRenderingContext2D & {
          drawImage: typeof CanvasRenderingContext2D.prototype.drawImage
        })
      | null
    if (!ctx) return null
    draw(ctx)
    try {
      return await canvas.convertToBlob({ type: mimeType })
    } catch {
      return null
    }
  }
  if (typeof document === "undefined") return null
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")
  if (!ctx) return null
  draw(ctx)
  return await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((b) => resolve(b), mimeType)
  })
}
