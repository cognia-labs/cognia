import { wcagContrast } from "culori"
import {
  RECIPE_LIMITS,
  classicPalette,
  isPaletteRecipe,
  oklchHex,
  oklchOf,
  recipeSeed,
  tintedPalette,
  withAccentColor,
  type ClassicColors,
} from "./palette-recipe"
import { paletteColors } from "./palettes"

const MODES = ["light", "dark"] as const

describe("tintedPalette", () => {
  const seed = {
    hue: 200,
    tint: 1,
    light: [0.5, 0.12, 200],
    dark: [0.8, 0.1, 200],
  } as const

  it("gives the surfaces the hue and leaves the lightness steps alone", () => {
    const tinted = tintedPalette(seed, "light")
    const grey = tintedPalette({ ...seed, tint: 0 }, "light")
    for (const key of ["background", "muted", "sidebarAccent", "border"] as const) {
      expect(oklchOf(grey[key]).c).toBeLessThan(0.002)
      expect(oklchOf(tinted[key]).l).toBeCloseTo(oklchOf(grey[key]).l, 2)
    }
    expect(Math.abs(oklchOf(tinted.sidebarAccent).h - 200)).toBeLessThan(12)
  })

  it("puts white ink on the day button and dark ink on the night one", () => {
    expect(tintedPalette(seed, "light").primaryForeground).toBe("#ffffff")
    expect(oklchOf(tintedPalette(seed, "dark").primaryForeground).l).toBeLessThan(0.3)
  })

  it("uses dark ink in both modes for a yellow", () => {
    const yellow = tintedPalette({ ...seed, light: [0.8, 0.15, 85], darkInk: true }, "light")
    expect(oklchOf(yellow.primaryForeground).l).toBeLessThan(0.3)
  })

  it("gives links their own hue when asked, and blue when the primary has none", () => {
    const own = tintedPalette({ ...seed, link: { hue: 30, chroma: 0.12 } }, "light")
    expect(Math.abs(oklchOf(own.link!).h - 30)).toBeLessThan(8)
    const mono = tintedPalette({ ...seed, light: [0.2, 0, 0] }, "light")
    expect(Math.abs(oklchOf(mono.link!).h - 255)).toBeLessThan(8)
  })

  it("makes the page true black when asked, in dark mode only", () => {
    expect(tintedPalette({ ...seed, black: true }, "dark").background).toBe("#000000")
    expect(tintedPalette({ ...seed, black: true }, "light").background).not.toBe("#000000")
  })
})

describe("recipeSeed", () => {
  // The corners and the middle of every slider.
  const hues = [0, 45, 90, 140, 200, 260, 320, 360]
  const recipes = hues.flatMap((primaryHue) =>
    [0, 0.03, 0.1, RECIPE_LIMITS.primaryChroma].flatMap((primaryChroma) =>
      [0, RECIPE_LIMITS.tint].map((tint) => ({
        primaryHue,
        primaryChroma,
        surfaceHue: 360 - primaryHue,
        tint,
      }))
    )
  )

  it("stays readable wherever the sliders are", () => {
    for (const recipe of recipes) {
      for (const mode of MODES) {
        const c = tintedPalette(recipeSeed(recipe), mode)
        const low = [
          [c.foreground, c.background],
          [c.foreground, c.sidebarAccent],
          [c.mutedForeground, c.muted],
          [c.primaryForeground, c.primary],
          [c.link!, c.background],
        ].filter(([ink, on]) => wcagContrast(ink, on) < 4.5)
        expect({ recipe, mode, low }).toEqual({ recipe, mode, low: [] })
        expect(wcagContrast(c.primary, c.background)).toBeGreaterThanOrEqual(3)
      }
    }
  })

  it("turns a colourless primary into near-black by day and near-white by night", () => {
    const seed = recipeSeed({ primaryHue: 0, primaryChroma: 0, surfaceHue: 0, tint: 0 })
    expect(oklchOf(tintedPalette(seed, "light").primary).l).toBeLessThan(0.3)
    expect(oklchOf(tintedPalette(seed, "dark").primary).l).toBeGreaterThan(0.9)
  })
})

