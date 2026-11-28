/**
 * The region picker's calibration card and the check that reads it back
 * (region picker plan §7 A2/A5, §8 P0).
 *
 * `pnpm smoke:region-picker:fixture` opens a hand-test page that shows this
 * card at the display's physical resolution, one card pixel per screen pixel.
 * Capture the card with the picker. In a development build the delivery
 * (`lib/chat/desktop-region-delivery.ts`) runs {@link checkFixtureCapture} on
 * the image and logs and shows the result.
 *
 * - **Exact parts.** The card's black, white and neutral parts must come back
 *   exactly. A capture taken at the wrong scale, resampled, shifted by part of
 *   a pixel, or with the overlay's dimming or highlight in it does not.
 * - **Colored swatches.** They pass through the display's color management, so
 *   their drift is reported but not judged.
 * - **Ordinary captures.** Images without the card get no report.
 *
 * This file has no imports: the fixture script loads it with Node's type
 * stripping and renders the page's card from {@link renderFixtureCard}, so the
 * page and the check cannot drift apart. Keep it to erasable TypeScript.
 */

/** Card geometry, in physical pixels. */
export const FIXTURE_CARD = {
  // Divisible by 15 so the card's CSS size is exact at the common scale
  // factors (100 %, 125 %, 150 %, 200 %, 250 %, 300 %).
  width: 150,
  height: 120,
  /**
   * A bar pattern no ordinary screen content repeats: alternating black and
   * white bars, starting and ending with black, `bars[i] × unit` pixels wide.
   * Finding it gives both where the card is and the capture's scale.
   */
  barcode: { x: 8, y: 8, unit: 4, height: 16, bars: [3, 1, 1, 2, 1, 1, 3, 1, 2, 1, 1, 2, 3] },
  /** One-pixel black and white checkerboard; black where `(x + y)` is even. */
  checker: { x: 8, y: 32, size: 64 },
  /** Stacked swatches, `height` pixels each. */
  swatches: { x: 80, y: 32, width: 62, height: 16 },
} as const

type Rgb = readonly [number, number, number]

const BLACK: Rgb = [0, 0, 0]
const WHITE: Rgb = [255, 255, 255]

/** Swatches, top to bottom. */
const SWATCHES: ReadonlyArray<{ part: "black" | "gray" | "color"; rgb: Rgb }> = [
  { part: "black", rgb: BLACK },
  { part: "gray", rgb: [128, 128, 128] },
  { part: "color", rgb: [255, 0, 0] },
  { part: "color", rgb: [0, 255, 0] },
  { part: "color", rgb: [0, 0, 255] },
]

/**
 * What each card pixel belongs to:
 * - **exact:** `border`, `background`, `barcode`, `checker` and `black`.
 * - **neutral:** `gray` must stay neutral; its level may shift with the
 *   display profile.
 * - **reported only:** `color`.
 */
export type FixturePart =
  "border" | "background" | "barcode" | "checker" | "black" | "gray" | "color"

/** An RGBA image, row-major, four bytes per pixel. */
export interface FixtureImage {
  width: number
  height: number
  data: Uint8ClampedArray | Uint8Array
}

/** Card pixels that should have come back exactly (or neutral) and did not. */
export interface FixtureMismatches {
  border: number
  background: number
  barcode: number
  checker: number
  black: number
  gray: number
}

export type FixtureSide = "top" | "right" | "bottom" | "left"

/**
 * - `pass`: the whole card is in the image and every exact pixel matches.
 * - `fail`: a visible exact pixel differs (resampled, shifted, masked).
 * - `scaled`: the card came back at another scale; nothing else is judged.
 * - `clipped`: what is visible matches, but the selection cut the card.
 */
export type FixtureVerdict = "pass" | "fail" | "scaled" | "clipped"

