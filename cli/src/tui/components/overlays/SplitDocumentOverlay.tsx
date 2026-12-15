/**
 * Reusable responsive split-pane overlay shell shared by document-browsing
 * modals (`GitDiffOverlay` and `SkillFilesOverlay`): title row + left
 * list/tree pane + right `<DocumentViewer>` (or fallback) pane + bottom
 * navigation footer, plus shared layout and mouse hit-testing helpers.
 */
import React from "react"
import { Box, Text, type DOMElement } from "ink"

import { absoluteTopLeft } from "../../input/element-position"
import { mouseEventPosition } from "../../input/mouse"
import { useScreenReader } from "../../render/context"
import { useTheme } from "../../theme/context"
import { DocumentViewer, type DocumentViewerProps } from "./DocumentViewer"

export type SplitPane = "left" | "right"

export interface SplitLayout {
  /** Whether both panes sit side-by-side (`columns >= wideMinColumns && !screenReader`). */
  wide: boolean
  /** Outer overlay width (`Math.max(5, columns - 1)` to avoid deferred terminal wrap). */
  width: number
  /** Height of the split body row (excluding title and bottom footer rows). */
  bodyRows: number
  /** Width of the left list/tree pane (`Math.min(38, Math.floor(width / 3))` when wide, else `width`). */
  leftWidth: number
  /** Width of the right preview/document pane (`width - leftWidth` when wide, else `width`). */
  rightWidth: number
}

/**
 * Compute responsive single- vs split-pane geometry for a document-browsing
 * overlay. Screen-reader mode always stays single-column so rows read linearly.
 */
export function computeSplitLayout(
  columns: number,
  viewportRows: number,
  screenReader: boolean,
  wideMinColumns = 100
): SplitLayout {
  const width = Math.max(5, columns - 1)
  const wide = columns >= wideMinColumns && !screenReader
  const leftWidth = wide ? Math.min(38, Math.floor(width / 3)) : width
  const rightWidth = wide ? width - leftWidth : width
  const bodyRows = Math.max(1, viewportRows - 2)
  return { wide, width, bodyRows, leftWidth, rightWidth }
}

/**
 * Determine which split pane a positioned terminal mouse event landed in
 * relative to `containerRef`, or `null` when the input is not a positioned
 * mouse report, the container has no measured layout, or the pointer is outside
 * `[0, layout.width) × [0, layout.bodyRows)`. In single-pane mode, any
 * in-bounds event maps to `narrowPane` (default `"left"`).
 */
export function hitTestSplitPane(
  input: string,
  containerRef: React.RefObject<DOMElement | null>,
  layout: SplitLayout,
  narrowPane: SplitPane = "left"
): SplitPane | null {
  const point = mouseEventPosition(input)
  const pos = absoluteTopLeft(containerRef.current)
  if (!point || !pos) return null
  const x = point.col - 1 - pos.left
  const y = point.row - 1 - pos.top
  if (x < 0 || x >= layout.width || y < 0 || y >= layout.bodyRows) return null
  return layout.wide ? (x < layout.leftWidth ? "left" : "right") : narrowPane
}

export interface SplitDocumentOverlayProps {
  title: React.ReactNode
  footer: React.ReactNode
  layout: SplitLayout
  viewportRows: number
  /** Which pane currently owns keyboard focus (`"left"` list/tree vs `"right"` preview). */
  focus: SplitPane
  /** Whether a right-pane item is currently selected/available to preview. */
  hasRightPane: boolean
  /** Ref attached to the split body container (for {@link hitTestSplitPane}). */
  bodyRef?: React.RefObject<DOMElement | null>
  /** Ref attached to the left pane Box (e.g. for `usePanelClick`). */
  leftRef?: React.RefObject<DOMElement | null>
  /** Border color of the left pane when unfocused (defaults to `theme.borderSubtle`). */
  leftBorderUnfocused?: string
  /** Optional horizontal padding inside the left pane Box. */
  leftPaddingX?: number
  /** Optional explicit height for the left pane Box. */
  leftHeight?: number
  /** Left list/tree content rendered inside the bordered pane. */
  left: React.ReactNode
  /** Props for the right `<DocumentViewer>` pane; `columns` and `viewportRows` are filled from `layout`. */
  document?: Omit<DocumentViewerProps, "columns" | "viewportRows"> | null
  /** React key on `<DocumentViewer>` so switching files resets scroll/search state. */
  documentKey?: string
  /** Rendered in the right pane when `hasRightPane` is true and `document` is absent (e.g. loading/error). */
  rightFallback?: React.ReactNode
}

export function SplitDocumentOverlay({
  title,
  footer,
  layout,
  viewportRows,
  focus,
  hasRightPane,
  bodyRef,
  leftRef,
  leftBorderUnfocused,
  leftPaddingX,
  leftHeight,
  left,
  document,
  documentKey,
  rightFallback,
}: SplitDocumentOverlayProps): React.ReactElement {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const showLeft = layout.wide || focus === "left" || !hasRightPane
  const showRight = hasRightPane && (layout.wide || focus === "right")

  return (
    <Box flexDirection="column" width={layout.width} height={viewportRows} overflow="hidden">
      <Text bold color={theme.accent} wrap="truncate-end">
        {title}
      </Text>
      <Box ref={bodyRef} flexDirection={layout.wide ? "row" : "column"} height={layout.bodyRows}>
        {showLeft && (
          <Box
            ref={leftRef}
            flexDirection="column"
            width={layout.leftWidth}
            height={leftHeight}
            borderStyle={screenReader ? undefined : "round"}
            borderColor={
              focus === "left" ? theme.accent : (leftBorderUnfocused ?? theme.borderSubtle)
            }
            paddingX={leftPaddingX}
            overflow="hidden"
          >
            {left}
          </Box>
        )}
        {showRight &&
          (document ? (
            <DocumentViewer
              key={documentKey}
              {...document}
              columns={layout.rightWidth}
              viewportRows={layout.bodyRows}
            />
          ) : (
            rightFallback
          ))}
      </Box>
      <Text color={theme.muted} wrap="truncate-end">
        {footer}
      </Text>
    </Box>
  )
}
