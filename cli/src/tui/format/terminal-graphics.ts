/**
 * Terminal inline-image capability detection and escape-sequence builders.
 *
 * Two widely-supported protocols are covered:
 *  - iTerm2's proprietary inline-image sequence (also implemented by WezTerm).
 *  - the kitty graphics protocol (APC-wrapped, also supported by some others).
 *
 * This module is the pure core: it only detects capability and produces the
 * raw escape strings. Writing them to a stream and the React rendering layer
 * live elsewhere.
 */

import { wrapForMultiplexer } from "../multiplexer"
import { RESTORE_CURSOR, SAVE_CURSOR } from "../screen"
import {
  isGhosttyTerminal,
  isItermTerminal,
  isKittyTerminal,
  isWeztermTerminal,
} from "../terminal-caps"
import { formatBytes, type ExtractedImage } from "./result-images"

/** Supported inline-image transport protocols, or "none" when unavailable. */
export type GraphicsProtocol = "iterm2" | "kitty" | "none"

/**
 * Detect which inline-image protocol the current terminal supports.
 *
 * Detection order (kitty wins when both are signalled, because kitty's
 * protocol is richer and its terminals do not implement the iTerm2 one):
 *  1. kitty — `TERM` contains "kitty", or `KITTY_WINDOW_ID` is set.
 *  2. iterm2 — `TERM_PROGRAM` is "iTerm.app" or "WezTerm" (case-insensitive).
 *  3. none — anything else.
 *
 * @param env Environment to inspect (e.g. `process.env`).
 * @returns The detected protocol.
 */
export function detectGraphics(env: Record<string, string | undefined>): GraphicsProtocol {
  if (isKittyTerminal(env) || isGhosttyTerminal(env)) {
    return "kitty"
  }

  if (isItermTerminal(env) || isWeztermTerminal(env)) {
    return "iterm2"
  }

  return "none"
}

/** Optional cell-based sizing for the iTerm2 inline-image sequence. */
export interface Iterm2EscapeOptions {
  /** Width spec (e.g. "40" cells, "100px", or "50%"). */
  width?: string
  /** Height spec (e.g. "20" cells, "100px", or "50%"). */
  height?: string
  /** Preserve aspect ratio inside the width/height box (`preserveAspectRatio=1`). */
  preserveAspectRatio?: boolean
}

/**
 * Build an iTerm2 inline-image escape sequence.
 *
 * Format: `\x1b]1337;File=name=<b64name>;size=<bytes>;inline=1[;width=..;height=..]:<b64data>\x07`
 *
 * @param data Raw image bytes (e.g. a PNG buffer).
 * @param name File name shown by iTerm2; base64-encoded into the sequence.
 * @param opts Optional `width`/`height` sizing.
 * @returns The complete escape string, terminated by BEL (`\x07`).
 */
