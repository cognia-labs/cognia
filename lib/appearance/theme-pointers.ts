/**
 * Which theme is on, per mode.
 *
 * The settings row names a theme with three fields: `activePluginThemeId`, else
 * `activeCustomThemeId`, else `colorTheme`. `darkModeTheme` is an optional
 * fourth: when it is set, those three speak for light mode only. Every reader
 * goes through {@link themePointersFor} first, so nobody has to remember the
 * fourth field.
 */
import type { ColorThemePreset, ThemeChoice } from "@cognia/plugin-contract/types/plugin/plugin"
import type { ThemeMode } from "./active-theme-variant"

export interface ThemePointers {
  colorTheme: ColorThemePreset
  activeCustomThemeId: string | null
  activePluginThemeId: string | null
}

export interface ThemePointerState extends ThemePointers {
  darkModeTheme?: ThemeChoice | null
}

/** Which modes a choice applies to. */
export type ThemeSlot = "both" | ThemeMode

export interface ThemePointerPatch extends Partial<ThemePointerState> {
  activeThemePackId: null
}

function pointTo(choice: ThemeChoice, colorTheme: ColorThemePreset): ThemePointers {
  return {
    // The shipped palette stays put under a saved or plugin theme: it is what
    // shows if that theme goes away.
    colorTheme: choice.kind === "preset" ? choice.id : colorTheme,
    activeCustomThemeId: choice.kind === "custom" ? choice.id : null,
    activePluginThemeId: choice.kind === "plugin" ? choice.id : null,
  }
}

/** The three pointers that hold in `mode`. */
export function themePointersFor(
  state: ThemePointerState,
  mode: ThemeMode | null | undefined
): ThemePointers {
  const { colorTheme, activeCustomThemeId, activePluginThemeId, darkModeTheme } = state
  return mode === "dark" && darkModeTheme
    ? pointTo(darkModeTheme, colorTheme)
    : { colorTheme, activeCustomThemeId, activePluginThemeId }
}

export function themeChoiceOf(pointers: ThemePointers): ThemeChoice {
  if (pointers.activePluginThemeId) return { kind: "plugin", id: pointers.activePluginThemeId }
  if (pointers.activeCustomThemeId) return { kind: "custom", id: pointers.activeCustomThemeId }
  return { kind: "preset", id: pointers.colorTheme }
}

export function sameThemeChoice(a: ThemeChoice, b: ThemeChoice): boolean {
  return a.kind === b.kind && a.id === b.id
}

/**
 * The settings patch for picking a theme. Picking for one mode splits the two,
 * so the other keeps what it has. A hand-picked theme is no longer the theme
 * pack it may have come from.
 */
export function pickTheme(
  state: ThemePointerState,
  choice: ThemeChoice,
  slot: ThemeSlot = "both"
): ThemePointerPatch {
  if (slot === "dark") return { darkModeTheme: choice, activeThemePackId: null }
  const patch = { ...pointTo(choice, state.colorTheme), activeThemePackId: null }
  if (slot === "light") {
    return { ...patch, darkModeTheme: state.darkModeTheme ?? themeChoiceOf(state) }
  }
  // Written only when there is something to clear: a settings row that carries
  // the field is withheld from synced devices too old to read it.
  return state.darkModeTheme ? { ...patch, darkModeTheme: null } : patch
}

/**
 * The patch that stops using a theme that is gone, in whichever mode had it.
 * That mode falls back to the last shipped palette; the other one is left
 * alone. Null when no mode used it.
 */
export function dropTheme(state: ThemePointerState, gone: ThemeChoice): ThemePointerPatch | null {
  const fallback: ThemeChoice = { kind: "preset", id: state.colorTheme }
  const main = sameThemeChoice(themeChoiceOf(state), gone)
  const dark = state.darkModeTheme ? sameThemeChoice(state.darkModeTheme, gone) : false
  if (!main && !dark) return null
  return {
    ...(main ? pointTo(fallback, state.colorTheme) : {}),
    ...(dark ? { darkModeTheme: fallback } : {}),
    activeThemePackId: null,
  }
}
