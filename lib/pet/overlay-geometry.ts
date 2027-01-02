// Pure geometry for the pet figure window. Single source of truth for the
// window-chrome margins that every open and resize path must agree on: the
// main-window runtime, the settings size slider and the native window code
// (which takes the headroom as `topInset`, so the figure itself, not the
// window, is what reaches the screen edge).

import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  type PetDesktopOverlaySettings,
} from "@cognia/plugin-contract/types/pet/index"

/** Extra width around the figure's box: room for a fall's tilt and splay. */
export const OVERLAY_CHROME_W = 96

/** Extra height over the figure's box: room above its head (the sleep Zzz). */
export const OVERLAY_CHROME_H = 160

/** Logical overlay window size for a given pet render-box size. */
export function overlayWindowSize(petSize = DEFAULT_PET_DESKTOP_OVERLAY.size): {
  width: number
  height: number
} {
  return { width: petSize + OVERLAY_CHROME_W, height: petSize + OVERLAY_CHROME_H }
}

export function overlayWindowOptions(desktop: PetDesktopOverlaySettings) {
  return {
    ...overlayWindowSize(desktop.size),
    x: desktop.position?.x,
    y: desktop.position?.y,
    positionSpace: desktop.position?.space,
    clickThrough: desktop.clickThrough ?? DEFAULT_PET_DESKTOP_OVERLAY.clickThrough,
    showOverFullscreen: Boolean(desktop.showOverFullscreen),
  }
}

/**
 * Pick the factor that converts this webview's CSS pixels to the desktop units
 * every pet window coordinate is in (points on macOS, physical pixels
 * elsewhere): the work area's reported `scaleFactor` when known; else 1 where
 * desktop units are points (a CSS px IS a point there, on every display);
 * else the webview's `devicePixelRatio` (the pet windows apply no page zoom,
 * so it matches the monitor's factor); else 1. Pointer `screenX`/`screenY`
 * deltas are CSS pixels; adding them unconverted moved the pet half as far as
 * the cursor on a 2x Windows display, and multiplying them by the pixel ratio
 * on macOS moved it twice as far.
 */
export function resolveCssToDesktopScale(
  contentScale: number | null | undefined,
  devicePixelRatio: number | null | undefined,
  desktopUnitsArePoints: boolean
): number {
  if (typeof contentScale === "number" && Number.isFinite(contentScale) && contentScale > 0) {
    return contentScale
  }
  if (desktopUnitsArePoints) return 1
  if (
    typeof devicePixelRatio === "number" &&
    Number.isFinite(devicePixelRatio) &&
    devicePixelRatio > 0
  ) {
    return devicePixelRatio
  }
  return 1
}

/**
 * Work-area rectangle of one monitor (taskbar excluded), in desktop units —
 * the same unit `pet_window_set_position` consumes. Reported by the Rust
 * `pet_window_get_work_area` command.
 */
export interface WorkAreaRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Window-top Y that rests the window bottom on the work-area bottom (the pet
 * is bottom-anchored inside the overlay, so its feet land on the taskbar
 * edge). Desktop units.
 */
export function resolveGroundTop(workArea: WorkAreaRect, windowHeight: number): number {
  return workArea.y + workArea.height - windowHeight
}

/** Horizontal window-position bounds that keep the window fully on-monitor. */
export function onScreenBoundsX(
  workArea: WorkAreaRect,
  windowWidth: number
): { minX: number; maxX: number } {
  const minX = workArea.x
  return { minX, maxX: Math.max(minX, workArea.x + workArea.width - windowWidth) }
}

export function overlayWindowBounds(workArea: WorkAreaRect, petSize: number, scale: number) {
  const size = overlayWindowSize(petSize)
  const minY = workArea.y - OVERLAY_CHROME_H * scale
  return {
    ...onScreenBoundsX(workArea, size.width * scale),
    minY,
    maxY: Math.max(minY, resolveGroundTop(workArea, size.height * scale)),
  }
}

/** One pointer-position sample captured while dragging (desktop units). */
export interface PointerSample {
  x: number
  y: number
  tMs: number
}

/** Samples older than this (relative to the newest) are ignored. */
export const VELOCITY_WINDOW_MS = 140

/** Release-speed ceiling in px/s — keeps a wild fling from teleporting. */
export const MAX_RELEASE_SPEED = 3200

/**
 * Releases slower than this are a placement, not a throw — the pet stays
 * where the user parked it instead of tumbling to the ground.
 */
export const MIN_THROW_SPEED = 700

/**
 * Release velocity (px/s) from the recent drag samples: newest minus the
 * oldest sample inside the window, over their time span. Fewer than two
 * usable samples (or a degenerate time span) means no throw.
 */
export function releaseVelocityFromSamples(samples: PointerSample[]): { vx: number; vy: number } {
  if (samples.length < 2) return { vx: 0, vy: 0 }
  const last = samples[samples.length - 1]
  const windowed = samples.filter((s) => last.tMs - s.tMs <= VELOCITY_WINDOW_MS)
  if (windowed.length < 2) return { vx: 0, vy: 0 }
  const first = windowed[0]
  const dtSec = (last.tMs - first.tMs) / 1000
  if (dtSec <= 0) return { vx: 0, vy: 0 }
  let vx = (last.x - first.x) / dtSec
  let vy = (last.y - first.y) / dtSec
  const speed = Math.hypot(vx, vy)
  if (speed > MAX_RELEASE_SPEED) {
    const k = MAX_RELEASE_SPEED / speed
    vx *= k
    vy *= k
  }
  return { vx, vy }
}
