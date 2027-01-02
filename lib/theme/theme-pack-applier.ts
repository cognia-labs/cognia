// Theme-pack applier (ADR-0029/0030 — P6, the piece that never shipped).
//
// A plugin `themePacks[i]` is a single applyable bundle whose `applies` map
// references other contributions (a theme, font families, a wallpaper, a
// density level/preset, radius, motion). `theme-pack-registry.ts` stores the
// metadata. The settings subscriber applies DOM effects after persistence.
//
// Deliberately appearance-scoped: `applies.monacoTheme` is NOT applied here —
// the Monaco editor theme lives in the canvas subsystem, which the appearance
// `save()` doesn't drive. It is reported in `skipped` so callers can surface
// "the canvas editor consumes this when opened" without the applier reaching
// across subsystems. (Locked decision, 2026-05-30.)

import type { RegisteredThemePack } from "@/lib/theme/theme-pack-registry"
import type { PluginTheme } from "@/lib/theme/theme-registry"
import type {
  ColorThemePreset,
  CustomTheme,
  ThemeChoice,
  ThemeColors,
} from "@cognia/plugin-contract/types/plugin/plugin"
import {
  DEFAULT_BACKGROUND_SETTINGS,
  DEFAULT_CURSOR,
  DEFAULT_DENSITY,
  DEFAULT_MOTION,
  DEFAULT_RADIUS,
  DEFAULT_SEASONAL_EFFECTS,
  DEFAULT_TYPOGRAPHY_EXT,
  type BackgroundSettings,
  type ComponentStyles,
  type CursorSettings,
  type DensitySettings,
  type MessageDisplayPreferences,
  type MotionSpeed,
  type RadiusSettings,
  type SeasonalEffectsSettings,
  type TypographyExtSettings,
} from "@cognia/plugin-contract/types/appearance/index"
import { findPalette } from "@/lib/themes/palettes"
import { pickTheme, type ThemePointerState } from "@/lib/appearance/theme-pointers"
import { deriveOppositeVariant } from "@/lib/appearance/derive-variant"
import { getDensityPreset } from "@cognia/plugin-contract/lib/appearance/density-preset-registry"
import { pluginThemeColors } from "@/lib/appearance/resolve-app-palette"
import { THEME_TOKEN_CSS_VARS } from "@/lib/appearance/theme-token-catalog"
import { COMPONENT_STYLE_REGISTRY } from "@/lib/appearance/component-style-registry"
import { normalizeComponentStyles } from "@/lib/appearance/component-styles"
import { resolveComposerDecorationId } from "@/lib/appearance/composer-decoration-registry"
import { resolveAmbientEffectId } from "@/lib/appearance/ambient-effect-registry"

const KNOWN_TOKEN_CSS_VARS = new Set<string>(THEME_TOKEN_CSS_VARS)
const VARIANT_SUFFIX_RE = /-(?:dark|light|night|day|daylight|daybreak|twilight)$/i

function localThemeStem(pt: PluginTheme): string {
  let local = pt.id
  if (pt.pluginId) {
    if (local.startsWith(`${pt.pluginId}.`)) local = local.slice(pt.pluginId.length + 1)
    else if (local.startsWith(`${pt.pluginId}:`)) local = local.slice(pt.pluginId.length + 1)
  }
  return local.replace(VARIANT_SUFFIX_RE, "").toLowerCase()
}

/**
 * Find the hand-authored opposite-variant sibling theme inside the same plugin,
 * when one exists. Prefers a unique opposite-variant theme in the plugin
 * (single light/dark pair plugins) or an unambiguous stem match (multi-world
 * plugins like `finality-cosmos` ↔ `finality-cosmos-light`).
 */
