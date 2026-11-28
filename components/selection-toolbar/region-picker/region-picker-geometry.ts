/**
 * Geometry for the region picker's overlay, in the overlay's CSS pixels
 * (display-local, origin at the display's top-left).
 *
 * Kept apart from `lib/images/geometry.ts` on purpose: that module works in a
 * decoded image's integer source pixels and rounds as it goes, while the
 * overlay keeps fractional CSS coordinates and leaves the one rounding step to
 * the host (`region_pick::geometry::css_rect_to_pixels`), so the preview, the
 * crop and the returned rect are all derived from the same numbers.
 */

import type {
  CssPoint,
  CssRect,
  RegionPickerDisplay,
  RegionPickerWindowView,
} from "@/lib/tauri/region-picker"

/** How far the pointer travels after a press before it is a drag, not a click. */
export const DRAG_THRESHOLD_CSS = 4

/**
 * The smallest selection, per side. Mirrors
 * `region_pick::geometry::MIN_SELECTION_CSS`, which refuses anything smaller
 * as `selectionTooSmall`.
 */
export const MIN_SELECTION_CSS = 4

export interface Size {
  width: number
  height: number
}

export type ResizeHandle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw"

export const RESIZE_HANDLES: readonly ResizeHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"]

export function clampPoint(point: CssPoint, bounds: Size): CssPoint {
  return {
    x: Math.min(Math.max(point.x, 0), bounds.width),
    y: Math.min(Math.max(point.y, 0), bounds.height),
  }
}

/** The rectangle spanned by two corners, in either order. */
export function rectFromPoints(a: CssPoint, b: CssPoint): CssRect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) }
}

/** Left and top edges inclusive, right and bottom exclusive. */
export function containsPoint(rect: CssRect, point: CssPoint): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x < rect.x + rect.width &&
    point.y < rect.y + rect.height
  )
}

export function exceedsDragThreshold(origin: CssPoint, point: CssPoint): boolean {
  return Math.hypot(point.x - origin.x, point.y - origin.y) >= DRAG_THRESHOLD_CSS
}

export function isSelectableRect(rect: CssRect): boolean {
  return rect.width >= MIN_SELECTION_CSS && rect.height >= MIN_SELECTION_CSS
}

export function sameRect(a: CssRect, b: CssRect, epsilon = 0.5): boolean {
  return (
    Math.abs(a.x - b.x) <= epsilon &&
    Math.abs(a.y - b.y) <= epsilon &&
    Math.abs(a.width - b.width) <= epsilon &&
    Math.abs(a.height - b.height) <= epsilon
  )
}

/**
 * The window a click at `point` would snap to, from the list frozen with the
 * display (front-most first). The front-most window under the point decides:
 * one that is not selectable (Cognia's own) hides whatever is behind it rather
 * than letting the snap fall through — the same rule as the host's
 * `window_at(..).filter(selectable)`, so the instant local highlight and the
 * host's answer agree.
 */
export function windowAt(
  windows: readonly RegionPickerWindowView[],
  point: CssPoint
): RegionPickerWindowView | null {
  const front = windows.find((window) => containsPoint(window.rect, point))
  return front?.selectable ? front : null
}

/** Move `rect` by a delta, keeping it inside `bounds`. */
export function moveRect(rect: CssRect, dx: number, dy: number, bounds: Size): CssRect {
  const x = Math.min(Math.max(rect.x + dx, 0), Math.max(bounds.width - rect.width, 0))
  const y = Math.min(Math.max(rect.y + dy, 0), Math.max(bounds.height - rect.height, 0))
  return { x, y, width: rect.width, height: rect.height }
}

/**
 * Drag one handle of `rect` by a delta. The edges the handle names move; the
 * others stay put. Dragging an edge past its opposite flips the rectangle
 * rather than collapsing it, and every edge stays inside `bounds`.
 */
export function resizeRect(
  rect: CssRect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  bounds: Size
): CssRect {
  let left = rect.x
  let top = rect.y
  let right = rect.x + rect.width
  let bottom = rect.y + rect.height
  if (handle.includes("w")) left += dx
  if (handle.includes("e")) right += dx
  if (handle.includes("n")) top += dy
  if (handle.includes("s")) bottom += dy
  const a = clampPoint({ x: left, y: top }, bounds)
  const b = clampPoint({ x: right, y: bottom }, bounds)
  return rectFromPoints(a, b)
}

/** Where a handle's grip sits, for drawing and hit-testing it. */
export function handlePoint(rect: CssRect, handle: ResizeHandle): CssPoint {
  const x = handle.includes("w")
    ? rect.x
    : handle.includes("e")
      ? rect.x + rect.width
      : rect.x + rect.width / 2
  const y = handle.includes("n")
    ? rect.y
    : handle.includes("s")
      ? rect.y + rect.height
      : rect.y + rect.height / 2
  return { x, y }
}

export const HANDLE_CURSORS: Record<ResizeHandle, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
}

/**
 * The selection's size in frame pixels, rounded the way the host crops it:
 * the top-left corner floors and the bottom-right ceils, both clipped to the
 * frame. What the size label shows is exactly what lands in the draft.
 */
export function pixelSize(rect: CssRect, display: RegionPickerDisplay): Size {
  const sx = display.pixelWidth / display.cssWidth
  const sy = display.pixelHeight / display.cssHeight
  const left = Math.max(0, Math.floor(rect.x * sx))
  const top = Math.max(0, Math.floor(rect.y * sy))
  const right = Math.min(display.pixelWidth, Math.ceil((rect.x + rect.width) * sx))
  const bottom = Math.min(display.pixelHeight, Math.ceil((rect.y + rect.height) * sy))
  return { width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

/**
 * Where the confirmation toolbar goes: under the selection when it fits,
 * above it otherwise, and inside its bottom edge when the selection fills the
 * display. Always fully on screen.
 */
export function toolbarPosition(
  rect: CssRect,
  viewport: Size,
  toolbar: Size,
  gap = 8
): CssPoint {
  const below = rect.y + rect.height + gap
  const above = rect.y - gap - toolbar.height
  let y: number
  if (below + toolbar.height <= viewport.height) y = below
  else if (above >= 0) y = above
  else y = rect.y + rect.height - gap - toolbar.height
  const right = rect.x + rect.width
  const x = right - toolbar.width
  return {
    x: Math.min(Math.max(x, gap), Math.max(viewport.width - toolbar.width - gap, gap)),
    y: Math.min(Math.max(y, gap), Math.max(viewport.height - toolbar.height - gap, gap)),
  }
}