export function iterm2Escape(data: Buffer, name: string, opts: Iterm2EscapeOptions = {}): string {
  const b64Name = Buffer.from(name).toString("base64")
  const b64Data = data.toString("base64")

  const args = [`name=${b64Name}`, `size=${data.length}`, "inline=1"]
  if (opts.width !== undefined) args.push(`width=${opts.width}`)
  if (opts.height !== undefined) args.push(`height=${opts.height}`)
  if (opts.preserveAspectRatio !== undefined) {
    args.push(`preserveAspectRatio=${opts.preserveAspectRatio ? "1" : "0"}`)
  }

  return `\x1b]1337;File=${args.join(";")}:${b64Data}\x07`
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** True when `data` starts with the 8-byte PNG signature. */
export function isPngBuffer(data: Buffer): boolean {
  return data.length >= 8 && data.subarray(0, 8).equals(PNG_MAGIC)
}

/** Decoded pixel dimensions from a binary image header. */
export interface ImageDimensions {
  width: number
  height: number
}

/**
 * Parse pixel dimensions from PNG, GIF, JPEG, or WebP headers with zero native
 * dependencies. Returns null when the buffer is unrecognized or truncated.
 */
export function readImageDimensions(data: Buffer): ImageDimensions | null {
  if (data.length < 10) return null

  // PNG: 8-byte signature + 4-byte length + "IHDR" + uint32 width + uint32 height
  if (
    data.length >= 24 &&
    isPngBuffer(data) &&
    data.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    const width = data.readUInt32BE(16)
    const height = data.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height } : null
  }

  // GIF87a / GIF89a: little-endian uint16 width/height at offsets 6..9
  const head6 = data.subarray(0, 6).toString("ascii")
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    const width = data.readUInt16LE(6)
    const height = data.readUInt16LE(8)
    return width > 0 && height > 0 ? { width, height } : null
  }

  // WebP: "RIFF" <size> "WEBP" <chunk>
  if (
    data.length >= 30 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = data.subarray(12, 16).toString("ascii")
    if (chunk === "VP8X") {
      const width = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16))
      const height = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16))
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === "VP8L" && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >> 14) & 0x3fff) + 1
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === "VP8 " && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
      const width = data.readUInt16LE(26) & 0x3fff
      const height = data.readUInt16LE(28) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : null
    }
  }

  // JPEG: 0xFF 0xD8 followed by segments until SOF0..SOF15 (except DHT/DAC/JPG)
  if (data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2
    while (offset + 4 <= data.length) {
      if (data[offset] !== 0xff) break
      while (offset < data.length && data[offset] === 0xff) offset++
      if (offset >= data.length) break
      const marker = data[offset++]!
      if (marker === 0xd9 || marker === 0xda) break // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue // standalone
      if (offset + 2 > data.length) break
      const segLen = data.readUInt16BE(offset)
      if (segLen < 2 || offset + segLen > data.length) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && offset + 7 <= data.length) {
        const height = data.readUInt16BE(offset + 3)
        const width = data.readUInt16BE(offset + 5)
        return width > 0 && height > 0 ? { width, height } : null
      }
      offset += segLen
    }
  }

  return null
}

/**
 * Compute the terminal cell box `(cols, rows)` for an image within `(maxCols, maxRows)`.
 * Assumes typical ~8×16px monospace cells (2:1 cell height:width ratio) and caps
 * tiny icons to their natural cell size so they aren't blown up across the screen.
 */
export function computeImageCellSize(
  dims: ImageDimensions | null,
  opts: { maxCols: number; maxRows: number }
): { cols: number; rows: number } {
  const maxCols = Math.max(1, Math.floor(opts.maxCols))
  const maxRows = Math.max(1, Math.floor(opts.maxRows))
  if (!dims || dims.width <= 0 || dims.height <= 0) {
    return { cols: Math.min(40, maxCols), rows: Math.min(8, maxRows) }
  }
  // Natural cell size at ~8px wide × 16px tall per cell (with a sensible floor).
  const capCols = Math.min(maxCols, Math.max(Math.min(4, maxCols), Math.ceil(dims.width / 8)))
  const capRows = Math.min(maxRows, Math.max(Math.min(2, maxRows), Math.ceil(dims.height / 16)))
  const cellAspect = (dims.width / dims.height) * 2
  let cols = capCols
  let rows = Math.round(cols / cellAspect)
  if (rows > capRows) {
    rows = capRows
    cols = Math.round(rows * cellAspect)
  }
  return {
    cols: Math.max(1, Math.min(capCols, cols)),
    rows: Math.max(1, Math.min(capRows, rows)),
  }
}

/** Deterministic positive 31-bit integer image id for Kitty graphics (`i=<id>`). */
export function stableImageId(key: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash & 0x7fffffff || 1
}

/** Optional display constraints + multiplexer environment for image escapes (P38). */
export interface ImageEscapeOptions {
  mediaType?: string
  /** Max display columns for Kitty (`c=`) / iTerm2 (`width=`). */
  maxCols?: number
  /** Max display rows for Kitty (`r=`) / iTerm2 (`height=`). */
  maxRows?: number
  /** Explicit positive 31-bit Kitty image ID (`i=`) for targeted deletion/updates. */
  imageId?: number
  /** Pass `C=1` on Kitty so emitting the image does not advance the terminal cursor. */
  noCursorMove?: boolean
  /** Pass `preserveAspectRatio=1` on iTerm2 (defaults to true when bounded). */
  preserveAspectRatio?: boolean
  /** Environment for tmux / GNU screen DCS passthrough detection. */
  env?: Record<string, string | undefined>
}

