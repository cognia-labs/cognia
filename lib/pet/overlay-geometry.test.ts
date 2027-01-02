import {
  MAX_RELEASE_SPEED,
  MIN_THROW_SPEED,
  OVERLAY_CHROME_H,
  OVERLAY_CHROME_W,
  overlayWindowSize,
  overlayWindowBounds,
  releaseVelocityFromSamples,
  resolveCssToDesktopScale,
  resolveGroundTop,
  onScreenBoundsX,
  type WorkAreaRect,
} from "./overlay-geometry"

describe("overlayWindowSize", () => {
  it("uses the default figure size for a missing legacy measurement", () => {
    expect(overlayWindowSize()).toEqual({ width: 352, height: 416 })
  })

  it("adds the chrome margins around the pet box", () => {
    expect(overlayWindowSize(128)).toEqual({
      width: 128 + OVERLAY_CHROME_W,
      height: 128 + OVERLAY_CHROME_H,
    })
  })

  it("scales with the pet size", () => {
    const small = overlayWindowSize(96)
    const large = overlayWindowSize(256)
    expect(large.width - small.width).toBe(160)
    expect(large.height - small.height).toBe(160)
  })
})

describe("resolveCssToDesktopScale", () => {
  it("prefers the work area's reported factor", () => {
    expect(resolveCssToDesktopScale(1.5, 2, false)).toBe(1.5)
    // macOS reports 1 (points) even on a Retina display.
    expect(resolveCssToDesktopScale(1, 2, true)).toBe(1)
  })

  it("is 1 on macOS when the work area is unknown: a CSS px is a point there", () => {
    expect(resolveCssToDesktopScale(null, 2, true)).toBe(1)
    expect(resolveCssToDesktopScale(undefined, 1, true)).toBe(1)
  })

  it("falls back to devicePixelRatio elsewhere when the monitor is unknown", () => {
    expect(resolveCssToDesktopScale(null, 2, false)).toBe(2)
    expect(resolveCssToDesktopScale(undefined, 1.25, false)).toBe(1.25)
  })

  it("rejects non-positive or non-finite values and ends at 1", () => {
    expect(resolveCssToDesktopScale(0, Number.NaN, false)).toBe(1)
    expect(resolveCssToDesktopScale(-2, 0, false)).toBe(1)
    expect(resolveCssToDesktopScale(Number.POSITIVE_INFINITY, undefined, false)).toBe(1)
  })
})

const AREA: WorkAreaRect = { x: 100, y: 50, width: 1000, height: 800 }

it("constrains visible content and leaves transparent headroom outside the monitor", () => {
  expect(overlayWindowBounds(AREA, 128, 2)).toEqual({
    minX: 100,
    maxX: 652,
    minY: -270,
    maxY: 274,
  })
  expect(overlayWindowBounds(AREA, 512, 2)).toMatchObject({ minY: -270, maxY: -270 })
})

describe("resolveGroundTop", () => {
  it("rests the window bottom on the work-area bottom", () => {
    expect(resolveGroundTop(AREA, 288)).toBe(50 + 800 - 288)
  })

  it("honors a secondary monitor's work-area origin offset", () => {
    expect(resolveGroundTop({ x: -1920, y: 200, width: 1920, height: 1040 }, 288)).toBe(
      200 + 1040 - 288
    )
  })
})

describe("onScreenBoundsX", () => {
  it("keeps the window fully on the monitor", () => {
    expect(onScreenBoundsX(AREA, 288)).toEqual({ minX: 100, maxX: 100 + 1000 - 288 })
  })

  it("pins a window wider than the monitor to its left edge", () => {
    expect(onScreenBoundsX(AREA, 2000)).toEqual({ minX: 100, maxX: 100 })
  })
})

describe("releaseVelocityFromSamples", () => {
  it("returns zero for fewer than two samples", () => {
    expect(releaseVelocityFromSamples([])).toEqual({ vx: 0, vy: 0 })
    expect(releaseVelocityFromSamples([{ x: 0, y: 0, tMs: 0 }])).toEqual({ vx: 0, vy: 0 })
  })

  it("computes px/s over the recent window", () => {
    const v = releaseVelocityFromSamples([
      { x: 0, y: 0, tMs: 0 },
      { x: 50, y: -20, tMs: 100 },
    ])
    expect(v.vx).toBeCloseTo(500)
    expect(v.vy).toBeCloseTo(-200)
  })

  it("ignores samples older than the velocity window", () => {
    const v = releaseVelocityFromSamples([
      { x: 9999, y: 9999, tMs: 0 }, // stale — outside the 140ms window
      { x: 0, y: 0, tMs: 1000 },
      { x: 30, y: 0, tMs: 1100 },
    ])
    expect(v.vx).toBeCloseTo(300)
    expect(v.vy).toBeCloseTo(0)
  })

  it("returns zero when only one sample is inside the window", () => {
    const v = releaseVelocityFromSamples([
      { x: 0, y: 0, tMs: 0 },
      { x: 10, y: 10, tMs: 500 },
    ])
    expect(v).toEqual({ vx: 0, vy: 0 })
  })

  it("returns zero on a degenerate time span", () => {
    const v = releaseVelocityFromSamples([
      { x: 0, y: 0, tMs: 100 },
      { x: 50, y: 50, tMs: 100 },
    ])
    expect(v).toEqual({ vx: 0, vy: 0 })
  })

  it("keeps the throw threshold below the speed ceiling", () => {
    expect(MIN_THROW_SPEED).toBeGreaterThan(0)
    expect(MIN_THROW_SPEED).toBeLessThan(MAX_RELEASE_SPEED)
  })

  it("caps the speed while preserving direction", () => {
    const v = releaseVelocityFromSamples([
      { x: 0, y: 0, tMs: 0 },
      { x: 1000, y: 0, tMs: 50 }, // 20000 px/s raw
    ])
    expect(Math.hypot(v.vx, v.vy)).toBeCloseTo(MAX_RELEASE_SPEED)
    expect(v.vx).toBeGreaterThan(0)
    expect(v.vy).toBeCloseTo(0)
  })
})
