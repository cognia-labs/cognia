/**
 * Shared renderer for a parsed file-edit diff ({@link DiffLine}[]): delegates
 * to {@link renderDiffRows} from `patch-view.ts` so tool cards and permission
 * approval prompts share the exact same dynamic line-number gutter, whole-block
 * syntax highlight, subtle row tint, and intra-line word-diff emphasis as `/diff`
 * (P18).
 */
import React from "react"
import { Box, Text } from "ink"

import { useTheme } from "../theme/context"
import { useScreenReader } from "../render/context"
import { renderDiffRows } from "./patch-view"
import { defaultStyleColors, TerminalSpans } from "./TerminalSpans"
import type { DiffLine } from "../markdown/types"

export function DiffView({
  diff,
  lang,
  maxLines,
}: {
  diff: DiffLine[]
  lang?: string
  /** Cap the rendered lines, summarizing the remainder (for the approval prompt). */
  maxLines?: number
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const shown = maxLines && diff.length > maxLines ? diff.slice(0, maxLines) : diff
  const hidden = diff.length - shown.length
  const rows = React.useMemo(
    () => renderDiffRows(shown, { lang, palette: theme }),
    [shown, lang, theme]
  )
  const colors = defaultStyleColors(theme, {
    success: theme.diffAdded,
    danger: theme.diffRemoved,
  })
  return (
    <Box flexDirection="column">
      {rows.map((spans, i) => (
        <Text key={i}>
          <TerminalSpans spans={spans} colors={colors} screenReader={screenReader} />
        </Text>
      ))}
      {hidden > 0 ? (
        <Text color={theme.muted} dimColor>
          {`  … +${hidden} more line${hidden === 1 ? "" : "s"}`}
        </Text>
      ) : null}
    </Box>
  )
}