export interface FixtureReport {
  verdict: FixtureVerdict
  /** Image pixels per card pixel: 1 when the capture kept the display's resolution. */
  scale: number
  /** The card's top-left corner in the image (negative when cut off). */
  cardX: number
  cardY: number
  /** `null` when the scale is off and pixel comparison means nothing. */
  mismatches: FixtureMismatches | null
  /** Largest channel difference on the colored swatches; `null` if none was visible. */
  colorDrift: number | null
  /** Sides of the card outside the image. */
  clippedSides: FixtureSide[]
}

/** Above this many pixels the image is not decoded for a check. */
export const MAX_CHECKED_PIXELS = 4096 * 4096

const SCALE_TOLERANCE = 0.02
/** Neutral: the channels of a gray pixel stay this close to each other. */
const NEUTRAL_SPREAD = 2

const BAR_UNITS = FIXTURE_CARD.barcode.bars.reduce((sum, bar) => sum + bar, 0)
const BARCODE_WIDTH = BAR_UNITS * FIXTURE_CARD.barcode.unit

/** The card's pixel at `(x, y)`: its part and its sRGB color. */
export function fixtureCardPixel(x: number, y: number): { part: FixturePart; rgb: Rgb } {
  const { width, height, barcode, checker, swatches } = FIXTURE_CARD
  if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
    return { part: "border", rgb: BLACK }
  }
  if (
    x >= barcode.x &&
    x < barcode.x + BARCODE_WIDTH &&
    y >= barcode.y &&
    y < barcode.y + barcode.height
  ) {
    let edge = barcode.x
    for (let index = 0; index < barcode.bars.length; index += 1) {
      edge += barcode.bars[index] * barcode.unit
      if (x < edge) return { part: "barcode", rgb: index % 2 === 0 ? BLACK : WHITE }
    }
  }
  if (
    x >= checker.x &&
    x < checker.x + checker.size &&
    y >= checker.y &&
    y < checker.y + checker.size
  ) {
    const dark = (x - checker.x + (y - checker.y)) % 2 === 0
    return { part: "checker", rgb: dark ? BLACK : WHITE }
  }
  if (x >= swatches.x && x < swatches.x + swatches.width && y >= swatches.y) {
    const swatch = SWATCHES[Math.floor((y - swatches.y) / swatches.height)]
    if (swatch) return swatch
  }
  return { part: "background", rgb: WHITE }
}

/** The card as RGBA pixels, exactly what the fixture page puts on screen. */
export function renderFixtureCard(): FixtureImage {
  const { width, height } = FIXTURE_CARD
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = fixtureCardPixel(x, y).rgb
      const offset = (y * width + x) * 4
      data[offset] = r
      data[offset + 1] = g
      data[offset + 2] = b
      data[offset + 3] = 255
    }
  }
  return { width, height, data }
}

interface Run {
  dark: boolean
  start: number
  length: number
}

function rowRuns(image: FixtureImage, y: number): Run[] {
  const runs: Run[] = []
  const { data, width } = image
  let current: Run | null = null
  for (let x = 0; x < width; x += 1) {
    const offset = (y * width + x) * 4
    const dark = data[offset] + data[offset + 1] + data[offset + 2] < 384
    if (current && current.dark === dark) {
      current.length += 1
    } else {
      current = { dark, start: x, length: 1 }
      runs.push(current)
    }
  }
  return runs
}

