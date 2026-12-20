/**
 * Where the session summary goes, as a pure function of the chat stage and the
 * right workbench state (`O4`).
 *
 * - When the right Context Workbench is collapsed AND the chat stage is wide
 *   enough (`>= SUMMARY_DOCK_MIN_STAGE_PX`), the summary docks beside the
 *   conversation as a calm 280px Codex-style right sidebar (a real layout
 *   sibling, never overlapping messages).
 * - When the right Context Workbench expands — or the stage is narrower than
 *   the dock threshold (split panes, narrow windows, embedded hosts) — it
 *   yields the right column immediately and falls back to the header-triggered
 *   popover card.
 */

/** The card's width when rendered as a popover. */
export const SUMMARY_CARD_WIDTH_PX = 288
/** The docked Codex-style right sidebar width (`O4`). */
export const SUMMARY_DOCK_WIDTH_PX = 280
/** Minimum chat-stage width to dock the 280px right summary sidebar cleanly. */
export const SUMMARY_DOCK_MIN_STAGE_PX = 960
/** Space kept between a popover card and the stage's edges. */
export const SUMMARY_CARD_MARGIN_PX = 16
/** The chat column's max width in rem — `chatColumnClass` (`max-w-[52rem]`). */
export const CHAT_COLUMN_MAX_REM = 52

export type SummaryCardMode = "dock" | "popover"

export interface SummaryCardPlacement {
  mode: SummaryCardMode
  /** Rendered width: the docked width, full card width, or what the stage leaves. */
  width: number
}

export interface SummaryCardPlacementOptions {
  /** True while the right Artifact / Context Workbench dock is expanded. */
  workbenchOpen?: boolean
}

export function summaryCardPlacement(
  stageWidth: number,
  _columnMaxWidth: number,
  options?: SummaryCardPlacementOptions
): SummaryCardPlacement {
  const popoverWidth = Math.max(
    0,
    Math.min(SUMMARY_CARD_WIDTH_PX, stageWidth - SUMMARY_CARD_MARGIN_PX)
  )
  // An unmeasured stage (0 on the first frame, or a host without a stage host)
  // never docks: docking is a layout claim that has to be measured.
  if (stageWidth <= 0) return { mode: "popover", width: SUMMARY_CARD_WIDTH_PX }
  if (options?.workbenchOpen) return { mode: "popover", width: popoverWidth }
  if (stageWidth >= SUMMARY_DOCK_MIN_STAGE_PX) {
    return { mode: "dock", width: SUMMARY_DOCK_WIDTH_PX }
  }
  return { mode: "popover", width: popoverWidth }
}
