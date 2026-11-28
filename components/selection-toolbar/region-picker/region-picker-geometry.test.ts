import type { RegionPickerDisplay, RegionPickerWindowView } from "@/lib/tauri/region-picker"

import {
  clampPoint,
  containsPoint,
  exceedsDragThreshold,
  handlePoint,
  isSelectableRect,
  MIN_SELECTION_CSS,
  moveRect,
  pixelSize,
  rectFromPoints,
  resizeRect,
  sameRect,
  toolbarPosition,
  windowAt,
} from "./region-picker-geometry"

const bounds = { width: 1000, height: 800 }

function win(id: string, x: number, y: number, w: number, h: number, selectable = true) {
  return {
    id,
    rect: { x, y, width: w, height: h },
    selectable,
    appName: id,
  } satisfies RegionPickerWindowView
}

describe("rectFromPoints", () => {
  it("spans two corners in any order", () => {
    expect(rectFromPoints({ x: 50, y: 60 }, { x: 10, y: 20 })).toEqual({
      x: 10,
      y: 20,
      width: 40,
      height: 40,
    })
  })
})

describe("containsPoint", () => {
  it("includes the top-left edges and excludes the bottom-right ones", () => {
    const rect = { x: 10, y: 10, width: 10, height: 10 }
    expect(containsPoint(rect, { x: 10, y: 10 })).toBe(true)
    expect(containsPoint(rect, { x: 19.9, y: 19.9 })).toBe(true)
    expect(containsPoint(rect, { x: 20, y: 15 })).toBe(false)
    expect(containsPoint(rect, { x: 15, y: 20 })).toBe(false)
  })
})

describe("drag threshold and minimum selection", () => {
  it("treats a small wobble as a click", () => {
    expect(exceedsDragThreshold({ x: 0, y: 0 }, { x: 2, y: 2 })).toBe(false)
    expect(exceedsDragThreshold({ x: 0, y: 0 }, { x: 4, y: 0 })).toBe(true)
  })

  it("matches the host's minimum selection", () => {
    expect(MIN_SELECTION_CSS).toBe(4)
    expect(isSelectableRect({ x: 0, y: 0, width: 4, height: 4 })).toBe(true)
    expect(isSelectableRect({ x: 0, y: 0, width: 3.9, height: 40 })).toBe(false)
  })
})

describe("windowAt", () => {
  it("picks the front-most window under the point", () => {
    const windows = [win("front", 100, 100, 200, 200), win("back", 0, 0, 1000, 800)]
    expect(windowAt(windows, { x: 150, y: 150 })?.id).toBe("front")
    expect(windowAt(windows, { x: 50, y: 50 })?.id).toBe("back")
    expect(windowAt(windows, { x: 999, y: 799 })?.id).toBe("back")
  })

  it("lets an unselectable window hide what is behind it instead of falling through", () => {
    const windows = [win("cognia", 100, 100, 200, 200, false), win("back", 0, 0, 1000, 800)]
    expect(windowAt(windows, { x: 150, y: 150 })).toBeNull()
    expect(windowAt(windows, { x: 50, y: 50 })?.id).toBe("back")
  })

  it("finds nothing over the bare desktop", () => {
    expect(windowAt([win("a", 0, 0, 10, 10)], { x: 500, y: 500 })).toBeNull()
  })
})

describe("moveRect", () => {
  it("moves and stays inside the display", () => {
    const rect = { x: 10, y: 10, width: 100, height: 50 }
    expect(moveRect(rect, 20, 30, bounds)).toEqual({ x: 30, y: 40, width: 100, height: 50 })
    expect(moveRect(rect, -50, -50, bounds)).toEqual({ x: 0, y: 0, width: 100, height: 50 })
    expect(moveRect(rect, 5000, 5000, bounds)).toEqual({ x: 900, y: 750, width: 100, height: 50 })
  })
})