/** The first image row (from the top) holding the bar pattern, at any scale. */
export function findFixtureBarcode(
  image: FixtureImage
): { x: number; y: number; unit: number } | null {
  const bars = FIXTURE_CARD.barcode.bars
  for (let y = 0; y < image.height; y += 1) {
    const runs = rowRuns(image, y)
    for (let first = 0; first + bars.length <= runs.length; first += 1) {
      if (!runs[first].dark) continue
      let total = 0
      for (let index = 0; index < bars.length; index += 1) total += runs[first + index].length
      const unit = total / BAR_UNITS
      if (unit < 1) continue
      // A resampled edge blurs into the next bar by about a pixel each side.
      const slack = Math.max(1, unit / 3)
      let matches = true
      for (let index = 0; index < bars.length && matches; index += 1) {
        matches = Math.abs(runs[first + index].length - bars[index] * unit) <= slack
      }
      if (matches) return { x: runs[first].start, y, unit }
    }
  }
  return null
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Read the card back out of a captured image. `null` when the image does not
 * show the card's bar pattern, which is every ordinary capture.
 */
export function checkFixtureCapture(image: FixtureImage): FixtureReport | null {
  const barcode = findFixtureBarcode(image)
  if (!barcode) return null
  const { width, height } = FIXTURE_CARD
  const scale = round2(barcode.unit / FIXTURE_CARD.barcode.unit)
  const cardX = Math.round(barcode.x - FIXTURE_CARD.barcode.x * scale)
  const cardY = Math.round(barcode.y - FIXTURE_CARD.barcode.y * scale)
  const clippedSides: FixtureSide[] = []
  if (cardY < 0) clippedSides.push("top")
  if (cardX + Math.round(width * scale) > image.width) clippedSides.push("right")
  if (cardY + Math.round(height * scale) > image.height) clippedSides.push("bottom")
  if (cardX < 0) clippedSides.push("left")

  if (Math.abs(scale - 1) > SCALE_TOLERANCE) {
    return {
      verdict: "scaled",
      scale,
      cardX,
      cardY,
      mismatches: null,
      colorDrift: null,
      clippedSides,
    }
  }

  const mismatches: FixtureMismatches = {
    border: 0,
    background: 0,
    barcode: 0,
    checker: 0,
    black: 0,
    gray: 0,
  }
  let colorDrift: number | null = null
  for (let y = Math.max(0, -cardY); y < height && cardY + y < image.height; y += 1) {
    for (let x = Math.max(0, -cardX); x < width && cardX + x < image.width; x += 1) {
      const offset = ((cardY + y) * image.width + cardX + x) * 4
      const r = image.data[offset]
      const g = image.data[offset + 1]
      const b = image.data[offset + 2]
      const expected = fixtureCardPixel(x, y)
      switch (expected.part) {
        case "color": {
          const drift = Math.max(
            Math.abs(r - expected.rgb[0]),
            Math.abs(g - expected.rgb[1]),
            Math.abs(b - expected.rgb[2])
          )
          colorDrift = Math.max(colorDrift ?? 0, drift)
          break
        }
        case "gray":
          if (Math.max(r, g, b) - Math.min(r, g, b) > NEUTRAL_SPREAD) mismatches.gray += 1
          break
        default:
          if (r !== expected.rgb[0] || g !== expected.rgb[1] || b !== expected.rgb[2]) {
            mismatches[expected.part] += 1
          }
      }
    }
  }
  const failed = Object.values(mismatches).some((count) => count > 0)
  return {
    verdict: failed ? "fail" : clippedSides.length > 0 ? "clipped" : "pass",
    scale,
    cardX,
    cardY,
    mismatches,
    colorDrift,
    clippedSides,
  }
}

/** Mismatched exact pixels, summed over the parts. */
export function fixtureMismatchTotal(report: FixtureReport): number {
  return report.mismatches ? Object.values(report.mismatches).reduce((sum, n) => sum + n, 0) : 0
}

/**
 * Decode a captured PNG or JPEG without color conversion and check it. `null`
 * for an image too large to decode for a check, or one without the card.
 * Browser only (`createImageBitmap`, `OffscreenCanvas`).
 */
export async function checkFixtureCaptureBytes(
  bytes: ArrayBuffer,
  mime: string
): Promise<FixtureReport | null> {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  })
  try {
    if (bitmap.width * bitmap.height > MAX_CHECKED_PIXELS) return null
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (!context) return null
    context.drawImage(bitmap, 0, 0)
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
    return checkFixtureCapture({ width: bitmap.width, height: bitmap.height, data })
  } finally {
    bitmap.close()
  }
}
