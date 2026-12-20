// Declarative seasonal & ambient visual effect contracts shared by both
// built-in appearance presets (e.g. Glacier Winter) and plugin manifest
// contributions (`manifest.composerDecorations[]`, `manifest.ambientEffects[]`).
//
// Pure data only — plugins never inject unscoped CSS or React portals; the host
// renders every declared layer under its own reduced-motion, High Contrast,
// visibility-pause, and SVG static-safety guards.

export interface ThemedAssetPair {
  light: string
  dark: string
}

export type AmbientEffectPreset = "snowfall" | "petals" | "stardust" | "rain"

export type AmbientEffectShape = "flake" | "dot" | "petal" | "star" | "spark"

export type ComposerLocalParticlePreset = "snow" | "petals" | "rain" | "sparks"

export interface ComposerDecorationCornerArt {
  /** Resolved safe image URL (data:image/*, /_cognia/builtin-plugins/*, /plugins/*) for light mode. */
  light: string
  /** Resolved safe image URL for dark mode. */
  dark: string
  /** Width in CSS pixels (clamped by the host renderer). */
  width: number
  /** Height in CSS pixels (clamped by the host renderer). */
  height: number
}

export interface ComposerDecorationTopCap {
  /** Resolved safe image URL for light mode. */
  light: string
  /** Resolved safe image URL for dark mode. */
  dark: string
  /** Visual height in CSS pixels seated flush on the composer's top rim (clamped <= 28px). */
  heightPx: number
  /** Horizontal inset in CSS pixels matching the composer's corner radius. Defaults to 10. */
  insetPx?: number
  /** When true, subtly scales cap thickness with active session context usage when user opts in. */
  scaleWithContext?: boolean
}

export interface ComposerDecorationLocalParticles {
  preset: ComposerLocalParticlePreset
  /** Relative density multiplier (clamped 0.2..1.5 by the host). Defaults to 1. */
  intensity?: number
  color?: ThemedAssetPair
  /** Show the hover-reveal "Hide snow / Show snow" pill above the composer. Defaults to true. */
  allowHoverHide?: boolean
}

export interface ComposerDecorationDef {
  /** Canonical id: bare id for built-ins (e.g. "glacier-frost") or `plugin-<pluginId>-<id>`. */
  id: string
  name: string
  source: "builtin" | "plugin"
  pluginId?: string
  contributionId?: string
  corners?: {
    topRight?: ComposerDecorationCornerArt
    bottomLeft?: ComposerDecorationCornerArt
  }
  topRimCap?: ComposerDecorationTopCap
  localParticles?: ComposerDecorationLocalParticles
  /** Subtle focus-within halo accent color on the composer shell. */
  focusGlowColor?: ThemedAssetPair
}

export interface AmbientEffectDef {
  /** Canonical id: bare id for built-ins (e.g. "glacier-snowfall") or `plugin-<pluginId>-<id>`. */
  id: string
  name: string
  source: "builtin" | "plugin"
  pluginId?: string
  contributionId?: string
  preset: AmbientEffectPreset
  shape?: AmbientEffectShape
  color?: ThemedAssetPair
  /** Base density multiplier (clamped 0.2..1.5 by the host). Defaults to 1. */
  intensity?: number
  /** Center reading-column opacity attenuation (0..1; 0.58 keeps center prose calm). */
  centerColumnCalm?: number
}

export interface SeasonalEffectsSettings {
  /** Master switch for seasonal ambient & composer decorations. */
  enabled: boolean
  /** Active full-viewport ambient effect id, or null when off. */
  ambientEffectId: string | null
  /** Active composer decoration id, or null when off. */
  composerDecorationId: string | null
  /** Global density multiplier (0.2..2.0). Defaults to 1. */
  intensity: number
  /** User dismissed composer snowfall via the hover "Hide snow" toggle. */
  hideComposerSnow: boolean
  /** Allow top-rim caps that declare `scaleWithContext` to reflect session context usage. */
  scaleSnowdriftWithContext: boolean
}

export const DEFAULT_SEASONAL_EFFECTS: SeasonalEffectsSettings = {
  enabled: false,
  ambientEffectId: null,
  composerDecorationId: null,
  intensity: 1,
  hideComposerSnow: false,
  scaleSnowdriftWithContext: true,
}

export const AMBIENT_EFFECT_PRESETS: readonly AmbientEffectPreset[] = [
  "snowfall",
  "petals",
  "stardust",
  "rain",
] as const

export const AMBIENT_EFFECT_SHAPES: readonly AmbientEffectShape[] = [
  "flake",
  "dot",
  "petal",
  "star",
  "spark",
] as const

export const COMPOSER_LOCAL_PARTICLE_PRESETS: readonly ComposerLocalParticlePreset[] = [
  "snow",
  "petals",
  "rain",
  "sparks",
] as const

export const BUILTIN_GLACIER_DECORATION_ID = "glacier-frost"
export const BUILTIN_GLACIER_AMBIENT_ID = "glacier-snowfall"
