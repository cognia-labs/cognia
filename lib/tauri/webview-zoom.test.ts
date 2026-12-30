/**
 * @jest-environment jsdom
 */

const isTauriMock = jest.fn()
jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauriMock() }))

const setZoom = jest.fn().mockResolvedValue(undefined)
jest.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setZoom }),
}))

import {
  applyZoom,
  clampZoom,
  DEFAULT_ZOOM,
  formatZoomPercent,
  MAX_ZOOM,
  MIN_ZOOM,
} from "./webview-zoom"

beforeEach(() => {
  isTauriMock.mockReset()
  setZoom.mockReset().mockResolvedValue(undefined)
  document.documentElement.style.zoom = ""
})

describe("clampZoom", () => {
  test("clamps to MIN_ZOOM", () => {
    expect(clampZoom(-1)).toBe(MIN_ZOOM)
    // ensure MIN_ZOOM is reachable as a literal value
    expect(MIN_ZOOM).toBe(0.5)
  })
  test("clamps to MAX_ZOOM", () => {
    expect(clampZoom(99)).toBe(MAX_ZOOM)
    expect(MAX_ZOOM).toBe(2.0)
  })
  test("returns DEFAULT_ZOOM for non-finite", () => {
    expect(clampZoom(Number.NaN)).toBe(DEFAULT_ZOOM)
    // Infinity is also non-finite — we treat it as DEFAULT_ZOOM (not MAX_ZOOM)
    // so a corrupted persisted value rounds to the safest baseline.
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(DEFAULT_ZOOM)
  })
  test("rounds to 0.05 to avoid float drift", () => {
    expect(clampZoom(1.000000001)).toBe(1.0)
    expect(clampZoom(1.234)).toBe(1.25)
  })
})

describe("applyZoom (Tauri)", () => {
  test("calls webview setZoom with clamped value and returns it", async () => {
    isTauriMock.mockReturnValue(true)
    const result = await applyZoom(1.7)
    expect(setZoom).toHaveBeenCalledWith(1.7)
    expect(result).toBe(1.7)
  })

  // Resolving with the level asked for made the menu show, and save, a zoom that
  // was never on screen.
  test("rejects when the webview refuses the level", async () => {
    isTauriMock.mockReturnValue(true)
    setZoom.mockRejectedValueOnce(new Error("denied"))
    await expect(applyZoom(1.5)).rejects.toThrow("denied")
  })
})

describe("applyZoom (web fallback)", () => {
  test("writes html.style.zoom in web mode", async () => {
    isTauriMock.mockReturnValue(false)
    const result = await applyZoom(1.2)
    expect(document.documentElement.style.zoom).toBe("1.2")
    expect(result).toBe(1.2)
  })
})

describe("formatZoomPercent", () => {
  test("renders integer percent", () => {
    expect(formatZoomPercent(1)).toBe("100%")
    expect(formatZoomPercent(1.5)).toBe("150%")
    expect(formatZoomPercent(0.5)).toBe("50%")
  })
})