describe("isPaletteRecipe", () => {
  const good = { primaryHue: 200, primaryChroma: 0.1, surfaceHue: 20, tint: 1 }
  it.each([
    [good, true],
    [{ ...good, primaryHue: 361 }, false],
    [{ ...good, tint: -1 }, false],
    [{ ...good, primaryChroma: "0.1" }, false],
    [{ ...good, surfaceHue: Number.NaN }, false],
    [{ primaryHue: 200 }, false],
    [null, false],
    ["recipe", false],
  ])("%j → %s", (value, expected) => expect(isPaletteRecipe(value)).toBe(expected))
})

describe("classicPalette", () => {
  const colors: ClassicColors = {
    bg: "#282a36",
    raised: "#2f3242",
    side: "#21222c",
    fill: "#343746",
    select: "#44475a",
    line: "#3d4052",
    fg: "#f8f8f2",
    dim: "#6272a4",
    primary: "#bd93f9",
    link: "#8be9fd",
    red: "#ff5555",
    mark: "#f1fa8c",
    charts: ["#bd93f9", "#8be9fd", "#50fa7b", "#ffb86c", "#ff79c6"],
  }

  it("keeps a published colour that already reads", () => {
    const palette = classicPalette(colors, "dark")
    expect(palette).toMatchObject({
      background: "#282a36",
      sidebar: "#21222c",
      foreground: "#f8f8f2",
      primary: "#bd93f9",
      link: "#8be9fd",
      input: "#3d4052",
      chart3: "#50fa7b",
    })
  })

  it("lifts secondary text a theme published too dim, keeping its hue", () => {
    const { mutedForeground } = classicPalette(colors, "dark")
    expect(wcagContrast(mutedForeground, "#44475a")).toBeGreaterThanOrEqual(4.5)
    expect(Math.abs(oklchOf(mutedForeground).h - oklchOf("#6272a4").h)).toBeLessThan(6)
  })
})

describe("withAccentColor", () => {
  it("leaves the palette alone without a usable colour", () => {
    const colors = paletteColors("ocean", "light")
    for (const accent of [null, undefined, "", "not a colour"]) {
      expect(withAccentColor(colors, accent, "light")).toBe(colors)
    }
  })

  it("recolours what is pressed or followed, and no surface", () => {
    const before = paletteColors("default", "light")
    const after = withAccentColor(before, "#e11d48", "light")
    const changed = (Object.keys(after) as Array<keyof typeof after>).filter(
      (key) => after[key] !== before[key]
    )
    expect(changed.sort()).toEqual(
      [
        "chart1",
        "link",
        "primary",
        "primaryForeground",
        "ring",
        "sidebarPrimary",
        "sidebarPrimaryForeground",
        "sidebarRing",
      ].filter((key) => changed.includes(key as never))
    )
    expect(changed).toEqual(expect.arrayContaining(["primary", "link", "ring", "sidebarPrimary"]))
  })

  it("stays readable for any colour the wheel can hand over", () => {
    for (let hue = 0; hue < 360; hue += 30) {
      for (const [l, c] of [
        [0.15, 0.05],
        [0.5, 0.25],
        [0.97, 0.05],
      ]) {
        for (const mode of MODES) {
          const colors = withAccentColor(paletteColors("default", mode), oklchHex(l, c, hue), mode)
          expect(wcagContrast(colors.primaryForeground, colors.primary)).toBeGreaterThanOrEqual(4.5)
          expect(wcagContrast(colors.primary, colors.background)).toBeGreaterThanOrEqual(3)
          expect(wcagContrast(colors.link!, colors.card)).toBeGreaterThanOrEqual(4.5)
        }
      }
    }
  })
})
