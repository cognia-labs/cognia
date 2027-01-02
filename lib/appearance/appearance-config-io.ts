// Whole-appearance config export / import. Serialises the appearance-owned
// AppSettings keys into a versioned, shareable JSON document and parses one
// back into a validated settings patch. This is the "share your whole look"
// companion to the single-theme `theme-export.ts`: a file produced here
// bundles the theme, color preset, accent color, style pack, custom themes,
// typography, density, radius, motion, a11y, component styles, custom CSS,
// auto-mode rules, language preference, and editor linking together.
//
// Deliberately excluded: `wallpapers` (device-local binary blobs that can't be
// resolved on another device) and `background` (points at a wallpaper id that
// won't exist elsewhere). Ephemeral runtime state (`autoMode.lastManualAt`) is
// always stripped; `autoMode.location` (sunset coordinates) is excluded by
// default unless the user explicitly opts in when exporting.

import type { AppSettings } from "@cognia/agent-config-types"
import type { AutoModeSettings } from "@cognia/plugin-contract/types/appearance/index"
import { isStylePackId } from "@cognia/plugin-contract/types/appearance/style-pack"
import { isPaletteRecipe } from "@/lib/themes/palette-recipe"
import { pickKnownTokens } from "./theme-token-catalog"

const SCHEMA_URL = "https://cognia.dev/schemas/appearance-config/v1.json"
const FORMAT_VERSION = "v1"

/**
 * AppSettings keys captured by an appearance-config export. Mirrors the
 * portable appearance-owned keys in `lib/settings/section-keys.ts`, minus
 * device-local binary/pointer keys (`wallpapers`, `background`, `lockScreen`).
 */
export const APPEARANCE_CONFIG_KEYS = [
  "theme",
  "colorTheme",
  "accentColor",
  "stylePack",
  "settingsIconStyle",
  "customThemes",
  "activeCustomThemeId",
  "darkModeTheme",
  "importedVscodeThemes",
  "fontScale",
  "language",
  "languageMode",
  "typographyExt",
  "density",
  "radius",
  "motion",
  "reduceMotion",
  "a11y",
  "componentStyles",
  "cursor",
  "customCss",
  "customCssEnabled",
  "customCssScope",
  "autoMode",
  "monacoLink",
  "activeThemePackId",
  "seasonalEffects",
  // ADR-0114 / ADR-0127: `messageDisplay` supersedes `agentFlowMode`; both are
  // exported so an old config still round-trips its legacy value while a new
  // one carries the live preference.
  "messageDisplay",
  "agentFlowMode",
  "usageDisplayMode",
] as const satisfies readonly (keyof AppSettings)[]

export type AppearanceConfigKey = (typeof APPEARANCE_CONFIG_KEYS)[number]

export type AppearanceConfigPatch = Partial<Pick<AppSettings, AppearanceConfigKey>>

export type AppearanceExportScope =
  "theme" | "layout" | "a11y" | "autoMode" | "customCss" | "language" | "editor"

export const APPEARANCE_EXPORT_SCOPES: readonly AppearanceExportScope[] = [
  "theme",
  "layout",
  "a11y",
  "autoMode",
  "customCss",
  "language",
  "editor",
] as const

export const APPEARANCE_EXPORT_SCOPE_KEYS: Record<
  AppearanceExportScope,
  readonly AppearanceConfigKey[]
> = {
  theme: [
    "theme",
    "colorTheme",
    "accentColor",
    "customThemes",
    "activeCustomThemeId",
    "darkModeTheme",
    "importedVscodeThemes",
    "activeThemePackId",
    "seasonalEffects",
  ],
  layout: [
    "stylePack",
    "settingsIconStyle",
    "fontScale",
    "typographyExt",
    "density",
    "radius",
    "componentStyles",
    "cursor",
    "messageDisplay",
    "agentFlowMode",
    "usageDisplayMode",
  ],
  a11y: ["a11y", "motion", "reduceMotion"],
  autoMode: ["autoMode"],
  customCss: ["customCss", "customCssEnabled", "customCssScope"],
  language: ["language", "languageMode"],
  editor: ["monacoLink"],
}

