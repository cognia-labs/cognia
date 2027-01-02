import { isPaletteRecipe } from "@/lib/themes/palette-recipe"
import { pickKnownTokens } from "./theme-token-catalog"
import type { CustomTheme, CustomThemeRecipe } from "@cognia/plugin-contract/types/plugin/plugin"

const SCHEMA_URL = "https://cognia.dev/schemas/custom-theme/v1.json"
const FORMAT_VERSION = "v1"

interface ThemeJsonV1 {
  $schema: typeof SCHEMA_URL
  formatVersion: typeof FORMAT_VERSION
  name: string
  baseVariant: "light" | "dark"
  derivedVariant?: "light" | "dark"
  tokens: { light: Record<string, string>; dark: Record<string, string> }
  /** The editor's sliders, for a palette made with them. */
  recipe?: CustomThemeRecipe
  /**
   * Extra custom properties a CSS-var plugin theme contributed that no token
   * covers. Dropped on the floor before — so exporting a plugin-derived theme
   * and importing it back produced a visibly different theme.
   */
  cssVars?: Record<string, string>
  /** Where the theme came from. Metadata only; badging, not behaviour. */
  sourcePluginId?: string
  exportedAt: string // ISO 8601
}

/**
 * Serialise a CustomTheme to a stable, versioned JSON document.
 *
 * - Always emits the dual-variant `tokens.{light, dark}` shape; a theme
 *   without both variants throws.
 * - Strips internal `id` (importers assign a fresh one).
 * - Output is pretty-printed for human inspection / diff-friendly storage.
 */
export function exportThemeToJson(theme: CustomTheme): string {
  if (!theme.tokens || !theme.tokens.light || !theme.tokens.dark) {
    throw new Error("Theme has no dual-variant tokens to export.")
  }
  const baseVariant: "light" | "dark" = theme.baseVariant ?? "light"
  const payload: ThemeJsonV1 = {
    $schema: SCHEMA_URL,
    formatVersion: FORMAT_VERSION,
    name: theme.name,
    baseVariant,
    ...(theme.derivedVariant ? { derivedVariant: theme.derivedVariant } : {}),
    tokens: {
      light: theme.tokens.light as unknown as Record<string, string>,
      dark: theme.tokens.dark as unknown as Record<string, string>,
    },
    ...(theme.recipe ? { recipe: theme.recipe } : {}),
    ...(theme.cssVars && Object.keys(theme.cssVars).length > 0 ? { cssVars: theme.cssVars } : {}),
    ...(theme.sourcePluginId ? { sourcePluginId: theme.sourcePluginId } : {}),
    exportedAt: new Date().toISOString(),
  }
  return JSON.stringify(payload, null, 2)
}

/**
 * Parse a previously-exported theme JSON back into a partial CustomTheme
 * (no id — caller assigns one via `createCustomTheme`).
 *
 * Token maps are filtered through the catalog. The file is user-supplied and
 * these values end up in `style.setProperty` calls, so an unrecognised key is
 * dropped rather than carried. A file written against the original 27-token
 * format imports unchanged: the missing 29 resolve at read time.
 *
 * Throws on:
 * - Non-object input.
 * - Missing or malformed `tokens.{light, dark}`.
 * - Missing `baseVariant` (we don't infer from token contents because that
 *   would silently accept malformed exports).
 */
export function importThemeFromJson(text: string): Omit<CustomTheme, "id"> {
  let obj: unknown
  try {
    obj = JSON.parse(text)
  } catch (err) {
    throw new Error(`Theme JSON is invalid: ${(err as Error).message}`)
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new Error("Theme JSON must be an object")
  }
  const o = obj as Partial<ThemeJsonV1>
  if (o.formatVersion !== FORMAT_VERSION) {
    throw new Error(`Unsupported theme formatVersion: ${String(o.formatVersion)}`)
  }
  if (!isPlainObject(o.tokens)) {
    throw new Error("Theme JSON missing tokens")
  }
  if (!isPlainObject(o.tokens.light) || !isPlainObject(o.tokens.dark)) {
    throw new Error("Theme JSON missing tokens.light or tokens.dark")
  }
  if (o.baseVariant !== "light" && o.baseVariant !== "dark") {
    throw new Error("Theme JSON missing or invalid baseVariant")
  }
  const light = pickKnownTokens(o.tokens.light)
  const dark = pickKnownTokens(o.tokens.dark)
  if (Object.keys(light).length === 0 || Object.keys(dark).length === 0) {
    throw new Error("Theme JSON contains no recognised color tokens in tokens.light or tokens.dark")
  }
  const baseVariant = o.baseVariant
  return {
    name: typeof o.name === "string" && o.name.length > 0 ? o.name : "Imported Theme",
    baseVariant,
    ...(o.derivedVariant === "light" || o.derivedVariant === "dark"
      ? { derivedVariant: o.derivedVariant }
      : {}),
    tokens: {
      light,
      dark,
    } as never,
    ...(isPaletteRecipe(o.recipe) ? { recipe: o.recipe } : {}),
    ...(isCssVarMap(o.cssVars) ? { cssVars: o.cssVars } : {}),
    ...(typeof o.sourcePluginId === "string" ? { sourcePluginId: o.sourcePluginId } : {}),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * A `--name: value` map of strings and nothing else. Names must look like
 * custom properties for the same reason token keys are filtered: whatever
 * survives here is written straight onto `document.documentElement`.
 */
function isCssVarMap(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return false
  return entries.every(
    ([name, v]) => /^--[a-zA-Z][\w-]*$/.test(name) && typeof v === "string" && v.length > 0
  )
}
