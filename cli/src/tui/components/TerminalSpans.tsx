/**
 * Shared Ink presenter for a row of styled {@link TerminalSpan}s.
 *
 * Reused by `VirtualizedTranscript`, `DocumentViewer`, and `DiffView` so
 * semantic color mapping, explicit highlighter colors, text decorations,
 * screen-reader stripping, and OSC-8 hyperlink gating (`href` / `trustedHref`)
 * live in one place.
 */
import React from "react"
import { Text } from "ink"

import { isSafeHyperlink, osc8Link } from "../markdown/hyperlink"
import type { TerminalSpan, TerminalStyle } from "../render/terminal-block"
import type { ThemePalette } from "../theme/palette"

export type TerminalStyleColors = Record<TerminalStyle, string | undefined>

/** Default semantic style → palette color map used by transcript & viewer surfaces. */
export function defaultStyleColors(
  theme: ThemePalette,
  overrides?: Partial<TerminalStyleColors>
): TerminalStyleColors {
  return {
    plain: theme.text,
    muted: theme.muted,
    accent: theme.accent,
    success: theme.success,
    warning: theme.warning,
    danger: theme.danger,
    code: theme.secondary,
    ...overrides,
  }
}

export function TerminalSpans({
  spans,
  colors,
  hyperlinks = false,
  screenReader = false,
  dimMuted = true,
}: {
  spans: readonly TerminalSpan[]
  colors: TerminalStyleColors
  hyperlinks?: boolean
  screenReader?: boolean
  dimMuted?: boolean
}): React.ReactElement {
  return (
    <>
      {spans.map((span, index) => {
        const renderedText =
          hyperlinks && span.href && (span.trustedHref || isSafeHyperlink(span.href))
            ? osc8Link(span.href, span.text, Boolean(span.trustedHref))
            : span.text
        return (
          <Text
            key={index}
            color={screenReader ? undefined : (span.color ?? colors[span.style])}
            backgroundColor={screenReader ? undefined : span.background}
            bold={span.bold}
            italic={span.italic}
            underline={span.underline}
            strikethrough={span.strikethrough}
            dimColor={dimMuted && span.style === "muted" && !span.color}
          >
            {renderedText}
          </Text>
        )
      })}
    </>
  )
}