describe("resizeRect", () => {
  const rect = { x: 100, y: 100, width: 200, height: 100 }

  it("moves only the edges a handle names", () => {
    expect(resizeRect(rect, "e", 50, 999, bounds)).toEqual({ x: 100, y: 100, width: 250, height: 100 })
    expect(resizeRect(rect, "n", 999, -20, bounds)).toEqual({ x: 100, y: 80, width: 200, height: 120 })
    expect(resizeRect(rect, "sw", -10, 10, bounds)).toEqual({ x: 90, y: 100, width: 210, height: 110 })
  })

  it("flips instead of collapsing when an edge crosses its opposite", () => {
    expect(resizeRect(rect, "w", 300, 0, bounds)).toEqual({ x: 300, y: 100, width: 100, height: 100 })
  })

  it("keeps every edge on the display", () => {
    expect(resizeRect(rect, "se", 5000, 5000, bounds)).toEqual({
      x: 100,
      y: 100,
      width: 900,
      height: 700,
    })
    expect(resizeRect(rect, "nw", -5000, -5000, bounds)).toEqual({
      x: 0,
      y: 0,
      width: 300,
      height: 200,
    })
  })
})

describe("handlePoint", () => {
  it("puts corner and edge grips where they belong", () => {
    const rect = { x: 0, y: 0, width: 100, height: 50 }
    expect(handlePoint(rect, "nw")).toEqual({ x: 0, y: 0 })
    expect(handlePoint(rect, "se")).toEqual({ x: 100, y: 50 })
    expect(handlePoint(rect, "n")).toEqual({ x: 50, y: 0 })
    expect(handlePoint(rect, "e")).toEqual({ x: 100, y: 25 })
  })
})

describe("pixelSize", () => {
  const display: RegionPickerDisplay = {
    id: "d1",
    cssWidth: 1000,
    cssHeight: 800,
    pixelWidth: 2000,
    pixelHeight: 1600,
    desktopBounds: { x: 0, y: 0, width: 1000, height: 800 },
    cssPerDesktopUnit: 1,
  }

  it("floors the top-left and ceils the bottom-right like the host crop", () => {
    expect(pixelSize({ x: 10.3, y: 10.3, width: 20, height: 20 }, display)).toEqual({
      width: 41,
      height: 41,
    })
    expect(pixelSize({ x: 10, y: 10, width: 20, height: 20 }, display)).toEqual({
      width: 40,
      height: 40,
    })
  })

  it("clips to the frame", () => {
    expect(pixelSize({ x: 990, y: 790, width: 50, height: 50 }, display)).toEqual({
      width: 20,
      height: 20,
    })
  })
})

describe("toolbarPosition", () => {
  const toolbar = { width: 300, height: 40 }

  it("sits under the selection, right-aligned, when there is room", () => {
    expect(toolbarPosition({ x: 400, y: 100, width: 200, height: 100 }, bounds, toolbar)).toEqual({
      x: 300,
      y: 208,
    })
  })

  it("goes above when the bottom is taken", () => {
    expect(toolbarPosition({ x: 400, y: 600, width: 200, height: 180 }, bounds, toolbar)).toEqual({
      x: 300,
      y: 552,
    })
  })

  it("tucks inside a selection that fills the display and stays on screen", () => {
    expect(toolbarPosition({ x: 0, y: 0, width: 1000, height: 800 }, bounds, toolbar)).toEqual({
      x: 692,
      y: 752,
    })
    expect(toolbarPosition({ x: 0, y: 100, width: 50, height: 50 }, bounds, toolbar).x).toBe(8)
  })
})

describe("small helpers", () => {
  it("clamps points and compares rects with a tolerance", () => {
    expect(clampPoint({ x: -5, y: 900 }, bounds)).toEqual({ x: 0, y: 800 })
    expect(sameRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 0.4, y: 0, width: 10, height: 10 })).toBe(
      true
    )
    expect(sameRect({ x: 0, y: 0, width: 10, height: 10 }, { x: 1, y: 0, width: 10, height: 10 })).toBe(
      false
    )
  })
})
