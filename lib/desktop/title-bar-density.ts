/**
 * How much of the title bar fits.
 *
 * Two inputs, for two kinds of content. A customizable segment declares a
 * window-size floor (`minWidth`) and folds into its zone's "…" menu below it:
 * that is the tier. The Windows / Linux menubar has no declared size — its
 * width is its labels', in the language and font size in use — so it folds by
 * measurement: whether the bar keeps a usable centre beside it.
 *
 * Everything in the bar is sized in `rem`, so both rules scale with the root
 * font size: 1280px at a 20px root font holds what 1024px holds at 16px.
 *
 * The bar spans the whole window, so the viewport width *is* the bar width;
 * `hooks/desktop/use-title-bar-tier.ts` reads it through media queries built by
 * {@link titleBarTierQueries}.
 */

import type { BarItemMinWidth } from "@cognia/plugin-contract/types/shell/bars"

/** Narrowest first. */
export type TitleBarTier = "minimal" | "compact" | "medium" | "regular" | "wide"

const TIER_RANK: Record<TitleBarTier, number> = {
  minimal: 0,
  compact: 1,
  medium: 2,
  regular: 3,
  wide: 4,
}

/** The root font size the widths below are written for. */
export const TITLE_BAR_BASE_REM_PX = 16

/**
 * The widest window each tier below `wide` covers, in CSS px (inclusive) at the
 * base font size. 1024 / 1280 are the Tailwind `lg` / `xl` floors the segments'
 * `minWidth` names. `minimal` is where not even the icon buttons all fit beside
 * the window controls, so every zone keeps its essential alone.
 */
export const TITLE_BAR_TIER_MAX_PX = {
  minimal: 560,
  compact: 760,
  medium: 1023.98,
  regular: 1279.98,
} as const

const BOUNDED_TIERS = ["minimal", "compact", "medium", "regular"] as const

/**
 * Media queries for the tiers below `wide`, narrowest first, for a root font
 * `scale` times the base size.
 */
export function titleBarTierQueries(scale = 1): readonly (readonly [TitleBarTier, string])[] {
  return BOUNDED_TIERS.map(
    (tier) => [tier, `(max-width: ${TITLE_BAR_TIER_MAX_PX[tier] * scale}px)`] as const
  )
}

/** The tier a segment's `minWidth` floor needs. */
const FLOOR_TIER: Record<BarItemMinWidth, TitleBarTier> = { lg: "regular", xl: "wide" }

/** Whether a segment with this floor fits in the bar at `tier`. */
export function fitsTier(minWidth: BarItemMinWidth | undefined, tier: TitleBarTier): boolean {
  return !minWidth || TIER_RANK[tier] >= TIER_RANK[FLOOR_TIER[minWidth]]
}

/**
 * The narrowest centre the full menubar may leave, at the base font size: the
 * history arrows and a search field (or a conversation title) that still reads
 * as one, with bar left over to drag the window by.
 */
export const MENUBAR_CENTRE_MIN_PX = 320

/**
 * Whether the Windows / Linux menubar folds into the hamburger: only when
 * drawing it in full would leave the centre less than
 * {@link MENUBAR_CENTRE_MIN_PX}. Neither the window's size nor a projected
 * column header folds it on its own.
 *
 * `centrePx` is the centre beside the *full* menubar
 * (`computeTitleBarGeometry`), so the answer does not change what it was
 * computed from. `null` before the bar has been measured: the tier answers.
 */
export function menubarFolds({
  tier,
  centrePx,
  scale = 1,
}: {
  tier: TitleBarTier
  centrePx: number | null
  scale?: number
}): boolean {
  if (centrePx === null) return TIER_RANK[tier] <= TIER_RANK.compact
  return centrePx < MENUBAR_CENTRE_MIN_PX * scale
}

/**
 * Beside a projected chat header, the bar's navigation (history, workspace)
 * folds into its "…" menu below the `lg` floor, leaving search alone.
 */
export function navigationFolds(tier: TitleBarTier): boolean {
  return TIER_RANK[tier] < TIER_RANK.regular
}
