/**
 * An Artifact App's icon (ADR-0261 §6): a tile drawn from one glyph on a
 * colour, or an image the person uploaded, rendered here to the PNG the host
 * turns into `.icns` (macOS) or `.ico` (Windows). Rendering happens in the
 * main window, which has the system's emoji font; the host only packages
 * bytes.
 */
import type { ArtifactAppIcon } from "@/types/artifact-app/install"

/** The tile colours a new app picks from. */
export const ICON_TILE_COLORS = [
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#dc2626",
  "#ea580c",
  "#ca8a04",
  "#16a34a",
  "#0d9488",
  "#0891b2",
  "#475569",
] as const

/** The side of the rendered PNG. */
export const ICON_SIZE = 1024

/** Uploads larger than this are refused before they are decoded. */
export const MAX_ICON_UPLOAD_BYTES = 2 * 1024 * 1024

/** The first grapheme of `text`, upper-cased when it is a letter. */
export function firstGlyph(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return "A"
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })
  const first = segmenter.segment(trimmed)[Symbol.iterator]().next().value?.segment ?? trimmed[0]
  return first.toLocaleUpperCase()
}

/** A stable colour for `seed`. */
export function tileColorFor(seed: string): string {
  let hash = 0
  for (const char of seed) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return ICON_TILE_COLORS[hash % ICON_TILE_COLORS.length]
}

/** The icon a new app starts with. */
export function defaultIcon(title: string, artifactId: string): ArtifactAppIcon {
  return { kind: "tile", glyph: firstGlyph(title), background: tileColorFor(artifactId) }
}

export function isValidIcon(icon: unknown): icon is ArtifactAppIcon {
  if (!icon || typeof icon !== "object") return false
  const value = icon as Record<string, unknown>
  if (value.kind === "tile") {
    return (
      typeof value.glyph === "string" &&
      [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value.glyph)]
        .length === 1 &&
      typeof value.background === "string" &&
      /^#[0-9a-f]{6}$/i.test(value.background)
    )
  }
  if (value.kind === "image") {
    return typeof value.dataUrl === "string" && value.dataUrl.startsWith("data:image/png;base64,")
  }
  return false
}

/** The macOS icon grid: the artwork sits in 824 of 1024 with rounded corners. */
const ARTWORK_INSET = 100
const CORNER_RADIUS = 185

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  ctx.beginPath()
  ctx.roundRect(x, y, size, size, CORNER_RADIUS)
  ctx.closePath()
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error("icon image could not be decoded"))
    image.src = dataUrl
  })
}

async function canvasToPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
  if (!blob) throw new Error("icon could not be encoded")
  return new Uint8Array(await blob.arrayBuffer())
}

/** Draw `icon` as a `ICON_SIZE`² PNG. */
export async function renderIconPng(icon: ArtifactAppIcon): Promise<Uint8Array> {
  const canvas = document.createElement("canvas")
  canvas.width = ICON_SIZE
  canvas.height = ICON_SIZE
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("no 2d canvas")
  const size = ICON_SIZE - ARTWORK_INSET * 2
  roundedRect(ctx, ARTWORK_INSET, ARTWORK_INSET, size)
  if (icon.kind === "tile") {
    ctx.fillStyle = icon.background
    ctx.fill()
    ctx.fillStyle = "#ffffff"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.font = `600 ${Math.round(size * 0.55)}px -apple-system, "Segoe UI", "Apple Color Emoji", "Segoe UI Emoji", sans-serif`
    ctx.fillText(icon.glyph, ICON_SIZE / 2, ICON_SIZE / 2 + size * 0.03)
  } else {
    const image = await loadImage(icon.dataUrl)
    ctx.save()
    ctx.clip()
    const scale = Math.max(size / image.width, size / image.height)
    const width = image.width * scale
    const height = image.height * scale
    ctx.drawImage(image, (ICON_SIZE - width) / 2, (ICON_SIZE - height) / 2, width, height)
    ctx.restore()
  }
  return canvasToPng(canvas)
}

/**
 * Turn an uploaded image file into the PNG data URL an `image` icon stores:
 * square-cropped and scaled to at most `ICON_SIZE`.
 */
export async function iconFromUpload(file: Blob): Promise<ArtifactAppIcon> {
  if (file.size > MAX_ICON_UPLOAD_BYTES) throw new Error("icon_too_large")
  const url = URL.createObjectURL(file)
  try {
    const image = await loadImage(url)
    const side = Math.min(image.width, image.height)
    const target = Math.min(side, ICON_SIZE)
    const canvas = document.createElement("canvas")
    canvas.width = target
    canvas.height = target
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("no 2d canvas")
    ctx.drawImage(
      image,
      (image.width - side) / 2,
      (image.height - side) / 2,
      side,
      side,
      0,
      0,
      target,
      target
    )
    return { kind: "image", dataUrl: canvas.toDataURL("image/png") }
  } finally {
    URL.revokeObjectURL(url)
  }
}