export function findOppositePluginTheme(
  theme: PluginTheme,
  pluginThemes: readonly PluginTheme[]
): PluginTheme | undefined {
  if (!theme.pluginId) return undefined
  const wantDark = !(theme.isDark === true)
  const candidates = pluginThemes.filter(
    (candidate) =>
      candidate.id !== theme.id &&
      candidate.pluginId === theme.pluginId &&
      Boolean(candidate.colors) &&
      (candidate.isDark === true) === wantDark
  )
  if (candidates.length === 0) return undefined
  if (candidates.length === 1) return candidates[0]
  const stem = localThemeStem(theme)
  const matched = candidates.filter((candidate) => localThemeStem(candidate) === stem)
  return matched.length === 1 ? matched[0] : undefined
}

/**
 * A plugin theme as a theme of the user's own.
 *
 * Declarations the token catalog recognises become tokens the editor can show;
 * only the plugin's private ones stay in `cssVars`. Copying the whole map would
 * write those variables again after the tokens, over every later edit.
 *
 * The other mode comes from the plugin's own counterpart when it ships one,
 * else it is derived.
 */
export function clonePluginTheme(
  theme: PluginTheme,
  pluginThemes: readonly PluginTheme[]
): Omit<CustomTheme, "id"> {
  const own: "light" | "dark" = theme.isDark ? "dark" : "light"
  const other: "light" | "dark" = own === "dark" ? "light" : "dark"
  const colorsOf = ({ colors, cssVars }: PluginTheme): ThemeColors =>
    ({ ...colors, ...(cssVars ? pluginThemeColors({ cssVars }) : {}) }) as ThemeColors
  const ownColors = colorsOf(theme)
  const counterpart = findOppositePluginTheme(theme, pluginThemes)
  const privateVars = Object.entries(theme.cssVars ?? {}).filter(
    ([name]) => !KNOWN_TOKEN_CSS_VARS.has(name)
  )
  return {
    name: theme.name,
    baseVariant: own,
    ...(counterpart ? {} : { derivedVariant: other }),
    tokens: {
      [own]: ownColors,
      [other]: counterpart ? colorsOf(counterpart) : deriveOppositeVariant(ownColors, own),
    } as { light: ThemeColors; dark: ThemeColors },
    sourcePluginId: theme.pluginId,
    ...(privateVars.length > 0 ? { cssVars: Object.fromEntries(privateVars) } : {}),
  }
}

/** Current appearance settings the applier needs to merge into (not mutate). */
export interface ThemePackSettingsSnapshot {
  colorTheme?: ColorThemePreset
  darkModeTheme?: ThemeChoice | null
  typographyExt?: Partial<TypographyExtSettings>
  radius?: Partial<RadiusSettings>
  motion?: { speed?: MotionSpeed; reduce?: boolean }
  reduceMotion?: boolean
  density?: DensitySettings
  customThemes?: CustomTheme[]
  background?: Partial<BackgroundSettings>
  componentStyles?: ComponentStyles
  cursor?: Partial<CursorSettings>
  seasonalEffects?: Partial<SeasonalEffectsSettings>
  messageDisplay?: MessageDisplayPreferences
}

export interface ThemePackApplyDeps {
  settings: ThemePackSettingsSnapshot
  /** Plugin themes registry snapshot (`listPluginThemes()`). */
  pluginThemes: PluginTheme[]
  save: (edit: (current: ThemePackSettingsSnapshot) => Record<string, unknown>) => Promise<void>
  hasDensityPreset?: (name: string) => boolean
}

export interface ThemePackApplyResult {
  /** Field tags successfully applied (e.g. "theme:preset", "fonts", "density:level"). */
  applied: string[]
  /** Fields that could not be applied, with a reason. */
  skipped: Array<{ field: string; reason: string }>
}

const DENSITY_LEVELS = new Set(["compact", "comfortable", "spacious"])

function resolvePackWallpaperId(pack: RegisteredThemePack, rawId: string): string {
  if (rawId.startsWith("preset-") || rawId.startsWith("plugin-")) return rawId
  return `plugin-${pack.pluginId}-${rawId}`
}

