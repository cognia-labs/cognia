/** @jest-environment jsdom */
import {
  ICON_SIZE,
  ICON_TILE_COLORS,
  MAX_ICON_UPLOAD_BYTES,
  defaultIcon,
  firstGlyph,
  iconFromUpload,
  isValidIcon,
  renderIconPng,
  tileColorFor,
} from "./icon"

describe("tile icons", () => {
  it("takes the first grapheme, upper-cased", () => {
    expect(firstGlyph("  todo list")).toBe("T")
    expect(firstGlyph("étoile")).toBe("É")
    expect(firstGlyph("👍🏽 thumbs")).toBe("👍🏽")
    expect(firstGlyph("待办")).toBe("待")
    expect(firstGlyph("   ")).toBe("A")
  })

  it("picks a stable palette colour per seed", () => {
    expect(tileColorFor("a1")).toBe(tileColorFor("a1"))
    expect(ICON_TILE_COLORS).toContain(tileColorFor("anything"))
    expect(defaultIcon("todos", "a1")).toEqual({
      kind: "tile",
      glyph: "T",
      background: tileColorFor("a1"),
    })
  })

  it("accepts only one glyph on a hex colour, or a PNG data URL", () => {
    expect(isValidIcon({ kind: "tile", glyph: "👍🏽", background: "#AABBCC" })).toBe(true)
    expect(isValidIcon({ kind: "tile", glyph: "ab", background: "#aabbcc" })).toBe(false)
    expect(isValidIcon({ kind: "tile", glyph: "a", background: "red" })).toBe(false)
    expect(isValidIcon({ kind: "image", dataUrl: "data:image/png;base64,AAAA" })).toBe(true)
    expect(isValidIcon({ kind: "image", dataUrl: "https://example.com/x.png" })).toBe(false)
    expect(isValidIcon(null)).toBe(false)
    expect(isValidIcon({ kind: "svg" })).toBe(false)
  })
})

describe("rendering", () => {
  const calls: string[] = []
  const ctx = {
    beginPath: () => calls.push("beginPath"),
    roundRect: (...args: number[]) => calls.push(`roundRect:${args.join(",")}`),
    closePath: () => undefined,
    fill: () => calls.push("fill"),
    fillText: (text: string) => calls.push(`fillText:${text}`),
    save: () => undefined,
    clip: () => calls.push("clip"),
    drawImage: () => calls.push("drawImage"),
    restore: () => undefined,
  }
  let getContext: jest.SpyInstance
  let toBlob: jest.SpyInstance

  beforeEach(() => {
    calls.length = 0
    getContext = jest
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(ctx as unknown as ReturnType<HTMLCanvasElement["getContext"]>)
    toBlob = jest
      .spyOn(HTMLCanvasElement.prototype, "toBlob")
      // jsdom's Blob has no arrayBuffer().
      .mockImplementation((callback) =>
        callback({ arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer } as Blob)
      )
  })
  afterEach(() => {
    getContext.mockRestore()
    toBlob.mockRestore()
  })

  it("draws a tile inside the icon grid and returns the PNG bytes", async () => {
    const png = await renderIconPng({ kind: "tile", glyph: "T", background: "#336699" })
    expect(Array.from(png)).toEqual([137, 80, 78, 71])
    expect(calls).toEqual([
      "beginPath",
      `roundRect:100,100,${ICON_SIZE - 200},${ICON_SIZE - 200},185`,
      "fill",
      "fillText:T",
    ])
  })

  it("clips an uploaded image to the grid", async () => {
    const OriginalImage = window.Image
    class LoadingImage {
      width = 400
      height = 200
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    window.Image = LoadingImage as unknown as typeof Image
    try {
      await renderIconPng({ kind: "image", dataUrl: "data:image/png;base64,AAAA" })
      expect(calls).toEqual([
        "beginPath",
        `roundRect:100,100,${ICON_SIZE - 200},${ICON_SIZE - 200},185`,
        "clip",
        "drawImage",
      ])
    } finally {
      window.Image = OriginalImage
    }
  })

  it("refuses an upload too large to decode", async () => {
    const big = new Blob([new Uint8Array(MAX_ICON_UPLOAD_BYTES + 1)])
    await expect(iconFromUpload(big)).rejects.toThrow("icon_too_large")
  })
})
