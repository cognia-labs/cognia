import {
  FIXTURE_CARD,
  checkFixtureCapture,
  checkFixtureCaptureBytes,
  findFixtureBarcode,
  fixtureCardPixel,
  fixtureMismatchTotal,
  renderFixtureCard,
  type FixtureImage,
} from "./region-capture-fixture-check"

/** A gray desktop with the card pasted at `(left, top)`. */
function screenWithCard(
  left: number,
  top: number,
  size = { width: 400, height: 300 },
  card: FixtureImage = renderFixtureCard()
): FixtureImage {
  const data = new Uint8ClampedArray(size.width * size.height * 4)
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = 60
    data[offset + 1] = 70
    data[offset + 2] = 80
    data[offset + 3] = 255
  }
  for (let y = 0; y < card.height; y += 1) {
    for (let x = 0; x < card.width; x += 1) {
      const tx = left + x
      const ty = top + y
      if (tx < 0 || ty < 0 || tx >= size.width || ty >= size.height) continue
      const from = (y * card.width + x) * 4
      const to = (ty * size.width + tx) * 4
      data.set(card.data.subarray(from, from + 4), to)
    }
  }
  return { ...size, data }
}

function crop(image: FixtureImage, x: number, y: number, width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let row = 0; row < height; row += 1) {
    const from = ((y + row) * image.width + x) * 4
    data.set(image.data.subarray(from, from + width * 4), row * width * 4)
  }
  return { width, height, data }
}

/** Nearest-neighbour resample, like a capture taken at another scale. */
function resample(image: FixtureImage, factor: number): FixtureImage {
  const width = Math.round(image.width * factor)
  const height = Math.round(image.height * factor)
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(image.width - 1, Math.floor(x / factor))
      const sy = Math.min(image.height - 1, Math.floor(y / factor))
      const from = (sy * image.width + sx) * 4
      data.set(image.data.subarray(from, from + 4), (y * width + x) * 4)
    }
  }
  return { width, height, data }
}

/** The overlay's dimming (black at `alpha`) drawn over every pixel. */
function dim(image: FixtureImage, alpha: number): FixtureImage {
  const data = Uint8ClampedArray.from(image.data)
  for (let offset = 0; offset < data.length; offset += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      data[offset + channel] = Math.round(data[offset + channel] * (1 - alpha))
    }
  }
  return { ...image, data }
}

describe("the calibration card", () => {
  it("is the size the page shows and starts with its bar pattern", () => {
    const card = renderFixtureCard()
    expect(card.width).toBe(FIXTURE_CARD.width)
    expect(card.data).toHaveLength(FIXTURE_CARD.width * FIXTURE_CARD.height * 4)
    expect(findFixtureBarcode(card)).toEqual({
      x: FIXTURE_CARD.barcode.x,
      y: FIXTURE_CARD.barcode.y,
      unit: FIXTURE_CARD.barcode.unit,
    })
  })

  it("lays the parts out where the check expects them", () => {
    expect(fixtureCardPixel(0, 50)).toEqual({ part: "border", rgb: [0, 0, 0] })
    expect(fixtureCardPixel(8, 8)).toEqual({ part: "barcode", rgb: [0, 0, 0] })
    // First bar is 3 units wide, the second (white) one unit.
    expect(fixtureCardPixel(8 + 12, 8).rgb).toEqual([255, 255, 255])
    expect(fixtureCardPixel(8, 32)).toEqual({ part: "checker", rgb: [0, 0, 0] })
    expect(fixtureCardPixel(9, 32)).toEqual({ part: "checker", rgb: [255, 255, 255] })
    expect(fixtureCardPixel(80, 32).part).toBe("black")
    expect(fixtureCardPixel(80, 48)).toEqual({ part: "gray", rgb: [128, 128, 128] })
    expect(fixtureCardPixel(80, 64)).toEqual({ part: "color", rgb: [255, 0, 0] })
    expect(fixtureCardPixel(141, 111)).toEqual({ part: "color", rgb: [0, 0, 255] })
    expect(fixtureCardPixel(100, 115).part).toBe("background")
  })

  it("has a CSS size that is exact at the common scale factors", () => {
    for (const factor of [1, 1.25, 1.5, 2, 2.5, 3]) {
      expect(Number.isInteger((FIXTURE_CARD.width / factor) * 64)).toBe(true)
      expect(Number.isInteger((FIXTURE_CARD.height / factor) * 64)).toBe(true)
    }
  })
})

