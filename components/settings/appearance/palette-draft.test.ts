import { recipeSeed, tintedPalette } from "@/lib/themes/palette-recipe"
import { paletteColors } from "@/lib/themes/palettes"
import type { CustomTheme } from "@cognia/plugin-contract/types/plugin/plugin"
import {
  newPaletteDraft,
  paletteDraftColors,
  paletteDraftFrom,
  paletteDraftToTheme,
  regenerateFromColors,
  samePaletteDraft,
} from "./palette-draft"

const nord = (): Omit<CustomTheme, "id"> => ({
  name: "Nord",
  tokens: { light: paletteColors("nord", "light"), dark: paletteColors("nord", "dark") },
})

describe("a new palette", () => {
  it("is worked out from its recipe in both modes", () => {
    const draft = newPaletteDraft("New", "dark")
    for (const mode of ["light", "dark"] as const) {
      expect(paletteDraftColors(draft, mode)).toEqual(
        tintedPalette(recipeSeed(draft.recipe!), mode)
      )
    }
  })

  it("keeps a colour set by hand while the sliders move", () => {
    const draft = newPaletteDraft("New", "light")
    const changed = { ...draft, changes: { light: { border: "#ff0000" }, dark: {} } }
    const moved = { ...changed, recipe: { ...changed.recipe!, primaryHue: 30 } }
    expect(paletteDraftColors(moved, "light").border).toBe("#ff0000")
    expect(paletteDraftColors(moved, "light").primary).not.toBe(
      paletteDraftColors(changed, "light").primary
    )
    expect(paletteDraftColors(moved, "dark").border).not.toBe("#ff0000")
  })
})

describe("opening a theme", () => {
  it("shows a theme without a recipe in its own colours, no slider made up for it", () => {
    const draft = paletteDraftFrom(nord())
    expect(draft).toMatchObject({ name: "Nord", recipe: null, baseVariant: "light" })
    expect(draft).not.toHaveProperty("id")
    expect(paletteDraftColors(draft, "dark")).toEqual(paletteColors("nord", "dark"))
  })

  it("brings the sliders and the hand-set colours back after a save", () => {
    const draft = newPaletteDraft("Mine", "light")
    const edited = { ...draft, changes: { light: {}, dark: { link: "#ff00aa" } } }
    const reopened = paletteDraftFrom({ ...paletteDraftToTheme(edited), id: "c1" })
    expect(reopened.id).toBe("c1")
    expect(reopened.recipe).toEqual(draft.recipe)
    expect(reopened.changes).toEqual({ light: {}, dark: { link: "#ff00aa" } })
    expect(samePaletteDraft(reopened, edited)).toBe(true)
  })

  it("keeps what belongs to the theme a copy came from", () => {
    const draft = paletteDraftFrom(
      { ...nord(), cssVars: { "--x": "1" }, sourcePluginId: "demo" },
      "Nord copy"
    )
    expect(paletteDraftToTheme(draft)).toMatchObject({
      name: "Nord copy",
      cssVars: { "--x": "1" },
      sourcePluginId: "demo",
    })
  })
})

describe("regenerateFromColors", () => {
  it("starts the sliders near the palette it replaces and drops the old changes", () => {
    const copied = {
      ...paletteDraftFrom(nord()),
      changes: { light: { border: "#ff0000" }, dark: {} },
    }
    const { recipe, changes } = regenerateFromColors(copied)
    expect(changes).toEqual({ light: {}, dark: {} })
    // Nord is a blue on blue-grey.
    expect(recipe!.primaryHue).toBeGreaterThan(220)
    expect(recipe!.primaryHue).toBeLessThan(290)
    expect(recipe!.primaryChroma).toBeGreaterThan(0.03)
    expect(recipe!.tint).toBeGreaterThan(0)
  })
})

describe("samePaletteDraft", () => {
  const draft = newPaletteDraft("New", "light")
  it("notices a name, a slider and a colour, and that a colour was put back", () => {
    expect(samePaletteDraft(draft, { ...draft })).toBe(true)
    expect(samePaletteDraft(draft, { ...draft, name: "Other" })).toBe(false)
    expect(samePaletteDraft(draft, { ...draft, recipe: { ...draft.recipe!, tint: 2 } })).toBe(false)
    const { border } = paletteDraftColors(draft, "light")
    const set = (value: string | undefined) => ({
      ...draft,
      changes: { light: { border: value }, dark: {} },
    })
    expect(samePaletteDraft(draft, set("#ff0000"))).toBe(false)
    expect(samePaletteDraft(draft, set(border))).toBe(true)
  })
})

describe("paletteDraftToTheme", () => {
  it("fills the base colours, and leaves a derived one out so it keeps following", () => {
    const theme = paletteDraftToTheme(
      paletteDraftFrom({
        name: " Sparse ",
        derivedVariant: "dark",
        tokens: { light: { primary: "#123456" }, dark: {} } as CustomTheme["tokens"],
      })
    )
    expect(theme.name).toBe("Sparse")
    expect(theme.derivedVariant).toBeUndefined()
    expect(theme.tokens!.light.primary).toBe("#123456")
    expect(theme.tokens!.light.background).toBeTruthy()
    expect(theme.tokens!.dark.background).toBeTruthy()
    expect(theme.tokens!.light).not.toHaveProperty("warning")
  })
})