/**
 * Resolve `applies.themeId`: a shipped palette, or a theme a plugin
 * contributed. A plugin theme is copied into the user's own themes (reusing an
 * earlier copy), so the look the pack gave them survives disabling the plugin.
 * Either way the pack covers both modes.
 */
function applyThemeId(
  themeId: string,
  pack: RegisteredThemePack,
  deps: ThemePackApplyDeps,
  patch: Record<string, unknown>
): string {
  const current: ThemePointerState = {
    colorTheme: deps.settings.colorTheme ?? "default",
    activeCustomThemeId: null,
    activePluginThemeId: null,
    darkModeTheme: deps.settings.darkModeTheme,
  }
  const palette = findPalette(themeId)
  if (palette) {
    Object.assign(patch, pickTheme(current, { kind: "preset", id: palette.id }))
    return "theme:preset"
  }
  const pt = deps.pluginThemes.find(
    (p) =>
      p.id === themeId ||
      p.id === `${pack.pluginId}.${themeId}` ||
      p.id === `${pack.pluginId}:${themeId}` ||
      (p.pluginId === pack.pluginId && p.name === themeId)
  )
  if (!pt?.colors) return ""
  const existing = (deps.settings.customThemes ?? []).find(
    (ct) => ct.sourcePluginId === pt.pluginId && ct.name === pt.name
  )
  if (existing) {
    Object.assign(patch, pickTheme(current, { kind: "custom", id: existing.id }))
    return "theme:plugin"
  }
  const id = `customtheme_${crypto.randomUUID()}`
  patch.customThemes = [
    ...(deps.settings.customThemes ?? []),
    { ...clonePluginTheme(pt, deps.pluginThemes), id },
  ]
  Object.assign(patch, pickTheme(current, { kind: "custom", id }))
  return "theme:plugin"
}

export async function applyThemePack(
  pack: RegisteredThemePack,
  deps: ThemePackApplyDeps
): Promise<ThemePackApplyResult> {
  let plan = planThemePack(pack, deps)
  if (plan.applied.length) {
    await deps.save((settings) => {
      if (settings !== deps.settings) plan = planThemePack(pack, { ...deps, settings })
      return plan.patch
    })
  }
  return { applied: plan.applied, skipped: plan.skipped }
}