describe("checkFixtureCapture", () => {
  it("ignores images without the card", () => {
    const blank = screenWithCard(-1000, -1000)
    expect(checkFixtureCapture(blank)).toBeNull()
  })

  it("passes a capture snapped to the card", () => {
    const report = checkFixtureCapture(renderFixtureCard())
    expect(report).toEqual({
      verdict: "pass",
      scale: 1,
      cardX: 0,
      cardY: 0,
      mismatches: { border: 0, background: 0, barcode: 0, checker: 0, black: 0, gray: 0 },
      colorDrift: 0,
      clippedSides: [],
    })
  })

  it("passes a free box drawn around the card and says where the card sits", () => {
    const screen = screenWithCard(37, 21)
    const report = checkFixtureCapture(crop(screen, 10, 5, 250, 200))
    expect(report).toMatchObject({ verdict: "pass", cardX: 27, cardY: 16 })
  })

  it("reports drift on the colored swatches without failing on it", () => {
    const card = renderFixtureCard()
    // A display profile moved pure red, as color management does.
    const offset = (70 * card.width + 90) * 4
    card.data[offset] = 234
    card.data[offset + 1] = 51
    card.data[offset + 2] = 35
    const report = checkFixtureCapture(card)
    expect(report).toMatchObject({ verdict: "pass", colorDrift: 51 })
  })

  it("fails when the overlay's dimming is in the image", () => {
    const report = checkFixtureCapture(dim(renderFixtureCard(), 0.35))
    expect(report?.verdict).toBe("fail")
    expect(report?.mismatches?.background).toBeGreaterThan(1000)
    expect(report?.mismatches?.checker).toBeGreaterThan(0)
  })

  it("fails a gray that is no longer neutral (a tinted highlight)", () => {
    const card = renderFixtureCard()
    const offset = (50 * card.width + 100) * 4
    card.data[offset + 2] = 160
    const report = checkFixtureCapture(card)
    expect(report).toMatchObject({ verdict: "fail" })
    expect(report?.mismatches).toMatchObject({ gray: 1 })
    expect(fixtureMismatchTotal(report!)).toBe(1)
  })

  it("fails a capture shifted by half a pixel (the checkerboard turns gray)", () => {
    const card = renderFixtureCard()
    const data = Uint8ClampedArray.from(card.data)
    for (let y = 0; y < card.height; y += 1) {
      for (let x = 0; x < card.width - 1; x += 1) {
        for (let channel = 0; channel < 3; channel += 1) {
          const here = (y * card.width + x) * 4 + channel
          data[here] = Math.round((card.data[here] + card.data[here + 4]) / 2)
        }
      }
    }
    const report = checkFixtureCapture({ ...card, data })
    // Still read as the display's own scale, so the pixels are judged.
    expect(report?.scale).toBeCloseTo(1, 1)
    expect(report?.verdict).toBe("fail")
    expect(report?.mismatches?.checker).toBeGreaterThan(FIXTURE_CARD.checker.size ** 2 * 0.9)
  })

  it.each([
    [0.5, "a Retina display captured in points"],
    [1.5, "a 150 % display captured in logical pixels and scaled up"],
    [2, "a frame scaled twice"],
  ])("reports scale %s (%s) without judging pixels", (factor) => {
    const report = checkFixtureCapture(resample(screenWithCard(20, 20), factor))
    expect(report).toMatchObject({ verdict: "scaled", scale: factor, mismatches: null })
  })

  it("says which sides a selection cut, and still fails a wrong visible pixel", () => {
    const screen = screenWithCard(30, 30)
    // Cut the bottom and the right of the card off.
    const cut = crop(screen, 25, 25, 120, 100)
    expect(checkFixtureCapture(cut)).toMatchObject({
      verdict: "clipped",
      cardX: 5,
      cardY: 5,
      clippedSides: ["right", "bottom"],
    })
    // The left edge and the top are cut too.
    const corner = crop(screen, 33, 34, 200, 200)
    expect(checkFixtureCapture(corner)).toMatchObject({
      verdict: "clipped",
      cardX: -3,
      cardY: -4,
      clippedSides: ["top", "left"],
    })
    const broken = crop(screen, 25, 25, 120, 100)
    broken.data[(30 * 120 + 30) * 4] = 200
    expect(checkFixtureCapture(broken)?.verdict).toBe("fail")
  })
})

describe("checkFixtureCaptureBytes", () => {
  const card = renderFixtureCard()
  const close = jest.fn()
  let pixels = card

  beforeEach(() => {
    close.mockClear()
    pixels = card
    ;(globalThis as Record<string, unknown>).createImageBitmap = jest.fn(
      async (_blob: Blob, options: ImageBitmapOptions) => {
        // Decoded as stored: no color conversion, no premultiplied alpha.
        expect(options).toEqual({ colorSpaceConversion: "none", premultiplyAlpha: "none" })
        return { width: pixels.width, height: pixels.height, close }
      }
    )
    ;(globalThis as Record<string, unknown>).OffscreenCanvas = class {
      getContext() {
        return {
          drawImage: jest.fn(),
          getImageData: () => ({ data: pixels.data }),
        }
      }
    }
  })

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).createImageBitmap
    delete (globalThis as Record<string, unknown>).OffscreenCanvas
  })

  it("decodes the image and checks it", async () => {
    const report = await checkFixtureCaptureBytes(new ArrayBuffer(8), "image/png")
    expect(report?.verdict).toBe("pass")
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("does not read pixels of an image too large to check", async () => {
    pixels = { width: 5000, height: 5000, data: new Uint8ClampedArray(0) }
    await expect(checkFixtureCaptureBytes(new ArrayBuffer(8), "image/png")).resolves.toBeNull()
    expect(close).toHaveBeenCalledTimes(1)
  })
})
