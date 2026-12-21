// Theme-pack applier (ADR-0029/0030 — P6, the piece that never shipped).
//
// A plugin `themePacks[i]` is a single applyable bundle whose `applies` map
// references other contributions (a theme, font families, a wallpaper, a
// density level/preset, radius, motion). `theme-pack-registry.ts` stores the
// metadata; THIS module resolves one pack into the appearance settings writes
// + runtime DOM effects, mirroring what the individual appearance tabs do
// when a user picks each value by hand.
//
// Deliberately appearance-scoped: `applies.monacoTheme` is NOT applied here —
// the Monaco editor theme lives in the canvas subsystem, which the appearance
// `save()` doesn't drive. It is reported in `skipped` so callers can surface
// "the canvas editor consumes this when opened" without the applier reaching
// across subsystems. (Locked decision, 2026-05-30.)

import type { RegisteredThemePack } from "@/lib/theme/theme-pack-registry"
import type { PluginTheme } from "@/lib/theme/theme-registry"
import type { CustomTheme, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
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
import { COLOR_PRESETS } from "@/lib/themes"
import { BUILT_IN_DESIGNED_THEMES } from "@/lib/themes/built-in-themes"
import { deriveOppositeVariant } from "@/lib/appearance/derive-variant"
import { applyDensityPresetVars } from "@/lib/appearance/density-applier"
import { pluginThemeColors } from "@/lib/appearance/resolve-app-palette"
import { THEME_TOKEN_CSS_VARS } from "@/lib/appearance/theme-token-catalog"
import { COMPONENT_STYLE_REGISTRY } from "@/lib/appearance/component-style-registry"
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

/** Current appearance settings the applier needs to merge into (not mutate). */
export interface ThemePackSettingsSnapshot {
  typographyExt?: Partial<TypographyExtSettings>
  radius?: Partial<RadiusSettings>
  motion?: { speed?: MotionSpeed }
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
  /** Partial settings persister (`useSettingsStore.save`). */
  save: (patch: Record<string, unknown>) => void | Promise<void>
  setActiveWallpaper: (id: string) => void | Promise<void>
  setActiveCustomTheme: (id: string | null) => void | Promise<void>
  createCustomTheme: (seed: Omit<CustomTheme, "id">) => string
  /** Injected for tests; defaults to the real DOM-var applier. */
  applyDensityPreset?: (name: string) => boolean
}

export interface ThemePackApplyResult {
  /** Field tags successfully applied (e.g. "theme:preset", "fonts", "density:level"). */
  applied: string[]
  /** Fields that could not be applied, with a reason. */
  skipped: Array<{ field: string; reason: string }>
}

const DENSITY_LEVELS = new Set(["compact", "comfortable", "spacious"])

/**
 * Resolve `applies.themeId`. It may name a host colour preset (default / ocean
 * / …) or a plugin-contributed theme id. Colour presets persist via
 * `save({ colorTheme })`; plugin themes are cloned into a persistent
 * CustomTheme (reusing an existing clone) and activated — exactly the
 * `theme-tab.tsx:handleSelect` flow, so a pack-applied theme survives plugin
 * disable identically to a hand-picked one.
 */
function resolvePackWallpaperId(pack: RegisteredThemePack, rawId: string): string {
  if (rawId.startsWith("preset-") || rawId.startsWith("plugin-")) return rawId
  return `plugin-${pack.pluginId}-${rawId}`
}

function applyThemeId(
  themeId: string,
  pack: RegisteredThemePack,
  deps: ThemePackApplyDeps,
  patch: Record<string, unknown>
): string {
  if ((COLOR_PRESETS as readonly string[]).includes(themeId)) {
    patch.colorTheme = themeId
    patch.activeCustomThemeId = null
    patch.activePluginThemeId = null
    void deps.setActiveCustomTheme(null)
    return "theme:preset"
  }
  const builtIn = BUILT_IN_DESIGNED_THEMES.find(
    (t) => t.name === themeId || t.name.toLowerCase() === themeId.toLowerCase()
  )
  if (builtIn?.tokens) {
    const existing = (deps.settings.customThemes ?? []).find(
      (ct) =>
        ct.sourceBuiltinName === builtIn.name || (!ct.sourcePluginId && ct.name === builtIn.name)
    )
    if (existing) {
      patch.activeCustomThemeId = existing.id
      patch.activePluginThemeId = null
      void deps.setActiveCustomTheme(existing.id)
      return "theme:builtin"
    }
    const id = deps.createCustomTheme({
      name: builtIn.name,
      baseVariant: builtIn.baseVariant ?? "dark",
      tokens: builtIn.tokens,
      sourceBuiltinName: builtIn.name,
    })
    patch.activeCustomThemeId = id
    patch.activePluginThemeId = null
    void deps.setActiveCustomTheme(id)
    return "theme:builtin"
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
    patch.activeCustomThemeId = existing.id
    patch.activePluginThemeId = null
    void deps.setActiveCustomTheme(existing.id)
    return "theme:plugin"
  }
  const baseVariant: "light" | "dark" = pt.isDark ? "dark" : "light"
  const opposite: "light" | "dark" = baseVariant === "dark" ? "light" : "dark"
  const baseStructured = pt.cssVars ? pluginThemeColors({ cssVars: pt.cssVars }) : {}
  const baseColors: ThemeColors = { ...pt.colors, ...baseStructured }
  const counterpart = findOppositePluginTheme(pt, deps.pluginThemes)
  const oppositeColors: ThemeColors = counterpart?.colors
    ? {
        ...counterpart.colors,
        ...(counterpart.cssVars ? pluginThemeColors({ cssVars: counterpart.cssVars }) : {}),
      }
    : deriveOppositeVariant(baseColors, baseVariant)
  const extraCssVars = pt.cssVars
    ? Object.fromEntries(
        Object.entries(pt.cssVars).filter(([name]) => !KNOWN_TOKEN_CSS_VARS.has(name))
      )
    : undefined
  const tokens = {
    [baseVariant]: baseColors,
    [opposite]: oppositeColors,
  } as { light: ThemeColors; dark: ThemeColors }
  const id = deps.createCustomTheme({
    name: pt.name,
    baseVariant,
    ...(counterpart ? {} : { derivedVariant: opposite }),
    tokens,
    sourcePluginId: pt.pluginId,
    ...(extraCssVars && Object.keys(extraCssVars).length > 0 ? { cssVars: extraCssVars } : {}),
  })
  patch.activeCustomThemeId = id
  patch.activePluginThemeId = null
  void deps.setActiveCustomTheme(id)
  return "theme:plugin"
}

/** Apply a single theme pack. Pure dispatch over `pack.applies` → single batched `deps.save(patch)`. */
export function applyThemePack(
  pack: RegisteredThemePack,
  deps: ThemePackApplyDeps
): ThemePackApplyResult {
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
    if (a.wallpaperDefaults) {
      const defaults = a.wallpaperDefaults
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
    } else {
      void deps.setActiveWallpaper(resolvedId)
    }
    applied.push("wallpaper")
  }

  if (a.surfaceTonality || a.componentStyles) {
    const nextComponentStyles: ComponentStyles = { ...(deps.settings.componentStyles ?? {}) }
    if (a.surfaceTonality) {
      for (const entry of COMPONENT_STYLE_REGISTRY) {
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
    patch.componentStyles = nextComponentStyles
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
      const applyPreset = deps.applyDensityPreset ?? applyDensityPresetVars
      if (applyPreset(a.density)) {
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
    patch.motion = { ...DEFAULT_MOTION, ...(deps.settings.motion ?? {}), speed: a.motionSpeed }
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

  if (Object.keys(patch).length > 0) {
    void deps.save(patch)
  }

  return { applied, skipped }
}