function planThemePack(pack: RegisteredThemePack, deps: ThemePackApplyDeps) {
  const a = pack.applies
  const applied: string[] = []
  const skipped: Array<{ field: string; reason: string }> = []
  const patch: Record<string, unknown> = {}

  if (a.themeId) {
    const tag = applyThemeId(a.themeId, pack, deps, patch)
    if (tag) applied.push(tag)
    else skipped.push({ field: "themeId", reason: "unresolved" })
  }

  const fontPatch: Partial<TypographyExtSettings> = {}
  if (a.fontFamily) fontPatch.fontFamily = a.fontFamily
  if (a.monoFamily) fontPatch.monoFamily = a.monoFamily
  if (a.serifFamily) fontPatch.serifFamily = a.serifFamily
  if (Object.keys(fontPatch).length > 0) {
    patch.typographyExt = {
      ...DEFAULT_TYPOGRAPHY_EXT,
      ...(deps.settings.typographyExt ?? {}),
      ...fontPatch,
    }
    applied.push("fonts")
  }

  if (a.wallpapers && (a.wallpapers.light || a.wallpapers.dark)) {
    const lightId = a.wallpapers.light ? resolvePackWallpaperId(pack, a.wallpapers.light) : null
    const darkId = a.wallpapers.dark ? resolvePackWallpaperId(pack, a.wallpapers.dark) : null
    const fallbackId = darkId ?? lightId
    const defaults = a.wallpaperDefaults ?? {}
    const nextBackground: BackgroundSettings = {
      ...DEFAULT_BACKGROUND_SETTINGS,
      ...(deps.settings.background ?? {}),
      enabled: fallbackId !== null,
      activeId: fallbackId,
      activeIds: { light: lightId, dark: darkId },
      ...(defaults.opacity !== undefined
        ? { opacity: Math.max(0, Math.min(1, defaults.opacity)) }
        : {}),
      ...(defaults.blurPx !== undefined
        ? { blurPx: Math.max(0, Math.min(32, defaults.blurPx)) }
        : {}),
      ...(defaults.scope ? { scope: defaults.scope } : {}),
    }
    patch.background = nextBackground
    applied.push("wallpapers:paired")
  } else if (a.wallpaperId) {
    // Wallpaper contributions register as `plugin-<pluginId>-<contributionId>`
    // (see wallpaper-bridge.contributionToWallpaper), while built-in `preset-*`
    // ids pass through unchanged.
    const resolvedId = resolvePackWallpaperId(pack, a.wallpaperId)
    const defaults = a.wallpaperDefaults ?? {}
    const nextBackground: BackgroundSettings = {
      ...DEFAULT_BACKGROUND_SETTINGS,
      ...(deps.settings.background ?? {}),
      enabled: true,
      activeId: resolvedId,
      activeIds: undefined,
      ...(defaults.opacity !== undefined
        ? { opacity: Math.max(0, Math.min(1, defaults.opacity)) }
        : {}),
      ...(defaults.blurPx !== undefined
        ? { blurPx: Math.max(0, Math.min(32, defaults.blurPx)) }
        : {}),
      ...(defaults.scope ? { scope: defaults.scope } : {}),
    }
    patch.background = nextBackground
    applied.push("wallpaper")
  }

  if (a.surfaceTonality || a.componentStyles) {
    const nextComponentStyles: ComponentStyles = { ...(deps.settings.componentStyles ?? {}) }
    if (a.surfaceTonality) {
      // Only what can let a wallpaper through: a button has no ground to thin.
      for (const entry of COMPONENT_STYLE_REGISTRY) {
        if (!entry.axes.includes("tonality")) continue
        nextComponentStyles[entry.key] = {
          ...(nextComponentStyles[entry.key] ?? {}),
          tonality: a.surfaceTonality,
        }
      }
    }
    if (a.componentStyles) {
      for (const [key, override] of Object.entries(a.componentStyles)) {
        if (!override) continue
        const styleKey = key as keyof ComponentStyles
        nextComponentStyles[styleKey] = {
          ...(nextComponentStyles[styleKey] ?? {}),
          ...override,
        }
      }
    }
    // A pack is written outside the app; keep only what the components take.
    patch.componentStyles = normalizeComponentStyles(nextComponentStyles)
    applied.push("componentStyles")
  }

  if (a.composerDecorationId !== undefined || a.ambientEffectId !== undefined) {
    const prevSeasonal: SeasonalEffectsSettings = {
      ...DEFAULT_SEASONAL_EFFECTS,
      ...(deps.settings.seasonalEffects ?? {}),
    }
    // Preserve an unspecified slot only if seasonal effects were already active;
    // otherwise start from null so a partial pack never resurrects an old effect.
    let nextDecorationId = prevSeasonal.enabled ? prevSeasonal.composerDecorationId : null
    let nextAmbientId = prevSeasonal.enabled ? prevSeasonal.ambientEffectId : null
    let resolvedAny = false

    if (a.composerDecorationId) {
      const resolved = resolveComposerDecorationId(a.composerDecorationId, pack.pluginId)
      if (resolved) {
        nextDecorationId = resolved
        resolvedAny = true
      } else {
        skipped.push({ field: "composerDecorationId", reason: "unresolved" })
      }
    }
    if (a.ambientEffectId) {
      const resolved = resolveAmbientEffectId(a.ambientEffectId, pack.pluginId)
      if (resolved) {
        nextAmbientId = resolved
        resolvedAny = true
      } else {
        skipped.push({ field: "ambientEffectId", reason: "unresolved" })
      }
    }

    if (resolvedAny) {
      patch.seasonalEffects = {
        ...prevSeasonal,
        enabled: true,
        hideComposerSnow: false,
        composerDecorationId: nextDecorationId,
        ambientEffectId: nextAmbientId,
      }
      applied.push("seasonalEffects")
    }
  } else if (deps.settings.seasonalEffects?.enabled) {
    // Switching from a seasonal pack (e.g. Glacier Winter) to a non-seasonal
    // pack disables seasonal effects so snow/frost do not stay stuck on.
    patch.seasonalEffects = {
      ...DEFAULT_SEASONAL_EFFECTS,
      ...deps.settings.seasonalEffects,
      enabled: false,
    }
  }

  if (a.cursor && (a.cursor.packId !== undefined || a.cursor.effectKind !== undefined)) {
    const prevCursor: CursorSettings = {
      ...DEFAULT_CURSOR,
      ...(deps.settings.cursor ?? {}),
      effect: {
        ...DEFAULT_CURSOR.effect,
        ...(deps.settings.cursor?.effect ?? {}),
      },
    }
    patch.cursor = {
      ...prevCursor,
      ...(a.cursor.packId !== undefined
        ? { enabled: a.cursor.packId !== "system", packId: a.cursor.packId }
        : {}),
      ...(a.cursor.effectKind !== undefined
        ? { effect: { ...prevCursor.effect, kind: a.cursor.effectKind } }
        : {}),
    }
    applied.push("cursor")
  }

  if (a.codeTheme) {
    const prevDisplay: MessageDisplayPreferences = deps.settings.messageDisplay ?? {
      preset: "balanced",
    }
    patch.messageDisplay = {
      ...prevDisplay,
      overrides: {
        ...(prevDisplay.overrides ?? {}),
        markdown: {
          ...(prevDisplay.overrides?.markdown ?? {}),
          codeTheme: a.codeTheme,
        },
      },
    }
    applied.push("codeTheme")
  }

  if (a.density) {
    if (DENSITY_LEVELS.has(a.density)) {
      const nextDensity: DensitySettings = {
        ...DEFAULT_DENSITY,
        ...(deps.settings.density ?? {}),
        global: a.density as DensitySettings["global"],
      }
      delete nextDensity.preset
      patch.density = nextDensity
      applied.push("density:level")
    } else {
      const hasPreset = deps.hasDensityPreset ?? getDensityPreset
      if (hasPreset(a.density)) {
        patch.density = {
          ...DEFAULT_DENSITY,
          ...(deps.settings.density ?? {}),
          preset: a.density,
        }
        applied.push("density:preset")
      } else {
        skipped.push({ field: "density", reason: "unknown-preset" })
      }
    }
  }

  if (typeof a.radius === "number") {
    patch.radius = {
      ...DEFAULT_RADIUS,
      ...(deps.settings.radius ?? {}),
      base: Math.max(0, Math.min(1.5, a.radius)),
    }
    applied.push("radius")
  }

  if (a.motionSpeed) {
    patch.motion = {
      ...DEFAULT_MOTION,
      ...(deps.settings.motion ?? {}),
      reduce: deps.settings.motion?.reduce ?? deps.settings.reduceMotion ?? DEFAULT_MOTION.reduce,
      speed: a.motionSpeed,
    }
    applied.push("motion")
  }

  if (a.monacoTheme) {
    // Appearance-scoped applier: the Monaco editor theme is owned by the
    // canvas subsystem and consumed when the editor opens.
    skipped.push({ field: "monacoTheme", reason: "canvas-subsystem-owned" })
  }

  if (applied.length > 0) {
    patch.activeThemePackId = `${pack.pluginId}.${pack.id}`
  }

  return { applied, skipped, patch }
}
