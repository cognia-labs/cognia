/**
 * A palette while it is being edited.
 *
 * Two layers, so the sliders and the per-colour changes do not overwrite each
 * other: what the palette starts from (its recipe, or the colours it was copied
 * with), and the colours the user set by hand on top.
 */
import {
  ADVANCED_THEME_COLOR_KEYS,
  BASE_THEME_COLOR_KEYS,
  THEME_COLOR_KEYS,
  normalizeThemeColors,
} from "@/lib/appearance"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { oklchOf, recipeSeed, tintedPalette } from "@/lib/themes/palette-recipe"
import type {
  CustomTheme,
  CustomThemeRecipe,
  ThemeColors,
} from "@cognia/plugin-contract/types/plugin/plugin"

type Sides<T> = Record<ThemeMode, T>

export interface PaletteDraft {
  /** The saved row being edited. Absent until the first save. */
  id?: string
  name: string
  /** The sliders, while the palette is generated from them. */
  recipe: CustomThemeRecipe | null
  /** The colours underneath when there is no recipe. */
  copied: Sides<Partial<ThemeColors>>
  /** Colours set one by one, over either. */
  changes: Sides<Partial<ThemeColors>>
  baseVariant: ThemeMode
  /** Kept from the theme a copy came from. */
  cssVars?: Record<string, string>
  sourcePluginId?: string
}

const NEW_RECIPE: CustomThemeRecipe = {
  primaryHue: 200,
  primaryChroma: 0.1,
  surfaceHue: 200,
  tint: 1,
}

const none = (): Sides<Partial<ThemeColors>> => ({ light: {}, dark: {} })

export function newPaletteDraft(name: string, baseVariant: ThemeMode): PaletteDraft {
  return { name, recipe: NEW_RECIPE, copied: none(), changes: none(), baseVariant }
}

/** Open a saved theme, or any theme as a copy when it comes without an id. */
export function paletteDraftFrom(
  theme: Omit<CustomTheme, "id"> & { id?: string },
  name = theme.name
): PaletteDraft {
  const { recipe = null, tokens } = theme
  const copied = { light: { ...tokens?.light }, dark: { ...tokens?.dark } }
  const draft: PaletteDraft = {
    ...(theme.id ? { id: theme.id } : {}),
    name,
    recipe,
    copied,
    changes: none(),
    baseVariant: theme.baseVariant ?? "light",
    ...(theme.cssVars ? { cssVars: theme.cssVars } : {}),
    ...(theme.sourcePluginId ? { sourcePluginId: theme.sourcePluginId } : {}),
  }
  if (!recipe) return draft
  // Whatever the recipe would not produce was set by hand.
  return {
    ...draft,
    copied: none(),
    changes: {
      light: differences(copied.light, generate(recipe, "light")),
      dark: differences(copied.dark, generate(recipe, "dark")),
    },
  }
}

function generate(recipe: CustomThemeRecipe, mode: ThemeMode): ThemeColors {
  return tintedPalette(recipeSeed(recipe), mode)
}

function differences(
  colors: Partial<ThemeColors>,
  from: Partial<ThemeColors>
): Partial<ThemeColors> {
  const out: Partial<ThemeColors> = {}
  for (const key of THEME_COLOR_KEYS) {
    if (colors[key] !== undefined && colors[key] !== from[key]) out[key] = colors[key]
  }
  return out
}

/** The draft's colours in one mode. Sparse: a missing one takes its default. */
export function paletteDraftColors(draft: PaletteDraft, mode: ThemeMode): Partial<ThemeColors> {
  const under = draft.recipe ? generate(draft.recipe, mode) : draft.copied[mode]
  return { ...under, ...draft.changes[mode] }
}

/**
 * Start the sliders from a copied palette's own colours. Its hand-set colours
 * go: they were picked against the palette this replaces.
 */
export function regenerateFromColors(draft: PaletteDraft): PaletteDraft {
  const colors = normalizeThemeColors(paletteDraftColors(draft, "light"), "light")
  const primary = oklchOf(colors.primary)
  const surface = oklchOf(colors.sidebarAccent)
  return {
    ...draft,
    copied: none(),
    changes: none(),
    recipe: {
      primaryHue: Math.round(primary.h),
      primaryChroma: Math.round(Math.min(primary.c, 0.2) * 200) / 200,
      surfaceHue: Math.round(surface.h),
      // 0.018 is what one unit of tint puts on that surface.
      tint: Math.min(2.4, Math.round((surface.c / 0.018) * 20) / 20),
    },
  }
}

export function samePaletteDraft(a: PaletteDraft, b: PaletteDraft): boolean {
  if (a.name !== b.name || JSON.stringify(a.recipe) !== JSON.stringify(b.recipe)) return false
  return (["light", "dark"] as const).every((mode) => {
    const left = paletteDraftColors(a, mode)
    const right = paletteDraftColors(b, mode)
    return THEME_COLOR_KEYS.every((key) => left[key] === right[key])
  })
}

/**
 * The row to save. The base tokens are always written, because consumers
 * outside the page (the native window, the code editor) expect them. The others
 * only when they hold a value of their own: a missing one keeps following the
 * colour it is derived from.
 */
export function paletteDraftToTheme(draft: PaletteDraft): Omit<CustomTheme, "id"> {
  const side = (mode: ThemeMode): ThemeColors => {
    const colors = paletteDraftColors(draft, mode)
    const resolved = normalizeThemeColors(colors, mode)
    const out: Partial<ThemeColors> = {}
    for (const key of BASE_THEME_COLOR_KEYS) out[key] = resolved[key]
    for (const key of ADVANCED_THEME_COLOR_KEYS) {
      if (colors[key]?.trim()) out[key] = colors[key]
    }
    return out as ThemeColors
  }
  return {
    name: draft.name.trim(),
    baseVariant: draft.baseVariant,
    // Both sides have been through the editor, so neither is a guess any more.
    derivedVariant: undefined,
    tokens: { light: side("light"), dark: side("dark") },
    recipe: draft.recipe ?? undefined,
    cssVars: draft.cssVars,
    sourcePluginId: draft.sourcePluginId,
  }
}
