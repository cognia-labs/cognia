/**
 * Reusable scrollable document viewport body and key-navigation helper shared
 * by the TUI's document pagers (`DocumentViewer`, `ConfirmOverlay`,
 * `PlanApprovalOverlay`, and `PermissionOverlay` reading mode).
 */
import React from "react"
import { Box, Text, type Key } from "ink"

import type { TerminalLine } from "../render/terminal-block"
import { useTheme } from "../theme/context"
import { maxScroll } from "./document-view"
import { defaultStyleColors, TerminalSpans, type TerminalStyleColors } from "./TerminalSpans"

export type DocumentScrollKey = Partial<
  Pick<Key, "upArrow" | "downArrow" | "pageUp" | "pageDown" | "ctrl" | "meta">
>

export interface DocumentScrollKeyOptions {
  /** Current clamped top row index. */
  start: number
  /** Total number of wrapped lines in the document. */
  total: number
  /** Visible viewport height in rows. */
  viewport: number
  /** Relative scroll handler (e.g. `delta => setScroll(clampScroll(...))`). */
  move: (delta: number) => void
  /** Absolute scroll handler used by `g`/`G`. Falls back to `move(target - start)`. */
  setScroll?: (next: number) => void
}

/**
 * Pure key-scroll dispatcher covering `↑`/`↓` (1 row), `PgUp`/`b` (page up),
 * `PgDn`/`Space` (page down), `g` (top), and `G` (bottom). Returns `true` when
 * the key was handled so callers can short-circuit their input handler.
 */
export function applyDocumentScrollKey(
  input: string,
  key: DocumentScrollKey,
  { start, total, viewport, move, setScroll }: DocumentScrollKeyOptions
): boolean {
  if (key.upArrow) {
    move(-1)
    return true
  }
  if (key.downArrow) {
    move(1)
    return true
  }
  const unmodified = !key.ctrl && !key.meta
  if (key.pageUp || (unmodified && input === "b")) {
    move(-viewport)
    return true
  }
  if (key.pageDown || (unmodified && input === " ")) {
    move(viewport)
    return true
  }
  if (unmodified && input === "g") {
    if (setScroll) setScroll(0)
    else move(-start)
    return true
  }
  if (unmodified && input === "G") {
    const bottom = maxScroll(total, viewport)
    if (setScroll) setScroll(bottom)
    else move(bottom - start)
    return true
  }
  return false
}

export interface ScrollableDocumentBodyProps {
  lines: readonly TerminalLine[]
  /** First visible row index. */
  start: number
  /** Maximum rows to slice from `lines` starting at `start`. */
  viewport: number
  /** Explicit Yoga box height (sets `flexShrink={0}` when supplied). Omit to
   * let short documents shrink-wrap naturally. */
  height?: number
  /** Semantic style → color map; defaults to `defaultStyleColors(theme, { plain: undefined })`. */
  colors?: TerminalStyleColors
  hyperlinks?: boolean
  screenReader?: boolean
  dimMuted?: boolean
}

/**
 * Render a `[start, start + viewport)` window of wrapped {@link TerminalLine}s
 * via {@link TerminalSpans}. Empty lines render `" "` so Yoga keeps exact row
 * height.
 */
export function ScrollableDocumentBody({
  lines,
  start,
  viewport,
  height,
  colors,
  hyperlinks = false,
  screenReader = false,
  dimMuted = true,
}: ScrollableDocumentBodyProps): React.ReactElement {
  const theme = useTheme()
  const resolvedColors = colors ?? defaultStyleColors(theme, { plain: undefined })
  const end = Math.min(lines.length, start + Math.max(0, viewport))

  return (
    <Box flexDirection="column" height={height} flexShrink={height !== undefined ? 0 : undefined}>
      {lines.slice(start, end).map((line, i) => (
        <Text key={start + i} wrap="truncate-end">
          {line.plain.length > 0 ? (
            <TerminalSpans
              spans={line.spans}
              colors={resolvedColors}
              hyperlinks={hyperlinks}
              screenReader={screenReader}
              dimMuted={dimMuted}
            />
          ) : (
            " "
          )}
        </Text>
      ))}
    </Box>
  )
}