/** True when `data`/`mediaType` can be rendered inline by `protocol`. */
export function canRenderInlineImage(
  protocol: GraphicsProtocol,
  data: Buffer,
  mediaType?: string
): boolean {
  if (protocol === "none" || data.length === 0) return false
  if (protocol === "iterm2") return true
  // Kitty `f=100` strictly expects PNG.
  if (mediaType && mediaType.toLowerCase() !== "image/png") return false
  if (data.length >= 8 && !isPngBuffer(data) && !mediaType) {
    const isJpeg = data[0] === 0xff && data[1] === 0xd8
    const isGif = data.subarray(0, 4).toString("ascii") === "GIF8"
    const isWebp = data.subarray(0, 4).toString("ascii") === "RIFF"
    if (isJpeg || isGif || isWebp) return false
  }
  return true
}

/** Wrap a terminal escape sequence for tmux / GNU screen DCS passthrough (P38). */
export function wrapGraphicsForMultiplexer(
  seq: string,
  env: Record<string, string | undefined> = {}
): string {
  return wrapForMultiplexer(seq, env)
}

function kittyBaseControls(opts: ImageEscapeOptions): string[] {
  // Always pass q=2 so Kitty/Ghostty suppress APC replies that would otherwise
  // be injected into TUI stdin as spurious keystrokes (P38).
  const parts = ["a=T", "f=100", "q=2"]
  if (opts.imageId && opts.imageId > 0) parts.push(`i=${Math.floor(opts.imageId)}`)
  if (opts.noCursorMove) parts.push("C=1")
  if (opts.maxCols && opts.maxCols > 0) parts.push(`c=${Math.floor(opts.maxCols)}`)
  if (opts.maxRows && opts.maxRows > 0) parts.push(`r=${Math.floor(opts.maxRows)}`)
  return parts
}

function kittyHeaderControls(opts: ImageEscapeOptions, more: 0 | 1): string {
  const parts = kittyBaseControls(opts)
  parts.push(`m=${more}`)
  return parts.join(",")
}

/** Delete a single Kitty graphics placement by image id (`a=d,d=i,i=<id>,q=2`). */
export function kittyDeleteImage(
  imageId: number,
  env: Record<string, string | undefined> = {}
): string {
  return wrapGraphicsForMultiplexer(`\x1b_Ga=d,d=i,i=${Math.floor(imageId)},q=2\x1b\\`, env)
}

/** Delete all Kitty graphics placements currently on screen (`a=d,d=a,q=2`). */
export function kittyDeleteAllImages(env: Record<string, string | undefined> = {}): string {
  return wrapGraphicsForMultiplexer("\x1b_Ga=d,d=a,q=2\x1b\\", env)
}

/**
 * Build a kitty graphics protocol escape sequence (single chunk).
 */
export function kittyEscape(data: Buffer, name: string, opts: ImageEscapeOptions = {}): string {
  void name
  const b64Data = data.toString("base64")
  return `\x1b_G${kittyBaseControls(opts).join(",")};${b64Data}\x1b\\`
}

/** Max base64 payload per kitty APC chunk (protocol limit). */
const KITTY_CHUNK = 4096

/**
 * Build a kitty graphics escape, chunking payloads over {@link KITTY_CHUNK} into
 * multiple APC escapes (`m=1` on every chunk but the last, `m=0`) with `q=2`
 * quiet mode and optional `c=/r=` cell bounds (P38).
 */
