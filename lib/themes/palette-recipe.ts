/**
 * How a built-in palette is made.
 *
 * Every palette uses the stylesheet default's own lightness steps: page, card,
 * hover fill, selected fill, hairline, secondary text. A palette changes hue
 * and chroma on that ladder, never the steps, so the app keeps its depth
 * whichever one is on. Two entry points share the same finishing rules:
 *
 *  - {@link tintedPalette} builds both modes from a surface hue and a primary
 *    colour. {@link recipeSeed} feeds it from the palette editor's sliders and
 *    from a wallpaper's hues.
 *  - {@link classicPalette} puts a community theme's published hexes on the
 *    same roles, one mode at a time.
 *
 * The finishing rules, in {@link finish}:
 *
 *  - `accent`, `muted`, `secondary` and `sidebarAccent` are hover and selection
 *    fills all over the app, so they stay quiet. The vivid hue belongs to
 *    `primary`.
 *  - Ink on the primary fill is white or near-black for good. When the pair
 *    reads badly the fill gives way, never the ink, so a button does not flip
 *    from white to black text between two neighbouring palettes.
 *  - A switch or a radio is told from the page by its fill alone, so `primary`
 *    keeps 3:1 against the background.
 */
import { clampChroma, converter, formatHex, interpolate, parse, wcagContrast } from "culori"
import type { CustomThemeRecipe, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"

export type PaletteVariant = "light" | "dark"
/** Lightness, chroma, hue. */
export type Oklch = readonly [l: number, c: number, h: number]

/** A palette in one mode: the 27 base tokens plus link, mark and the chart set. */
export type PaletteColors = ThemeColors

const toOklch = converter("oklch")

export function oklchHex(l: number, c: number, h = 0): string {
  return formatHex(clampChroma({ mode: "oklch", l, c, h }, "oklch")) ?? "#000000"
}

export function oklchOf(color: string): { l: number; c: number; h: number } {
  const parsed = parse(color)
  const value = parsed ? toOklch(parsed) : undefined
  return { l: value?.l ?? 0, c: value?.c ?? 0, h: value?.h ?? 0 }
}

function mixOklab(a: string, b: string, amount: number): string {
  return formatHex(interpolate([a, b], "oklab")(amount)) ?? a
}

/** The first step away from `against` at which `color` reads at `target` on all of it. */
function reach(color: string, against: readonly string[], target: number): string {
  const reads = (hex: string) => against.every((surface) => wcagContrast(hex, surface) >= target)
  if (reads(color)) return color
  const { l, c, h } = oklchOf(color)
  const step = oklchOf(against[0]).l > 0.5 ? -0.008 : 0.008
  let hex = color
  for (let next = l + step; next > 0 && next < 1; next += step) {
    hex = oklchHex(next, c, h)
    if (reads(hex)) break
  }
  return hex
}

/** The steps {@link finish} turns into tokens. */
interface PaletteSurfaces {
  background: string
  card: string
  popover: string
  /** Hover, muted and secondary fills. */
  fill: string
  /** The selected row in a list. */
  select: string
  sidebar: string
  border: string
  input: string
  foreground: string
  dim: string
}

interface PaletteAccents {
  primary: string
  onPrimary?: string
  link?: string
  destructive: string
  mark: string
  charts: readonly string[]
}

function finish(
  variant: PaletteVariant,
  surfaces: PaletteSurfaces,
  accents: PaletteAccents
): PaletteColors {
  const { background, card, popover, fill, select, sidebar, border, input } = surfaces
  const reading = [background, fill, select, card, sidebar]
  const foreground = reach(surfaces.foreground, reading, 6.5)
  const mutedForeground = reach(surfaces.dim, reading, 4.5)
  const destructiveForeground =
    wcagContrast("#ffffff", accents.destructive) >= 4.5 ? "#ffffff" : oklchHex(0.19, 0.03, 20)
  const { primary, primaryForeground, ring } = primaryTokens(
    variant,
    accents.primary,
    background,
    accents.onPrimary
  )
  const [chart1, chart2, chart3, chart4, chart5] = accents.charts
  return {
    background,
    foreground,
    card,
    cardForeground: foreground,
    popover,
    popoverForeground: foreground,
    primary,
    primaryForeground,
    secondary: fill,
    secondaryForeground: foreground,
    muted: fill,
    mutedForeground,
    accent: fill,
    accentForeground: foreground,
    destructive: reach(accents.destructive, [destructiveForeground], 4.5),
    destructiveForeground,
    border,
    input,
    ring,
    sidebar,
    sidebarForeground: foreground,
    sidebarPrimary: primary,
    sidebarPrimaryForeground: primaryForeground,
    sidebarAccent: select,
    sidebarAccentForeground: foreground,
    sidebarBorder: border,
    sidebarRing: ring,
    link: reach(accents.link ?? primary, [background, card, fill], 4.5),
    mark: accents.mark,
    chart1,
    chart2,
    chart3,
    chart4,
    chart5,
  }
}

function primaryTokens(
  variant: PaletteVariant,
  color: string,
  background: string,
  ink?: string
): Pick<ThemeColors, "primary" | "primaryForeground" | "ring"> {
  const primaryForeground =
    ink ??
    (variant === "light" || wcagContrast("#ffffff", color) >= 4.5
      ? "#ffffff"
      : oklchHex(0.19, 0.02, oklchOf(color).h))
  const primary = reach(reach(color, [primaryForeground], 4.5), [background], 3)
  return { primary, primaryForeground, ring: mixOklab(primary, background, 0.35) }
}

const CHART_TURNS = [0, 75, 155, 215, 290] as const
const CHART_LIGHTNESS = {
  light: [0.56, 0.66, 0.46, 0.72, 0.58],
  dark: [0.74, 0.82, 0.66, 0.86, 0.7],
} as const

function chartColors(hue: number, variant: PaletteVariant): string[] {
  return CHART_TURNS.map((turn, index) =>
    oklchHex(CHART_LIGHTNESS[variant][index], 0.13, (hue + turn) % 360)
  )
}

/** What a tinted palette is made from. Small enough to edit with a few sliders. */
export interface PaletteSeed {
  /** Hue of the surfaces. */
  hue: number
  /** How strongly the surfaces carry that hue. 0 is grey, 1 the usual amount. */
  tint: number
  light: Oklch
  dark: Oklch
  /** Link hue and chroma, when links should not follow the primary colour. */
  link?: { hue: number; chroma: number }
  /** Dark ink on the primary fill in both modes, for yellows. */
  darkInk?: boolean
  /** True black page in dark mode. */
  black?: boolean
}

const DESTRUCTIVE = { light: "#c92a2a", dark: "#f87171" } as const
/** Below this chroma the primary colour has no hue worth spreading. */
const COLOURLESS = 0.04
const DEFAULT_LINK_HUE = 255

type Step = readonly [l: number, c: number]
type Ladder = Record<keyof PaletteSurfaces, Step>

const LIGHT_LADDER: Ladder = {
  background: [0.99, 0.0035],
  card: [1, 0],
  popover: [1, 0],
  fill: [0.964, 0.0105],
  select: [0.938, 0.018],
  sidebar: [0.967, 0.009],
  border: [0.935, 0.0125],
  input: [0.905, 0.016],
  foreground: [0.2, 0.018],
  dim: [0.5, 0.024],
}
const DARK_LADDER: Ladder = {
  background: [0.168, 0.0095],
  card: [0.208, 0.0115],
  popover: [0.228, 0.0125],
  fill: [0.255, 0.015],
  select: [0.288, 0.0195],
  sidebar: [0.195, 0.0105],
  border: [0.282, 0.0145],
  input: [0.345, 0.0185],
  foreground: [0.965, 0.0065],
  dim: [0.715, 0.019],
}
const BLACK_LADDER: Ladder = {
  background: [0, 0],
  card: [0.165, 0.004],
  popover: [0.19, 0.004],
  fill: [0.225, 0.006],
  select: [0.262, 0.008],
  sidebar: [0.13, 0.003],
  border: [0.26, 0.006],
  input: [0.33, 0.008],
  foreground: [0.97, 0.003],
  dim: [0.71, 0.01],
}

export function tintedPalette(seed: PaletteSeed, variant: PaletteVariant): PaletteColors {
  const ladder = variant === "light" ? LIGHT_LADDER : seed.black ? BLACK_LADDER : DARK_LADDER
  const surfaces = Object.fromEntries(
    Object.entries(ladder).map(([role, [l, c]]) => [role, oklchHex(l, c * seed.tint, seed.hue)])
  ) as unknown as PaletteSurfaces

  const [l, c, h] = seed[variant]
  const darkInk = seed.darkInk === true || (variant === "dark" && l > 0.6)
  const coloured = c > COLOURLESS
  const linkLightness = variant === "light" ? 0.5 : 0.79
  const link = seed.link
    ? oklchHex(linkLightness, seed.link.chroma, seed.link.hue)
    : coloured
      ? oklchHex(linkLightness, Math.max(c * 0.95, 0.08), h)
      : oklchHex(variant === "light" ? 0.52 : 0.76, 0.12, DEFAULT_LINK_HUE)

  return finish(variant, surfaces, {
    primary: oklchHex(l, c, h),
    onPrimary: darkInk ? oklchHex(0.19, Math.min(0.04, c * 0.3), h) : "#ffffff",
    link,
    destructive: DESTRUCTIVE[variant],
    mark: oklchHex(variant === "light" ? 0.87 : 0.72, 0.15, 95),
    charts: chartColors(coloured ? h : (seed.link?.hue ?? DEFAULT_LINK_HUE), variant),
  })
}

/** The ranges the editor's sliders offer, and what a stored recipe is held to. */
export const RECIPE_LIMITS = {
  primaryHue: 360,
  primaryChroma: 0.2,
  surfaceHue: 360,
  tint: 2.4,
} as const satisfies CustomThemeRecipe

export function isPaletteRecipe(value: unknown): value is CustomThemeRecipe {
  if (typeof value !== "object" || value === null) return false
  return Object.entries(RECIPE_LIMITS).every(([key, max]) => {
    const n = (value as Record<string, unknown>)[key]
    return typeof n === "number" && n >= 0 && n <= max
  })
}

/**
 * The seed behind a recipe. A colourless primary slides towards near-black by
 * day and near-white by night, because a mid grey button looks disabled.
 */
export function recipeSeed(recipe: CustomThemeRecipe): PaletteSeed {
  const { primaryHue, primaryChroma, surfaceHue, tint } = recipe
  const strength = Math.min(1, primaryChroma / 0.09)
  const yellow = primaryChroma > COLOURLESS && isYellow(primaryHue)
  return {
    hue: surfaceHue,
    tint,
    light: [yellow ? 0.76 : 0.24 + 0.26 * strength, primaryChroma, primaryHue],
    dark: [0.93 - 0.13 * strength, primaryChroma * 0.85, primaryHue],
    darkInk: yellow,
  }
}

/** One mode of a community theme, in its own published hexes. */
export interface ClassicColors {
  bg: string
  raised: string
  side: string
  fill: string
  select: string
  line: string
  /** Control edge. Defaults to `line`. */
  input?: string
  fg: string
  dim: string
  primary: string
  onPrimary?: string
  link: string
  red: string
  mark: string
  charts: readonly string[]
}

export function classicPalette(colors: ClassicColors, variant: PaletteVariant): PaletteColors {
  return finish(
    variant,
    {
      background: colors.bg,
      card: colors.raised,
      popover: colors.raised,
      fill: colors.fill,
      select: colors.select,
      sidebar: colors.side,
      border: colors.line,
      input: colors.input ?? colors.line,
      foreground: colors.fg,
      dim: colors.dim,
    },
    { ...colors, destructive: colors.red }
  )
}

/** Yellows and oranges that stay recognisable only under dark ink. */
function isYellow(hue: number): boolean {
  return hue > 62 && hue < 118
}

/**
 * Put one accent colour on a palette: buttons, links, focus rings, the sidebar
 * marker and the first chart series. Surfaces and hover fills stay as they are.
 *
 * The colour is tuned per mode rather than painted verbatim: a deep fill under
 * white ink by day, a light fill under dark ink by night.
 */
export function withAccentColor(
  colors: ThemeColors,
  accent: string | null | undefined,
  variant: PaletteVariant
): ThemeColors {
  if (!accent || !parse(accent)) return colors
  const { l, c, h } = oklchOf(accent)
  const chroma = Math.min(c, 0.2)
  const fill =
    variant === "dark"
      ? oklchHex(Math.max(l, 0.76), Math.min(chroma, 0.15), h)
      : isYellow(h)
        ? oklchHex(0.72, chroma, h)
        : oklchHex(Math.min(l, 0.58), chroma, h)
  const ink = variant === "dark" || isYellow(h) ? oklchHex(0.19, 0.03, h) : "#ffffff"
  const { primary, primaryForeground, ring } = primaryTokens(variant, fill, colors.background, ink)
  return {
    ...colors,
    primary,
    primaryForeground,
    ring,
    sidebarPrimary: primary,
    sidebarPrimaryForeground: primaryForeground,
    sidebarRing: ring,
    link: reach(
      oklchHex(variant === "light" ? 0.5 : 0.8, Math.min(chroma, 0.15), h),
      [colors.background, colors.card, colors.muted],
      4.5
    ),
    chart1: primary,
  }
}
