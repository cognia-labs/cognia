import { BUILTIN_GLACIER_WINTER_PACK, BUILTIN_THEME_PACKS } from "./built-in-theme-packs"
import { findPalette } from "@/lib/themes/palettes"
import { BUILTIN_WALLPAPERS } from "@/lib/appearance/presets"
import { getComposerDecoration } from "@/lib/appearance/composer-decoration-registry"
import { getAmbientEffect } from "@/lib/appearance/ambient-effect-registry"

describe("BUILTIN_THEME_PACKS", () => {
  it("ships Glacier Winter with a shipped palette, paired wallpapers, decoration, and ambient effect", () => {
    expect(BUILTIN_THEME_PACKS).toContain(BUILTIN_GLACIER_WINTER_PACK)
    const applies = BUILTIN_GLACIER_WINTER_PACK.applies

    expect(findPalette(applies.themeId ?? "")).toBeDefined()
    const wpIds = new Set(BUILTIN_WALLPAPERS.map((w) => w.id))
    expect(wpIds.has(applies.wallpapers?.dark ?? "")).toBe(true)
    expect(wpIds.has(applies.wallpapers?.light ?? "")).toBe(true)
    expect(getComposerDecoration(applies.composerDecorationId)).toBeDefined()
    expect(getAmbientEffect(applies.ambientEffectId)).toBeDefined()
    expect(applies.surfaceTonality).toBe("frosted")
  })
})
