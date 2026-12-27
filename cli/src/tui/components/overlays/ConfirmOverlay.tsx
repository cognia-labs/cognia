/**
 * A one-step confirm/cancel prompt with a scrollable body preview. Used by
 * `/init` to show a generated/rewritten `AGENTS.md` before overwriting. The body
 * scrolls like {@link DocumentViewer}; Enter confirms, Esc/q cancels.
 *
 * View-only: scroll position lives here; the confirm/cancel decisions are
 * delegated to the parent via callbacks so the App stays a thin interpreter.
 */
import React from "react"
import { Box, Text } from "ink"
import { useCliTranslations } from "../../i18n"
import { moveIndex } from "../select-list-state"
import { useInputSnapshot, useModalInput } from "../../input/input-router"

import { supportsHyperlinks } from "../../markdown/hyperlink"
import { parseMouseEvent } from "../../input/mouse"
import { useScreenReader } from "../../render/context"
import { useTheme } from "../../theme/context"
import {
  clampScroll,
  positionLabel,
  prepareDocumentLines,
  renderPreparedDocumentLines,
} from "../document-view"
import { defaultStyleColors } from "../TerminalSpans"
import { applyDocumentScrollKey, ScrollableDocumentBody } from "../ScrollableDocumentBody"
import { OVERLAY_CHROME_ROWS } from "../overlay-layout"
import type { DocumentFormat } from "../../state/types"
import { contentRows } from "../../layout/terminal-layout"

export interface ConfirmOverlayProps {
  title: string
  body: string
  format: DocumentFormat
  onConfirm: () => void
  onCancel: () => void
  onCompanions?: () => void
  /** Offer a separate explicit action that remembers this acknowledgement. */
  onRemember?: () => void
  /** Test seam: viewport height in rows (defaults to the terminal height). */
  viewportRows?: number
  columns?: number
}

export function ConfirmOverlay({
  title,
  body,
  format,
  onConfirm,
  onCancel,
  onCompanions,
  onRemember,
  viewportRows,
  columns = 80,
}: ConfirmOverlayProps) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const hyperlinks = React.useMemo(() => !screenReader && supportsHyperlinks(), [screenReader])
  const t = useCliTranslations("cliUiApproval")
  const tools = useCliTranslations("cliUiTools")
  const [choice, setChoice] = React.useState(0)
  const pendingChoiceRef = useInputSnapshot<number | null>(choice)
  const [scroll, setScroll] = React.useState(0)

  const prepared = React.useMemo(
    () => prepareDocumentLines(body, format, undefined, title),
    [body, format, title]
  )
  const bodyWidth = Math.max(1, columns - 4)
  const lines = React.useMemo(
    () =>
      renderPreparedDocumentLines(prepared, {
        width: bodyWidth,
        palette: theme,
        hyperlinks,
      }),
    [prepared, theme, bodyWidth, hyperlinks]
  )
  const total = lines.length
  const colors = defaultStyleColors(theme, { plain: undefined })
  const viewport = Math.max(
    1,
    contentRows(viewportRows ?? 24, OVERLAY_CHROME_ROWS + (onRemember ? 3 : 0))
  )
  const start = clampScroll(scroll, total, viewport)

  const move = React.useCallback(
    (delta: number) => setScroll((s) => clampScroll(s + delta, total, viewport)),
    [total, viewport]
  )

  const finish = (action: () => void) => {
    // A close is a React update. Consume trailing keys until the next commit
    // and start any replacement prompt on its own default.
    pendingChoiceRef.current = null
    setChoice(0)
    action()
  }
  useModalInput((input, key) => {
    const selected = pendingChoiceRef.current
    if (selected === null) return
    // Mouse (fullscreen `scroll` only): the wheel scrolls the preview; other
    // mouse reports are swallowed so the SGR sequence isn't matched as a key.
    const mouse = parseMouseEvent(input)
    if (mouse) {
      if (mouse.kind === "wheel") move(mouse.dir === "up" ? -1 : 1)
      return
    }
    if (key.return) {
      if (onRemember && selected === 1) return finish(onRemember)
      if (onRemember && selected === 2) return finish(onCancel)
      return finish(onConfirm)
    }
    if (key.escape || input === "q") return finish(onCancel)
    if (input === "t" && !key.ctrl && !key.meta && onCompanions) return finish(onCompanions)
    if (onRemember && (key.upArrow || key.downArrow)) {
      pendingChoiceRef.current = moveIndex(selected, key.upArrow ? -1 : 1, 3)
      setChoice(pendingChoiceRef.current)
      return
    }
    applyDocumentScrollKey(input, key, { start, total, viewport, move, setScroll })
  })

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.warning}
      paddingX={1}
      width={columns}
      flexShrink={0}
    >
      <Text bold color={theme.warning} wrap="truncate-end">
        {title}
      </Text>
      <ScrollableDocumentBody
        lines={lines}
        start={start}
        viewport={viewport}
        colors={colors}
        hyperlinks={hyperlinks}
        screenReader={screenReader}
        dimMuted={false}
      />
      {onRemember
        ? (["bypassOnce", "bypassRemember", "bypassCancel"] as const).map((label, index) => (
            <Text
              wrap="truncate-end"
              key={label}
              color={choice === index ? theme.accent : undefined}
              bold={choice === index}
            >
              {choice === index ? "❯ " : "  "}
              {t(label)}
            </Text>
          ))
        : null}
      <Text color={theme.muted} dimColor wrap="truncate-end">
        {[
          positionLabel(start, viewport, total),
          onCompanions && tools("toolKey"),
          t(onRemember ? "bypassActions" : "confirmActions"),
        ]
          .filter(Boolean)
          .join(" · ")}
      </Text>
    </Box>
  )
}
