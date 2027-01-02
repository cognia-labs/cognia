/**
 * Every theme the user can pick, as one list: the shipped palettes, their own
 * saved and imported ones, and those a plugin contributes.
 */
import { customThemeVariantIn, pluginThemeVariantIn } from "@/lib/appearance/active-theme-variant"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { resolveAppPalette } from "@/lib/appearance/resolve-app-palette"
import { sameThemeChoice } from "@/lib/appearance/theme-pointers"
import type { PluginTheme } from "@/lib/theme/theme-registry"
import { PALETTES, PALETTE_GROUPS, type PaletteGroup } from "@/lib/themes/palettes"
import type {
  ColorThemePreset,
  CustomTheme,
  ResolvedThemeColors,
  ThemeChoice,
} from "@cognia/plugin-contract/types/plugin/plugin"

export type ThemeGroup = PaletteGroup | "mine" | "plugin"
export const THEME_GROUPS: readonly ThemeGroup[] = [...PALETTE_GROUPS, "mine", "plugin"]

export interface ThemeEntry {
  key: string
  choice: ThemeChoice
  name: string
  group: ThemeGroup
  /** Part of the latest batch of shipped palettes. */
  fresh?: boolean
  saved?: CustomTheme
  plugin?: PluginTheme
}

/**
 * What a theme shows in a mode it has no colours of its own for:
 * `derived` worked out from the other mode, `fixed` a plugin theme that looks
 * the same in both, `dormant` a saved row without colours, which leaves the
 * shipped palette showing.
 */
export type ThemeEntryNote = "derived" | "fixed" | "dormant"

export function themeKey(choice: ThemeChoice): string {
  return `${choice.kind}:${choice.id}`
}

export function listThemeEntries(input: {
  customThemes: readonly CustomTheme[]
  pluginThemes: readonly PluginTheme[]
  paletteName: (id: ColorThemePreset) => string
}): ThemeEntry[] {
  const entry = (choice: ThemeChoice, rest: Omit<ThemeEntry, "key" | "choice">): ThemeEntry => ({
    key: themeKey(choice),
    choice,
    ...rest,
  })
  return [
    ...PALETTES.map((palette) =>
      entry(
        { kind: "preset", id: palette.id },
        { name: input.paletteName(palette.id), group: palette.group, fresh: palette.fresh }
      )
    ),
    ...input.customThemes.map((saved) =>
      entry({ kind: "custom", id: saved.id }, { name: saved.name, group: "mine", saved })
    ),
    ...input.pluginThemes
      .filter((plugin) => plugin.colors)
      .map((plugin) =>
        entry({ kind: "plugin", id: plugin.id }, { name: plugin.name, group: "plugin", plugin })
      ),
  ]
}

export function findThemeEntry(
  entries: readonly ThemeEntry[],
  choice: ThemeChoice
): ThemeEntry | undefined {
  return entries.find((entry) => sameThemeChoice(entry.choice, choice))
}

export function themeEntryNote(entry: ThemeEntry, mode: ThemeMode): ThemeEntryNote | null {
  const variant = entry.saved
    ? customThemeVariantIn(entry.saved, mode)
    : entry.plugin
      ? pluginThemeVariantIn(entry.plugin, mode)
      : null
  return variant && variant.kind !== "authored" ? variant.kind : null
}

const shipped = new Map<string, ResolvedThemeColors>()
const drawn = {
  light: new WeakMap<object, ResolvedThemeColors>(),
  dark: new WeakMap<object, ResolvedThemeColors>(),
}

/**
 * What the page would look like with this theme on, before any accent colour or
 * accessibility setting. Cached: the gallery draws every theme at once.
 */
export function themeEntryColors(
  entry: ThemeEntry,
  mode: ThemeMode,
  colorTheme: ColorThemePreset
): ResolvedThemeColors {
  const source = entry.saved?.tokens?.[mode] ?? entry.plugin
  if (!source) {
    const id = entry.choice.kind === "preset" ? entry.choice.id : colorTheme
    const key = `${id}:${mode}`
    const known = shipped.get(key)
    if (known) return known
    const colors = resolve(mode, { colorTheme: id })
    shipped.set(key, colors)
    return colors
  }
  const known = drawn[mode].get(source)
  if (known) return known
  const colors = resolve(mode, {
    customThemes: entry.saved ? [entry.saved] : [],
    activeCustomThemeId: entry.saved?.id ?? null,
    pluginTheme: entry.plugin,
  })
  drawn[mode].set(source, colors)
  return colors
}

function resolve(
  mode: ThemeMode,
  theme: Partial<Parameters<typeof resolveAppPalette>[0]>
): ResolvedThemeColors {
  return resolveAppPalette({
    colorTheme: "default",
    customThemes: [],
    activeCustomThemeId: null,
    ...theme,
    resolvedTheme: mode,
  }).colors
}

/**
 * The palette as a saved theme, for exporting it or starting a copy. Shipped
 * palettes have no row of their own, so their colours are written out.
 */
export function themeEntryTokens(entry: ThemeEntry): NonNullable<CustomTheme["tokens"]> {
  if (entry.saved?.tokens) return entry.saved.tokens
  const preset = entry.choice.kind === "preset" ? entry.choice.id : "default"
  return {
    light: themeEntryColors(entry, "light", preset),
    dark: themeEntryColors(entry, "dark", preset),
  }
}