export interface ExportAppearanceConfigOptions {
  /** Categories to include. Defaults to all categories. */
  scopes?: readonly AppearanceExportScope[]
  /**
   * Include saved sunset latitude/longitude coordinates in `autoMode.location`.
   * Defaults to `false` so exported files can be shared safely without leaking
   * geographic coordinates.
   */
  includeLocation?: boolean
}

export interface AppearanceConfigFileV1 {
  $schema: typeof SCHEMA_URL
  formatVersion: typeof FORMAT_VERSION
  /** ISO 8601 timestamp of the export. */
  exportedAt: string
  settings: AppearanceConfigPatch
}

export interface AppearanceValidationIssue {
  /** Dot/bracket path inside the document, e.g. `settings.density` or `settings.customThemes[0].tokens`. */
  path: string
  message: string
}

export class AppearanceConfigValidationError extends Error {
  readonly issues: readonly AppearanceValidationIssue[]

  constructor(message: string, issues: readonly AppearanceValidationIssue[]) {
    super(message)
    this.name = "AppearanceConfigValidationError"
    this.issues = issues
  }
}

export interface AppearanceConfigDiffEntry {
  key: AppearanceConfigKey
  changed: boolean
  before: unknown
  after: unknown
}

const ALLOWED_KEYS = new Set<string>(APPEARANCE_CONFIG_KEYS)

const VALID_THEMES = new Set(["light", "dark", "system"])
const VALID_FONT_SCALES = new Set(["xs", "sm", "md", "lg", "xl"])
const VALID_LANGUAGE_MODES = new Set(["system", "manual"])
const VALID_SETTINGS_ICON_STYLES = new Set(["ordinary", "anime"])
const VALID_DENSITY_LEVELS = new Set(["compact", "comfortable", "spacious"])
const VALID_MOTION_SPEEDS = new Set([0.5, 1, 1.5])
const VALID_WCAG_TARGETS = new Set(["off", "AA", "AAA"])
const VALID_WCAG_ENFORCEMENTS = new Set(["warn", "warn+fix"])
const VALID_HIGH_CONTRAST = new Set(["off", "light", "dark"])
const VALID_COLORBLIND = new Set(["off", "deuter", "protan", "tritan"])
const VALID_CUSTOM_CSS_SCOPES = new Set(["app", "global"])
const VALID_AUTO_TRIGGERS = new Set(["system", "schedule", "sunset", "wallpaper"])
const VALID_DISPLAY_MODES = new Set(["simplified", "standard", "detailed"])
const VALID_TONALITIES = new Set(["default", "solid", "translucent", "glass", "frosted"])
const VALID_ELEVATIONS = new Set(["default", "0", "1", "2", "3"])
const VALID_VARIANTS = new Set(["light", "dark"])
const VALID_THEME_KINDS = new Set(["preset", "custom", "plugin"])
const HH_MM_RE = /^\d{1,2}:\d{2}$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function describeType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function isValidHmString(value: unknown): value is string {
  if (typeof value !== "string" || !HH_MM_RE.test(value.trim())) return false
  const [hStr, mStr] = value.trim().split(":")
  const h = Number(hStr)
  const m = Number(mStr)
  return Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59
}

function isValidCssVarMap(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value)) return false
  for (const [k, v] of Object.entries(value)) {
    if (!/^--[a-zA-Z][\w-]*$/.test(k) || typeof v !== "string" || v.length === 0) return false
  }
  return true
}

function validateTokenMap(
  value: unknown,
  path: string,
  issues: AppearanceValidationIssue[]
): boolean {
  if (!isPlainObject(value)) {
    issues.push({ path, message: `expected object, got ${describeType(value)}` })
    return false
  }
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") {
      issues.push({ path: `${path}.${k}`, message: `expected string, got ${describeType(v)}` })
      return false
    }
  }
  const known = pickKnownTokens(value)
  if (Object.keys(known).length === 0) {
    issues.push({ path, message: "must contain at least one recognised color token" })
    return false
  }
  return true
}

