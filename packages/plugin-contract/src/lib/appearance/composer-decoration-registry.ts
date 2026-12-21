// Unified composer-decoration registry — holds both Cognia's built-in
// declarative decorations (such as `"glacier-frost"`) and plugin-contributed
// `manifest.composerDecorations[]` entries (`plugin-<pluginId>-<id>`).
//
// Pure in-memory + `useSyncExternalStore` snapshot (mirroring
// `wallpaper-bridge.ts` and `density-preset-registry.ts`), so disabling a
// plugin drops its decorations cleanly without mutating user Dexie rows.

import { getPluginPathViolations } from "../plugin/core/plugin-path"
import type { PluginComposerDecorationContribution } from "../../types/plugin/plugin"
import {
  BUILTIN_GLACIER_DECORATION_ID,
  COMPOSER_LOCAL_PARTICLE_PRESETS,
  type ComposerDecorationCornerArt,
  type ComposerDecorationDef,
  type ComposerDecorationLocalParticles,
  type ComposerDecorationTopCap,
  type ComposerLocalParticlePreset,
} from "../../types/appearance/seasonal"
import {
  GLACIER_CORNER_BOTTOM_LEFT,
  GLACIER_CORNER_TOP_RIGHT,
  GLACIER_SNOWDRIFT_CAP,
} from "./glacier-art"

export type DecorationAssetResolver = (pluginRoot: string, relPath: string) => string

const MAX_CORNER_PX = 260
const MIN_CORNER_PX = 16
const MAX_CAP_HEIGHT_PX = 28
const MIN_CAP_HEIGHT_PX = 4
const MAX_CAP_INSET_PX = 32
const MIN_INTENSITY = 0.2
const MAX_INTENSITY = 1.5

const VALID_LOCAL_PRESETS = new Set<string>(COMPOSER_LOCAL_PARTICLE_PRESETS)

function decodeNumericEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
    })
}

/**
 * Safe SVG / image data URL check: decodes numeric entities first (allowing
 * benign `&#39;`/`&#10;` emitted by SVG tools) and blocks DTD/entity expansion,
 * processing instructions (`<?xml-stylesheet`), namespace-prefixed active
 * elements (`<x:script>`, `<x:image>`, `<use>`, `<foreignObject>`, `<animate>`,
 * `<set>`), event handlers (including `<svg/onload=...>`), CSS comments/escapes,
 * non-internal `url(...)` references, and any non-fragment `href`/`src`.
 */