export function kittyEscapeChunked(data: Buffer, name = "", opts: ImageEscapeOptions = {}): string {
  void name
  const b64 = data.toString("base64")
  if (b64.length <= KITTY_CHUNK) {
    return `\x1b_G${kittyHeaderControls(opts, 0)};${b64}\x1b\\`
  }
  const parts: string[] = []
  for (let i = 0; i < b64.length; i += KITTY_CHUNK) {
    const slice = b64.slice(i, i + KITTY_CHUNK)
    const last = i + KITTY_CHUNK >= b64.length
    const controls = i === 0 ? kittyHeaderControls(opts, last ? 0 : 1) : `m=${last ? 0 : 1}`
    parts.push(`\x1b_G${controls};${slice}\x1b\\`)
  }
  return parts.join("")
}

/**
 * Build the inline-image escape for a detected protocol, or null for "none"
 * (or when Kitty receives a non-PNG payload that `f=100` cannot render, P38).
 */
export function buildImageEscape(
  protocol: GraphicsProtocol,
  data: Buffer,
  name: string,
  opts: ImageEscapeOptions = {}
): string | null {
  if (!canRenderInlineImage(protocol, data, opts.mediaType)) return null
  const maxCols = opts.maxCols ?? 60
  const maxRows = opts.maxRows ?? 20
  let seq: string | null = null
  if (protocol === "iterm2") {
    seq = iterm2Escape(data, name, {
      width: String(Math.floor(maxCols)),
      height: String(Math.floor(maxRows)),
      preserveAspectRatio: opts.preserveAspectRatio ?? true,
    })
  } else if (protocol === "kitty") {
    seq = kittyEscapeChunked(data, name, {
      ...opts,
      maxCols,
      maxRows,
    })
  }
  if (!seq) return null
  return opts.env ? wrapGraphicsForMultiplexer(seq, opts.env) : seq
}

/** Pre-computed display metadata for one extracted image, shared by `<Static>`
 * (`CellView`) and fullscreen (`cell-terminal-block`) renderers. */
export interface InlineImageDescription {
  buffer: Buffer
  dims: ImageDimensions | null
  inline: boolean
  cols: number
  rows: number
  /** Compact caption row shown above an inline image (e.g. `🖼 image (image/png, 1.2 KB, 120×60)`). */
  caption: string
  /** Fallback text row shown when inline rendering is unavailable on this terminal/format. */
  fallbackLine: string
}

export function describeInlineImage(
  img: ExtractedImage,
  protocol: GraphicsProtocol,
  opts: { maxCols: number; maxRows?: number }
): InlineImageDescription {
  const buffer = Buffer.from(img.data, "base64")
  const dims = readImageDimensions(buffer)
  const dimText = dims ? `, ${dims.width}×${dims.height}` : ""
  const inline = canRenderInlineImage(protocol, buffer, img.mediaType)
  const { cols, rows } = computeImageCellSize(dims, {
    maxCols: opts.maxCols,
    maxRows: opts.maxRows ?? 16,
  })
  const caption = `🖼 image (${img.mediaType}, ${formatBytes(img.bytes)}${dimText})`
  const hint =
    protocol === "kitty"
      ? " — Kitty inline display supports PNG"
      : " — inline display needs iTerm2/kitty/WezTerm"
  return {
    buffer,
    dims,
    inline,
    cols,
    rows,
    caption,
    fallbackLine: `${caption}${hint}`,
  }
}

/**
 * Build a cursor-saved, absolutely-positioned inline image escape sequence for
 * post-frame alternate-screen rendering (outside Ink's `<Text>` sanitizer).
 * `row` and `col` are 1-based terminal coordinates.
 */
export function buildPositionedImageEscape(
  protocol: GraphicsProtocol,
  data: Buffer,
  name: string,
  opts: ImageEscapeOptions & { row: number; col: number }
): string | null {
  const seq = buildImageEscape(protocol, data, name, {
    ...opts,
    ...(protocol === "kitty" ? { noCursorMove: opts.noCursorMove ?? true } : {}),
  })
  if (!seq) return null
  const r = Math.max(1, Math.floor(opts.row))
  const c = Math.max(1, Math.floor(opts.col))
  return `${SAVE_CURSOR}\x1b[${r};${c}H${seq}${RESTORE_CURSOR}`
}