function validateCustomTheme(
  value: unknown,
  path: string,
  issues: AppearanceValidationIssue[]
): boolean {
  if (!isPlainObject(value)) {
    issues.push({ path, message: `expected object, got ${describeType(value)}` })
    return false
  }
  let ok = true
  if (typeof value.id !== "string" || value.id.trim().length === 0) {
    issues.push({ path: `${path}.id`, message: "expected non-empty string" })
    ok = false
  }
  if (typeof value.name !== "string" || value.name.trim().length === 0) {
    issues.push({ path: `${path}.name`, message: "expected non-empty string" })
    ok = false
  }
  if (value.baseVariant !== undefined && !VALID_VARIANTS.has(String(value.baseVariant))) {
    issues.push({ path: `${path}.baseVariant`, message: 'expected "light" or "dark"' })
    ok = false
  }
  if (value.derivedVariant !== undefined && !VALID_VARIANTS.has(String(value.derivedVariant))) {
    issues.push({ path: `${path}.derivedVariant`, message: 'expected "light" or "dark"' })
    ok = false
  }
  if (!isPlainObject(value.tokens)) {
    issues.push({
      path: `${path}.tokens`,
      message: `expected object, got ${describeType(value.tokens)}`,
    })
    ok = false
  } else {
    if (!validateTokenMap(value.tokens.light, `${path}.tokens.light`, issues)) ok = false
    if (!validateTokenMap(value.tokens.dark, `${path}.tokens.dark`, issues)) ok = false
  }
  if (value.recipe !== undefined && !isPaletteRecipe(value.recipe)) {
    issues.push({ path: `${path}.recipe`, message: "expected the palette editor's slider values" })
    ok = false
  }
  if (value.cssVars !== undefined && !isValidCssVarMap(value.cssVars)) {
    issues.push({
      path: `${path}.cssVars`,
      message: "expected map of --css-var names to non-empty strings",
    })
    ok = false
  }
  return ok
}

function validateImportedRecord(
  value: unknown,
  path: string,
  issues: AppearanceValidationIssue[]
): boolean {
  if (!isPlainObject(value)) {
    issues.push({ path, message: `expected object, got ${describeType(value)}` })
    return false
  }
  let ok = true
  if (typeof value.customThemeId !== "string" || value.customThemeId.length === 0) {
    issues.push({ path: `${path}.customThemeId`, message: "expected non-empty string" })
    ok = false
  }
  if (typeof value.sourceName !== "string") {
    issues.push({
      path: `${path}.sourceName`,
      message: `expected string, got ${describeType(value.sourceName)}`,
    })
    ok = false
  }
  if (!VALID_VARIANTS.has(String(value.sourceVariant))) {
    issues.push({ path: `${path}.sourceVariant`, message: 'expected "light" or "dark"' })
    ok = false
  }
  if (typeof value.importedAt !== "number" || !Number.isFinite(value.importedAt)) {
    issues.push({ path: `${path}.importedAt`, message: "expected finite timestamp number" })
    ok = false
  }
  if (!isPlainObject(value.origin)) {
    issues.push({ path: `${path}.origin`, message: "expected object" })
    ok = false
  } else if (value.origin.kind === "json") {
    if (typeof value.origin.fileName !== "string") {
      issues.push({ path: `${path}.origin.fileName`, message: "expected string" })
      ok = false
    }
  } else if (value.origin.kind === "vsix") {
    if (typeof value.origin.vsixName !== "string" || typeof value.origin.themePath !== "string") {
      issues.push({ path: `${path}.origin`, message: "expected string vsixName and themePath" })
      ok = false
    }
  } else {
    issues.push({ path: `${path}.origin.kind`, message: 'expected "json" or "vsix"' })
    ok = false
  }
  return ok
}