function isSafeSvgPayload(decoded: string): boolean {
  const normalized = decodeNumericEntities(decoded)
  const strippedComments = normalized.replace(/\/\*[\s\S]*?\*\//g, "")
  const lower = strippedComments.toLowerCase()
  if (lower.includes("<!doctype") || lower.includes("<!entity")) return false
  if (lower.includes("<?xml-stylesheet")) return false
  if (
    /<(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|object|embed|use|image|feimage|animate|set|handler|listener|link)\b/i.test(
      strippedComments
    )
  ) {
    return false
  }
  if (lower.includes("@import") || lower.includes("javascript:")) return false
  // Reject CSS backslash escapes inside <style> blocks (e.g. `@\69 mport`, `url(\68 ttps://)`).
  if (/<(?:[a-z0-9_-]+:)?style\b/i.test(strippedComments) && strippedComments.includes("\\")) {
    return false
  }
  if (/[\s/]on[a-z]+\s*=/.test(lower)) return false
  // Any `href` / `xlink:href` / `src` attribute must reference a local `#id` fragment only.
  if (/(?:^|[\s/])(?:[a-z0-9_-]+:)?(?:href|src)\s*=\s*(?:["']\s*)?(?!#)/i.test(strippedComments)) {
    return false
  }
  // Any CSS `url(...)` must reference a local `#id` fragment (e.g. `url(#grad)`).
  for (const match of strippedComments.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/gi)) {
    const target = (match[1] ?? "").trim()
    if (!target.startsWith("#")) return false
  }
  return true
}

function decodeBase64Utf8(base64: string): string | null {
  try {
    if (typeof atob === "function") return atob(base64)
    return Buffer.from(base64, "base64").toString("utf8")
  } catch {
    return null
  }
}

/**
 * Validate a resolved decoration asset URL. Permits safe inline `data:image/*`
 * URLs (with SVG active-content scanning) and contained plugin public mirror
 * paths. Rejects remote HTTP(S) URLs, `blob:`, traversal, and active SVG.
 */
export function isSafeDecorationAssetSrc(
  candidate: string | undefined,
  pluginId?: string
): boolean {
  const value = candidate?.trim()
  if (!value) return false
  const dataMatch = /^data:image\/([a-z0-9.+-]+)(?:;charset=[^;,]+)?(;base64)?,(.*)$/i.exec(value)
  if (dataMatch) {
    const subtype = dataMatch[1]!.toLowerCase()
    const isBase64 = Boolean(dataMatch[2])
    const body = dataMatch[3] ?? ""
    if (subtype === "svg+xml") {
      const decoded = isBase64 ? decodeBase64Utf8(body) : safeDecodeUriComponent(body)
      return decoded !== null && isSafeSvgPayload(decoded)
    }
    return ["png", "jpeg", "jpg", "webp", "gif", "avif"].includes(subtype)
  }
  if (!pluginId) return false
  const encodedId = encodeURIComponent(pluginId)
  const mirror = [
    `/plugins/${encodedId}/`,
    `/_cognia/builtin-plugins/${encodedId}/resources/`,
  ].find((prefix) => value.startsWith(prefix))
  if (!mirror) return false
  const rest = value.slice(mirror.length)
  return rest.length > 0 && getPluginPathViolations(rest).length === 0
}

function safeDecodeUriComponent(input: string): string | null {
  try {
    return decodeURIComponent(input)
  } catch {
    return null
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function resolveMaybeAsset(
  candidate: string,
  pluginId: string,
  pluginRoot: string,
  resolveAsset: DecorationAssetResolver
): string {
  const trimmed = candidate.trim()
  const resolved = trimmed.startsWith("data:") ? trimmed : resolveAsset(pluginRoot, trimmed)
  if (!isSafeDecorationAssetSrc(resolved, pluginId)) {
    throw new Error(`Unsafe or disallowed composer decoration asset: "${candidate}"`)
  }
  return resolved
}

const SAFE_CSS_COLOR_RE =
  /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\([^();{}<>\\\r\n]+\)|[a-z]{3,20})$/i

export function isSafeCssColor(value: unknown): value is string {
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 120) return false
  if (/(?:url|var|expression)\s*\(/i.test(trimmed)) return false
  return SAFE_CSS_COLOR_RE.test(trimmed)
}

/** Built-in declarative decorations available out of the box (including Glacier Winter). */
export const BUILTIN_COMPOSER_DECORATIONS: readonly ComposerDecorationDef[] = [
  {
    id: BUILTIN_GLACIER_DECORATION_ID,
    name: "Glacier Frost",
    source: "builtin",
    corners: {
      topRight: { ...GLACIER_CORNER_TOP_RIGHT },
      bottomLeft: { ...GLACIER_CORNER_BOTTOM_LEFT },
    },
    topRimCap: { ...GLACIER_SNOWDRIFT_CAP },
    localParticles: {
      preset: "snow",
      intensity: 1,
      color: { light: "#5da8dc", dark: "#e6f5ff" },
      allowHoverHide: true,
    },
    focusGlowColor: {
      light: "rgba(14, 134, 198, 0.28)",
      dark: "rgba(88, 199, 243, 0.34)",
    },
  },
]

const BUILTIN_BY_ID = new Map<string, ComposerDecorationDef>(
  BUILTIN_COMPOSER_DECORATIONS.map((entry) => [entry.id, entry])
)

const pluginRegistry = new Map<string, ComposerDecorationDef>()
const listeners = new Set<() => void>()
let snapshot: ComposerDecorationDef[] | null = null

function notify(): void {
  snapshot = null
  for (const fn of listeners) {
    try {
      fn()
    } catch (err) {
      console.warn("Composer decoration registry listener threw:", err)
    }
  }
}

export function composerDecorationPluginKey(pluginId: string, contributionId: string): string {
  return `plugin-${pluginId}-${contributionId}`
}

export function contributionToComposerDecoration(input: {
  pluginId: string
  pluginRoot: string
  contribution: PluginComposerDecorationContribution
  resolveAsset: DecorationAssetResolver
}): ComposerDecorationDef {
  const { pluginId, pluginRoot, contribution, resolveAsset } = input
  const id = contribution.id?.trim()
  const name = contribution.name?.trim()
  if (!id || !name) {
    throw new Error("Composer decoration contribution missing id or name")
  }

  let corners: ComposerDecorationDef["corners"]
  if (contribution.corners) {
    const resolvedCorners: NonNullable<ComposerDecorationDef["corners"]> = {}
    for (const slot of ["topRight", "bottomLeft"] as const) {
      const art = contribution.corners[slot]
      if (!art) continue
      const parsed: ComposerDecorationCornerArt = {
        light: resolveMaybeAsset(art.light, pluginId, pluginRoot, resolveAsset),
        dark: resolveMaybeAsset(art.dark, pluginId, pluginRoot, resolveAsset),
        width: clamp(art.width, MIN_CORNER_PX, MAX_CORNER_PX),
        height: clamp(art.height, MIN_CORNER_PX, MAX_CORNER_PX),
      }
      resolvedCorners[slot] = parsed
    }
    if (resolvedCorners.topRight || resolvedCorners.bottomLeft) {
      corners = resolvedCorners
    }
  }

  let topRimCap: ComposerDecorationTopCap | undefined
  if (contribution.topRimCap) {
    const cap = contribution.topRimCap
    topRimCap = {
      light: resolveMaybeAsset(cap.light, pluginId, pluginRoot, resolveAsset),
      dark: resolveMaybeAsset(cap.dark, pluginId, pluginRoot, resolveAsset),
      heightPx: clamp(cap.heightPx, MIN_CAP_HEIGHT_PX, MAX_CAP_HEIGHT_PX),
      insetPx: cap.insetPx === undefined ? 10 : clamp(cap.insetPx, 0, MAX_CAP_INSET_PX),
      scaleWithContext: cap.scaleWithContext === true,
    }
  }

  let localParticles: ComposerDecorationLocalParticles | undefined
  if (contribution.localParticles) {
    const lp = contribution.localParticles
    if (!VALID_LOCAL_PRESETS.has(lp.preset)) {
      throw new Error(`Unsupported composer local particle preset: "${String(lp.preset)}"`)
    }
    const color =
      lp.color && isSafeCssColor(lp.color.light) && isSafeCssColor(lp.color.dark)
        ? { light: lp.color.light.trim(), dark: lp.color.dark.trim() }
        : undefined
    localParticles = {
      preset: lp.preset as ComposerLocalParticlePreset,
      intensity: lp.intensity === undefined ? 1 : clamp(lp.intensity, MIN_INTENSITY, MAX_INTENSITY),
      ...(color ? { color } : {}),
      allowHoverHide: lp.allowHoverHide !== false,
    }
  }

  const focusGlowColor =
    contribution.focusGlowColor &&
    isSafeCssColor(contribution.focusGlowColor.light) &&
    isSafeCssColor(contribution.focusGlowColor.dark)
      ? {
          light: contribution.focusGlowColor.light.trim(),
          dark: contribution.focusGlowColor.dark.trim(),
        }
      : undefined

  return {
    id: composerDecorationPluginKey(pluginId, id),
    name,
    source: "plugin",
    pluginId,
    contributionId: id,
    ...(corners ? { corners } : {}),
    ...(topRimCap ? { topRimCap } : {}),
    ...(localParticles ? { localParticles } : {}),
    ...(focusGlowColor ? { focusGlowColor } : {}),
  }
}

export interface ApplyPluginComposerDecorationsArgs {
  pluginId: string
  pluginRoot: string
  decorations: ReadonlyArray<PluginComposerDecorationContribution>
  resolveAsset: DecorationAssetResolver
}

export interface ApplyPluginComposerDecorationsResult {
  registered: string[]
  rejected: Array<{ contributionId: string; reason: string }>
}

export function applyPluginComposerDecorations(
  args: ApplyPluginComposerDecorationsArgs
): ApplyPluginComposerDecorationsResult {
  revertPluginComposerDecorations(args.pluginId, { silent: true })
  const registered: string[] = []
  const rejected: Array<{ contributionId: string; reason: string }> = []

  for (const contribution of args.decorations) {
    try {
      const def = contributionToComposerDecoration({
        pluginId: args.pluginId,
        pluginRoot: args.pluginRoot,
        contribution,
        resolveAsset: args.resolveAsset,
      })
      pluginRegistry.set(def.id, def)
      registered.push(def.id)
    } catch (err) {
      rejected.push({
        contributionId: (contribution as { id?: string }).id ?? "<unknown>",
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  notify()
  return { registered, rejected }
}

export function revertPluginComposerDecorations(
  pluginId: string,
  options: { silent?: boolean } = {}
): number {
  let removed = 0
  for (const [k, def] of pluginRegistry) {
    if (def.pluginId === pluginId) {
      pluginRegistry.delete(k)
      removed += 1
    }
  }
  if (removed > 0 && !options.silent) notify()
  return removed
}

export function listComposerDecorations(): ComposerDecorationDef[] {
  if (!snapshot) {
    snapshot = [...BUILTIN_COMPOSER_DECORATIONS, ...pluginRegistry.values()]
  }
  return snapshot
}

export function getComposerDecoration(
  id: string | null | undefined
): ComposerDecorationDef | undefined {
  if (!id) return undefined
  return BUILTIN_BY_ID.get(id) ?? pluginRegistry.get(id)
}

export function resolveComposerDecorationId(rawId: string, pluginId?: string): string | null {
  if (BUILTIN_BY_ID.has(rawId)) return rawId
  if (pluginRegistry.has(rawId)) return rawId
  if (pluginId) {
    const namespaced = composerDecorationPluginKey(pluginId, rawId)
    if (pluginRegistry.has(namespaced)) return namespaced
  }
  return null
}

export function subscribeComposerDecorations(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function __resetComposerDecorationsForTesting(): void {
  pluginRegistry.clear()
  listeners.clear()
  snapshot = null
}
