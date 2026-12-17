/**
 * The fullscreen layout's scrollable middle pane.
 *
 * Ink writes the whole live frame each render (no `<Static>` in fullscreen), so
 * the transcript can't lean on native scrollback. Instead we clip it to a
 * fixed-height viewport and shift the content up by a negative top margin — the
 * same trick a pager uses. `flexGrow` lets the viewport claim whatever height is
 * left between the fixed banner and the fixed composer; `overflow="hidden"`
 * clips the overflow; `flexShrink={0}` on the inner box keeps the content at its
 * natural height so it actually overflows (and can be measured) instead of being
 * squeezed to fit.
 *
 * After every render we measure both boxes and hand the heights back via
 * `onMeasure`, which the scroll controller uses to clamp the offset and keep the
 * view pinned to the bottom.
 *
 * `pinned` (following the tail) lets Yoga place the content instead: the
 * viewport packs its children at the end, so the content's last row sits on the
 * viewport's last row in the same layout pass that grew it, without waiting for
 * a measurement to move the margin. A filler after the content takes the free
 * space when everything fits, so short content still starts at the top. Pinned
 * growth then changes nothing this pane draws, so the pane stops re-rendering
 * for it (that was a second commit, and an Ink frame, per streamed delta); the
 * streamed reply asks for a measurement through `remeasureRef` instead.
 *
 * Measurement degrades gracefully to 0 (render everything, no clip) when a ref
 * isn't laid out yet — e.g. under the jsdom test mock where there is no real
 * Yoga layout.
 */
import React, { useCallback, useEffect, useRef } from "react"
import { Box, measureElement, useBoxMetrics, type DOMElement } from "ink"

/** Measured row-height of an Ink node, or 0 when it isn't laid out yet (no ref
 * on the first commit, or the jsdom test mock with no real Yoga layout). */
export function measuredHeight(el: DOMElement | null): number {
  return el ? measureElement(el).height : 0
}

export function ScrollView({
  offset,
  pinned = false,
  onMeasure,
  remeasureRef,
  contentRef: externalContentRef,
  children,
}: {
  /** Rows to hide above the viewport (from the scroll controller). */
  offset: number
  /** Keep the content's bottom on the viewport's bottom by layout, ignoring
   * `offset`, so growth shows in the commit that adds it. */
  pinned?: boolean
  /** Reports measured `(contentHeight, viewportHeight)` after layout. */
  onMeasure: (contentHeight: number, viewportHeight: number) => void
  /** Receives a function that measures now and reports through `onMeasure`,
   * for content that grows without re-rendering this pane while pinned. */
  remeasureRef?: React.MutableRefObject<(() => void) | null>
  /** Optional forward of the inner content box (whose laid-out top already
   * encodes the scroll position) so the App can read its absolute top and map
   * a click row to a transcript cell. */
  contentRef?: React.MutableRefObject<DOMElement | null>
  children: React.ReactNode
}) {
  const viewportRef = useRef<DOMElement | null>(null)
  const contentRef = useRef<DOMElement | null>(null)

  // Set both the internal ref (for measurement) and the optional external one
  // (for the App's click hit-test) from the single Box node. Stable, so React
  // keeps it attached across commits: a fresh callback is detached and
  // re-attached on every commit, and Ink's layout listeners run in between.
  const setContent = useCallback(
    (node: DOMElement | null) => {
      contentRef.current = node
      if (externalContentRef) externalContentRef.current = node
    },
    [externalContentRef]
  )

  // A child that re-renders on its own (Inflight's paced streaming reveal)
  // changes the content height without re-rendering this pane. Ink's box
  // metrics follow every layout commit, so tracking the content box re-renders
  // the pane, and runs the measure below, whenever that height moves. Pinned,
  // only the viewport is tracked (resizes), and growth comes via remeasureRef.
  useBoxMetrics(pinned ? viewportRef : contentRef)

  useEffect(() => {
    if (!remeasureRef) return
    remeasureRef.current = () =>
      onMeasure(measuredHeight(contentRef.current), measuredHeight(viewportRef.current))
    return () => {
      remeasureRef.current = null
    }
  }, [remeasureRef, onMeasure])

  // Runs after every render (no deps): re-measure so streamed output and window
  // resizes keep the offset accurate. `onMeasure` ignores unchanged values, so
  // this converges rather than looping.
  useEffect(() => {
    onMeasure(measuredHeight(contentRef.current), measuredHeight(viewportRef.current))
  })

  return (
    <Box
      ref={viewportRef}
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      flexDirection="column"
      overflow="hidden"
      justifyContent={pinned ? "flex-end" : "flex-start"}
    >
      <Box ref={setContent} flexDirection="column" flexShrink={0} marginTop={pinned ? 0 : -offset}>
        {children}
      </Box>
      {pinned ? <Box flexGrow={1} flexShrink={1} flexBasis={0} /> : null}
    </Box>
  )
}