function validateAppearanceKey(
  key: AppearanceConfigKey,
  value: unknown,
  issues: AppearanceValidationIssue[]
): { ok: true; value: unknown } | { ok: false } {
  const path = `settings.${key}`
  switch (key) {
    case "theme":
      if (typeof value === "string" && VALID_THEMES.has(value)) return { ok: true, value }
      issues.push({ path, message: 'expected "light", "dark", or "system"' })
      return { ok: false }

    case "colorTheme":
      if (typeof value === "string" && value.trim().length > 0) return { ok: true, value }
      issues.push({ path, message: "expected non-empty string" })
      return { ok: false }

    case "accentColor":
      if (
        value === null ||
        (typeof value === "string" && value.trim().length > 0 && !/[<>{};]/.test(value))
      ) {
        return { ok: true, value }
      }
      issues.push({ path, message: "expected valid color string or null" })
      return { ok: false }

    case "stylePack": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      if (!isStylePackId(value.packId)) {
        issues.push({ path: `${path}.packId`, message: 'expected "soft", "studio", or "sharp"' })
        return { ok: false }
      }
      if (value.overrides !== undefined && !isPlainObject(value.overrides)) {
        issues.push({
          path: `${path}.overrides`,
          message: `expected object, got ${describeType(value.overrides)}`,
        })
        return { ok: false }
      }
      return { ok: true, value }
    }

    case "settingsIconStyle":
      if (typeof value === "string" && VALID_SETTINGS_ICON_STYLES.has(value)) {
        return { ok: true, value }
      }
      issues.push({ path, message: 'expected "ordinary" or "anime"' })
      return { ok: false }

    case "customThemes": {
      if (!Array.isArray(value)) {
        issues.push({ path, message: `expected array, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      for (let i = 0; i < value.length; i += 1) {
        if (!validateCustomTheme(value[i], `${path}[${i}]`, issues)) ok = false
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "activeCustomThemeId":
    case "activeThemePackId":
      if (value === null || typeof value === "string") return { ok: true, value }
      issues.push({ path, message: `expected string or null, got ${describeType(value)}` })
      return { ok: false }

    case "darkModeTheme":
      if (
        value === null ||
        (isPlainObject(value) &&
          VALID_THEME_KINDS.has(String(value.kind)) &&
          typeof value.id === "string" &&
          value.id.length > 0)
      ) {
        return { ok: true, value }
      }
      issues.push({ path, message: "expected a theme choice or null" })
      return { ok: false }

    case "seasonalEffects": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      for (const field of ["enabled", "hideComposerSnow", "scaleSnowdriftWithContext"] as const) {
        if (value[field] !== undefined && typeof value[field] !== "boolean") {
          issues.push({
            path: `${path}.${field}`,
            message: `expected boolean, got ${describeType(value[field])}`,
          })
          ok = false
        }
      }
      for (const field of ["ambientEffectId", "composerDecorationId"] as const) {
        if (
          value[field] !== undefined &&
          value[field] !== null &&
          typeof value[field] !== "string"
        ) {
          issues.push({
            path: `${path}.${field}`,
            message: `expected string or null, got ${describeType(value[field])}`,
          })
          ok = false
        }
      }
      if (
        value.intensity !== undefined &&
        (typeof value.intensity !== "number" ||
          !Number.isFinite(value.intensity) ||
          value.intensity < 0.2 ||
          value.intensity > 2)
      ) {
        issues.push({ path: `${path}.intensity`, message: "expected number between 0.2 and 2" })
        ok = false
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "importedVscodeThemes": {
      if (!Array.isArray(value)) {
        issues.push({ path, message: `expected array, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      for (let i = 0; i < value.length; i += 1) {
        if (!validateImportedRecord(value[i], `${path}[${i}]`, issues)) ok = false
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "fontScale":
      if (typeof value === "string" && VALID_FONT_SCALES.has(value)) return { ok: true, value }
      issues.push({ path, message: 'expected one of "xs", "sm", "md", "lg", "xl"' })
      return { ok: false }

    case "language":
      if (typeof value === "string" && value.trim().length > 0) return { ok: true, value }
      issues.push({ path, message: "expected non-empty locale string" })
      return { ok: false }

    case "languageMode":
      if (typeof value === "string" && VALID_LANGUAGE_MODES.has(value)) return { ok: true, value }
      issues.push({ path, message: 'expected "system" or "manual"' })
      return { ok: false }

    case "typographyExt": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      for (const field of ["fontFamily", "monoFamily", "serifFamily"] as const) {
        if (value[field] !== undefined && typeof value[field] !== "string") {
          issues.push({
            path: `${path}.${field}`,
            message: `expected string, got ${describeType(value[field])}`,
          })
          ok = false
        }
      }
      for (const field of ["lineHeightScale", "letterSpacingEm"] as const) {
        if (
          value[field] !== undefined &&
          (typeof value[field] !== "number" || !Number.isFinite(value[field]))
        ) {
          issues.push({
            path: `${path}.${field}`,
            message: `expected finite number, got ${describeType(value[field])}`,
          })
          ok = false
        }
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "density": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      for (const field of ["global", "chat", "table", "sidebar"] as const) {
        if (value[field] !== undefined && !VALID_DENSITY_LEVELS.has(String(value[field]))) {
          issues.push({
            path: `${path}.${field}`,
            message: 'expected "compact", "comfortable", or "spacious"',
          })
          ok = false
        }
      }
      if (value.preset !== undefined && typeof value.preset !== "string") {
        issues.push({
          path: `${path}.preset`,
          message: `expected string, got ${describeType(value.preset)}`,
        })
        ok = false
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "radius": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      if (typeof value.base !== "number" || !Number.isFinite(value.base)) {
        issues.push({ path: `${path}.base`, message: "expected finite number" })
        return { ok: false }
      }
      return { ok: true, value }
    }

    case "motion": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      if (value.speed !== undefined && !VALID_MOTION_SPEEDS.has(Number(value.speed))) {
        issues.push({ path: `${path}.speed`, message: "expected 0.5, 1, or 1.5" })
        ok = false
      }
      if (value.reduce !== undefined && typeof value.reduce !== "boolean") {
        issues.push({
          path: `${path}.reduce`,
          message: `expected boolean, got ${describeType(value.reduce)}`,
        })
        ok = false
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "reduceMotion":
    case "customCssEnabled":
      if (typeof value === "boolean") return { ok: true, value }
      issues.push({ path, message: `expected boolean, got ${describeType(value)}` })
      return { ok: false }

    case "a11y": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      if (value.wcagTarget !== undefined && !VALID_WCAG_TARGETS.has(String(value.wcagTarget))) {
        issues.push({ path: `${path}.wcagTarget`, message: 'expected "off", "AA", or "AAA"' })
        ok = false
      }
      if (
        value.enforcement !== undefined &&
        !VALID_WCAG_ENFORCEMENTS.has(String(value.enforcement))
      ) {
        issues.push({ path: `${path}.enforcement`, message: 'expected "warn" or "warn+fix"' })
        ok = false
      }
      if (
        value.highContrast !== undefined &&
        !VALID_HIGH_CONTRAST.has(String(value.highContrast))
      ) {
        issues.push({ path: `${path}.highContrast`, message: 'expected "off", "light", or "dark"' })
        ok = false
      }
      if (
        value.colorblindMode !== undefined &&
        !VALID_COLORBLIND.has(String(value.colorblindMode))
      ) {
        issues.push({
          path: `${path}.colorblindMode`,
          message: 'expected "off", "deuter", "protan", or "tritan"',
        })
        ok = false
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "componentStyles": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      for (const [k, entry] of Object.entries(value)) {
        if (!isPlainObject(entry)) {
          issues.push({
            path: `${path}.${k}`,
            message: `expected object, got ${describeType(entry)}`,
          })
          ok = false
          continue
        }
        if (entry.tonality !== undefined && !VALID_TONALITIES.has(String(entry.tonality))) {
          issues.push({ path: `${path}.${k}.tonality`, message: "invalid tonality value" })
          ok = false
        }
        if (entry.elevation !== undefined && !VALID_ELEVATIONS.has(String(entry.elevation))) {
          issues.push({ path: `${path}.${k}.elevation`, message: "invalid elevation value" })
          ok = false
        }
        if (
          entry.radiusScale !== undefined &&
          (typeof entry.radiusScale !== "number" || !Number.isFinite(entry.radiusScale))
        ) {
          issues.push({ path: `${path}.${k}.radiusScale`, message: "expected finite number" })
          ok = false
        }
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "cursor":
    case "messageDisplay":
      if (isPlainObject(value)) return { ok: true, value }
      issues.push({ path, message: `expected object, got ${describeType(value)}` })
      return { ok: false }

    case "customCss":
      if (typeof value === "string") return { ok: true, value }
      issues.push({ path, message: `expected string, got ${describeType(value)}` })
      return { ok: false }

    case "customCssScope":
      if (typeof value === "string" && VALID_CUSTOM_CSS_SCOPES.has(value)) {
        return { ok: true, value }
      }
      issues.push({ path, message: 'expected "app" or "global"' })
      return { ok: false }

    case "autoMode": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
        issues.push({
          path: `${path}.enabled`,
          message: `expected boolean, got ${describeType(value.enabled)}`,
        })
        ok = false
      }
      if (value.trigger !== undefined && !VALID_AUTO_TRIGGERS.has(String(value.trigger))) {
        issues.push({
          path: `${path}.trigger`,
          message: 'expected "system", "schedule", "sunset", or "wallpaper"',
        })
        ok = false
      }
      if (value.schedule !== undefined) {
        if (!isPlainObject(value.schedule)) {
          issues.push({ path: `${path}.schedule`, message: "expected object" })
          ok = false
        } else {
          if (!isValidHmString(value.schedule.lightAt)) {
            issues.push({ path: `${path}.schedule.lightAt`, message: "expected HH:mm time string" })
            ok = false
          }
          if (!isValidHmString(value.schedule.darkAt)) {
            issues.push({ path: `${path}.schedule.darkAt`, message: "expected HH:mm time string" })
            ok = false
          }
        }
      }
      if (value.location !== undefined) {
        if (!isPlainObject(value.location)) {
          issues.push({ path: `${path}.location`, message: "expected object" })
          ok = false
        } else {
          const lat = value.location.latitude
          const lng = value.location.longitude
          if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) {
            issues.push({
              path: `${path}.location.latitude`,
              message: "expected number in [-90, 90]",
            })
            ok = false
          }
          if (typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180) {
            issues.push({
              path: `${path}.location.longitude`,
              message: "expected number in [-180, 180]",
            })
            ok = false
          }
        }
      }
      if (
        value.snoozeMs !== undefined &&
        (typeof value.snoozeMs !== "number" ||
          !Number.isFinite(value.snoozeMs) ||
          value.snoozeMs < 0)
      ) {
        issues.push({ path: `${path}.snoozeMs`, message: "expected non-negative finite number" })
        ok = false
      }
      if (!ok) return { ok: false }
      // Ephemeral device snooze timestamps never carry across imports.
      const cleaned: Record<string, unknown> = { ...value }
      delete cleaned.lastManualAt
      return { ok: true, value: cleaned }
    }

    case "monacoLink": {
      if (!isPlainObject(value)) {
        issues.push({ path, message: `expected object, got ${describeType(value)}` })
        return { ok: false }
      }
      let ok = true
      if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
        issues.push({ path: `${path}.enabled`, message: "expected boolean" })
        ok = false
      }
      if (value.lockedThemeId !== undefined && typeof value.lockedThemeId !== "string") {
        issues.push({ path: `${path}.lockedThemeId`, message: "expected string" })
        ok = false
      }
      return ok ? { ok: true, value } : { ok: false }
    }

    case "agentFlowMode":
    case "usageDisplayMode": {
      if (!isPlainObject(value) || !VALID_DISPLAY_MODES.has(String(value.mode))) {
        issues.push({
          path: `${path}.mode`,
          message: 'expected "simplified", "standard", or "detailed"',
        })
        return { ok: false }
      }
      return { ok: true, value }
    }
  }
}

function sanitizeAutoModeForExport(
  autoMode: AutoModeSettings,
  includeLocation: boolean
): AutoModeSettings {
  const out: AutoModeSettings = { ...autoMode }
  // `lastManualAt` is a transient per-device 30-min snooze stamp; never export.
  delete out.lastManualAt
  if (!includeLocation) {
    delete out.location
  }
  return out
}

/**
 * Serialise the appearance slice of `settings` to a stable, versioned JSON
 * document. Only keys that are actually present (not `undefined`) are emitted,
 * so a fresh install exports a compact file rather than a wall of defaults.
 */
export function exportAppearanceConfig(
  settings: Partial<AppSettings>,
  options: ExportAppearanceConfigOptions = {}
): string {
  const scopes = options.scopes ?? APPEARANCE_EXPORT_SCOPES
  const includeLocation = options.includeLocation === true
  const allowedKeys = new Set<AppearanceConfigKey>()
  for (const scope of scopes) {
    for (const key of APPEARANCE_EXPORT_SCOPE_KEYS[scope] ?? []) {
      allowedKeys.add(key)
    }
  }

  const picked: AppearanceConfigPatch = {}
  for (const key of APPEARANCE_CONFIG_KEYS) {
    if (!allowedKeys.has(key)) continue
    const val = settings[key]
    if (val === undefined) continue
    if (key === "autoMode" && isPlainObject(val)) {
      picked.autoMode = sanitizeAutoModeForExport(val as AutoModeSettings, includeLocation)
    } else if (key === "darkModeTheme") {
      // Like `activePluginThemeId`, a plugin's theme id means nothing where the
      // plugin is not installed.
      picked.darkModeTheme =
        settings.darkModeTheme?.kind === "plugin" ? null : settings.darkModeTheme
    } else {
      picked[key] = val as never
    }
  }
  const payload: AppearanceConfigFileV1 = {
    $schema: SCHEMA_URL,
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    settings: picked,
  }
  return JSON.stringify(payload, null, 2)
}

export type AppearanceConfigParseResult =
  | { ok: true; patch: AppearanceConfigPatch; ignoredKeys: string[] }
  | { ok: false; error: string; issues: AppearanceValidationIssue[] }

/**
 * Parse and strictly validate a previously-exported appearance config.
 * Unknown keys are ignored for forward-compat, while recognised keys with
 * invalid shapes/types are rejected with field-level path diagnostics.
 */
export function validateAppearanceConfig(text: string): AppearanceConfigParseResult {
  let obj: unknown
  try {
    obj = JSON.parse(text)
  } catch (err) {
    const msg = `Appearance config is not valid JSON: ${(err as Error).message}`
    return { ok: false, error: msg, issues: [{ path: "$", message: msg }] }
  }
  if (!isPlainObject(obj)) {
    const msg = "Appearance config must be an object"
    return { ok: false, error: msg, issues: [{ path: "$", message: msg }] }
  }
  const o = obj as Partial<AppearanceConfigFileV1>
  if (o.formatVersion !== FORMAT_VERSION) {
    const msg = `Unsupported appearance config version: ${String(o.formatVersion)}`
    return { ok: false, error: msg, issues: [{ path: "formatVersion", message: msg }] }
  }
  if (!isPlainObject(o.settings)) {
    const msg = "Appearance config is missing its settings object"
    return { ok: false, error: msg, issues: [{ path: "settings", message: msg }] }
  }

  const src = o.settings as Record<string, unknown>
  const out: AppearanceConfigPatch = {}
  const ignoredKeys: string[] = []
  const issues: AppearanceValidationIssue[] = []

  for (const [key, value] of Object.entries(src)) {
    if (value === undefined) continue
    if (!ALLOWED_KEYS.has(key)) {
      ignoredKeys.push(key)
      continue
    }
    const checked = validateAppearanceKey(key as AppearanceConfigKey, value, issues)
    if (checked.ok) {
      out[key as AppearanceConfigKey] = checked.value as never
    }
  }

  // A file that names a theme without one for dark mode means that theme for
  // both, whatever the reader had paired before.
  if ((out.colorTheme || out.activeCustomThemeId) && out.darkModeTheme === undefined) {
    out.darkModeTheme = null
  }

  if (issues.length > 0) {
    const summary = issues.map((i) => `${i.path}: ${i.message}`).join("; ")
    return { ok: false, error: summary, issues }
  }

  return { ok: true, patch: out, ignoredKeys }
}

/**
 * Parse a previously-exported appearance config back into a validated settings
 * patch the caller can hand to `save()`. Throws `AppearanceConfigValidationError`
 * (an `Error` subclass) on invalid JSON, unsupported version, missing settings,
 * or any recognised key carrying an invalid type/shape.
 */
export function importAppearanceConfig(text: string): AppearanceConfigPatch {
  const result = validateAppearanceConfig(text)
  if (!result.ok) {
    throw new AppearanceConfigValidationError(result.error, result.issues)
  }
  return result.patch
}

/**
 * Sanitise persisted appearance fields loaded from storage so corrupted rows
 * (e.g. from older unvalidated imports or manual DB edits) can never crash
 * boot/hydration or lock the user out of Settings. Invalid keys are dropped
 * back to `undefined` so runtime appliers fall back to safe defaults.
 */
export function sanitizeAppearanceSettingsRow<T extends Partial<AppSettings>>(
  row: T
): { settings: T; repairedKeys: AppearanceConfigKey[] } {
  const repairedKeys: AppearanceConfigKey[] = []
  let copy: Record<string, unknown> | null = null

  for (const key of APPEARANCE_CONFIG_KEYS) {
    const value = row[key]
    if (value === undefined) continue
    const issues: AppearanceValidationIssue[] = []
    const checked = validateAppearanceKey(key, value, issues)
    if (!checked.ok) {
      if (!copy) copy = { ...row }
      if (key === "customThemes" || key === "importedVscodeThemes") {
        copy[key] = []
      } else if (
        key === "activeCustomThemeId" ||
        key === "activeThemePackId" ||
        key === "accentColor"
      ) {
        copy[key] = null
      } else {
        delete copy[key]
      }
      repairedKeys.push(key)
    }
  }

  // Also ensure activeCustomThemeId points to a valid remaining theme if customThemes was repaired.
  if (copy) {
    const themes = copy.customThemes
    if (
      typeof copy.activeCustomThemeId === "string" &&
      (!Array.isArray(themes) ||
        !themes.some((t) => isPlainObject(t) && t.id === copy!.activeCustomThemeId))
    ) {
      copy.activeCustomThemeId = null
      if (!repairedKeys.includes("activeCustomThemeId")) {
        repairedKeys.push("activeCustomThemeId")
      }
    }
  }

  return {
    settings: (copy ?? row) as T,
    repairedKeys,
  }
}

/** Compute field-level before/after entries for an imported patch preview. */
export function diffAppearancePatch(
  current: Partial<AppSettings> | null | undefined,
  patch: AppearanceConfigPatch
): AppearanceConfigDiffEntry[] {
  const base = current ?? {}
  const entries: AppearanceConfigDiffEntry[] = []
  for (const key of Object.keys(patch) as AppearanceConfigKey[]) {
    const before = base[key]
    const after = patch[key]
    const changed = JSON.stringify(before) !== JSON.stringify(after)
    entries.push({ key, changed, before, after })
  }
  return entries
}

/** Count of recognised keys an imported patch will write. Drives the confirm copy. */
export function countConfigKeys(patch: AppearanceConfigPatch): number {
  return Object.keys(patch).length
}
