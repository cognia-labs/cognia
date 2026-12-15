/**
 * React state for the fullscreen layout's scroll viewport.
 *
 * Owns the {@link ScrollIntent} (raw offset + stick-to-bottom) and the live
 * measured heights fed back from {@link ScrollView}. All the clamp/page/stick
 * rules live in the pure `scroll-view-state` module; this hook is just the thin
 * React shell that wires them to keyboard handlers and exposes the derived
 * render offset + indicator.
 *
 * Measured heights live in state so the indicator re-renders when they change.
 * `measure` only updates state when a value actually changes, so the per-render
 * measure call converges instead of looping. Handlers act on the newest
 * geometry, which can run ahead of the committed `sizes` (below).
 *
 * Positions use one coordinate space: the committed blocks of the virtualized
 * transcript followed by the live region (Inflight, the workflow panel) that
 * ScrollView measures below them. A row inside the live region is kept as an
 * offset from the end of the block it follows, so live lines that commit as new
 * blocks keep their row (and the reader keeps their line).
 *
 * The streamed reply inside the live region is laid out as the block it
 * commits as and reports its exact height ({@link ScrollController.reportLiveReply}),
 * so rows it streams in while the reader is scrolled up count as new as they
 * arrive, and committing it moves nothing.
 *
 * While the view follows the tail, ScrollView pins the content's bottom in the
 * same layout pass ({@link ScrollController.following}), so new rows show in
 * the commit that adds them. A taller measurement then changes nothing on
 * screen and is not committed as state until it nears the edge of the mounted
 * window (less than a viewport of growth), which saves the render a second,
 * measurement-driven commit used to cost on every streamed frame. The sizes and
 * the view share one state, so that decision reads the follow intent of the
 * same update; a handler that leaves the tail commits the newest geometry with
 * the move.
 */
import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject } from "react"

import {
  INITIAL_SCROLL,
  atBottom,
  effectiveTop,
  hiddenRows,
  scrollByLines,
  scrollPage,
  scrollToBottom,
  scrollToRow,
  scrollToTop,
  type ScrollIntent,
} from "../components/scroll-view-state"
import {
  anchorAtRow,
  buildVirtualBlockIndex,
  rowForAnchor,
  type LiveReplyMetric,
  type VirtualBlockIndex,
  type VirtualBlockMetric,
} from "../state/virtual-block-index"

export interface ScrollController {
  /** Effective render offset (rows hidden above) for the measured heights. */
  offset: number
  /** Rows hidden above / below the viewport — drives the scroll indicator. */
  hidden: { above: number; below: number }
  /** Is the view pinned to / scrolled to the bottom? */
  atBottom: boolean
  /** Following the tail. Pass it as ScrollView's `pinned`: the layout then
   * keeps the content's bottom in view itself, and {@link offset} may trail the
   * newest rows by less than a viewport. */
  following: boolean
  /** Last measured viewport height, used to size the virtual window. */
  viewportRows: number
  /** Rows of new content committed since the user left follow-tail mode. */
  newRowsBelow: number
  /**
   * Install/correct the exact variable-height block model. `contentRevision`
   * changes only when the transcript says something new (a cell appended, its
   * text or output grew); a resize, an expand or a verbose toggle keeps it.
   * Only a content change adds to {@link newRowsBelow}; any change re-anchors.
   */
  setBlockMetrics: (blocks: readonly VirtualBlockMetric[], contentRevision: number) => void
  /**
   * A streamed reply's exact height, on every change; null once it is gone
   * (committed or cleared). While the reader is scrolled up, the rows a content
   * change adds count toward {@link newRowsBelow} as they stream in; a reflow
   * (same `contentRevision`) adds nothing. Stable across renders.
   */
  reportLiveReply: (id: string, reply: LiveReplyMetric | null) => void
  /** The block model the virtualized transcript last installed (null until
   * one did): where each cell's rows start, without measuring the cells. */
  blockIndex: VirtualBlockIndex | null
  /** Feed measured content / viewport heights (called by ScrollView). */
  measure: (contentHeight: number, viewportHeight: number) => void
  /** Pass as ScrollView's `remeasureRef`: a streamed reply that grows on its
   * own while following re-measures through it. Stable. */
  remeasureRef: MutableRefObject<(() => void) | null>
  pageUp: () => void
  pageDown: () => void
  halfPageUp: () => void
  halfPageDown: () => void
  lineUp: () => void
  lineDown: () => void
  toTop: () => void
  toBottom: () => void
  /** Jump so content-row `targetRow` sits ~1/3 down the viewport (find jump). */
  toRow: (targetRow: number) => void
  /** Re-pin to the bottom (e.g. after `/clear` or a session swap). */
  reset: () => void
}

/** The scroll intent plus the follow-tail bookkeeping that moves with it, in
 * one state so a keypress and a block-model change update them atomically. */
interface ViewState {
  intent: ScrollIntent
  /** Rows of new content since the user left follow-tail mode. */
  newRowsBelow: number
  /**
   * Live rows the reader has already been told about: on screen below the
   * committed transcript when they left follow-tail mode, or counted in
   * {@link newRowsBelow} as a streamed reply grew since. Committing them is not
   * new content. This also covers a workflow panel there, which never commits,
   * so the first rows that commit after leaving next to one are under-counted
   * by at most its height.
   */
  seenLiveRows: number
}

const INITIAL_VIEW: ViewState = { intent: INITIAL_SCROLL, newRowsBelow: 0, seenLiveRows: 0 }

/** Measured content and viewport heights, in rows. */
interface Sizes {
  content: number
  viewport: number
}

/** View and committed sizes together: `measure` decides against the intent of
 * the same update, never one a pending move is about to replace. */
interface ScrollState {
  view: ViewState
  sizes: Sizes
}

const INITIAL_STATE: ScrollState = { view: INITIAL_VIEW, sizes: { content: 0, viewport: 0 } }

/**
 * Commit a measurement, or keep `prev` when following the tail of a transcript
 * that already overflows and grew by less than a viewport: the pinned layout
 * draws that growth, and the windows mount two viewports beyond the committed
 * offset, so the rows it adds are mounted.
 */
export function nextSizes(prev: Sizes, next: Sizes, following: boolean): Sizes {
  if (prev.content === next.content && prev.viewport === next.viewport) return prev
  const pinnedGrowth =
    following &&
    prev.viewport === next.viewport &&
    prev.content > next.viewport &&
    next.content > prev.content &&
    next.content - prev.content < next.viewport
  return pinnedGrowth ? prev : next
}

/** Move to `next`: re-pinning to the tail clears the bookkeeping, leaving it
 * records the live rows the user has already seen. */
function moveTo(view: ViewState, next: ScrollIntent, liveRows: number): ViewState {
  if (next.stick) return { intent: next, newRowsBelow: 0, seenLiveRows: 0 }
  if (view.intent.stick) return { intent: next, newRowsBelow: 0, seenLiveRows: liveRows }
  return { ...view, intent: next }
}

function blockRows(index: VirtualBlockIndex, position: number): number {
  return index.prefixRows[position + 1] - index.prefixRows[position]
}

/** Same blocks with the same heights: nothing to install. */
function sameGeometry(a: VirtualBlockIndex, b: VirtualBlockIndex): boolean {
  return (
    a.totalRows === b.totalRows &&
    a.blocks.length === b.blocks.length &&
    a.blocks.every((block, i) => block.id === b.blocks[i]?.id && block.rows === b.blocks[i]?.rows)
  )
}

/** Row in `next` where the content that followed `prev`'s last block starts. */
function liveStart(prev: VirtualBlockIndex, next: VirtualBlockIndex): number {
  const last = prev.blocks.at(-1)
  if (!last) return 0
  const position = next.positions.get(last.id)
  return position === undefined ? next.totalRows : next.prefixRows[position + 1]
}

/**
 * Convert a content row from `prev` to `next`. A committed row keeps its block
 * and row inside it; a live row keeps its distance from the end of the block
 * it followed, which is where those lines land when they commit.
 */
function convertRow(prev: VirtualBlockIndex, next: VirtualBlockIndex, row: number): number {
  if (row < prev.totalRows) return rowForAnchor(next, anchorAtRow(prev, row))
  return liveStart(prev, next) + (row - prev.totalRows)
}

/**
 * Rows a content change added: `tail` is what landed at the end (blocks after
 * the last block that survived, plus that block's own growth such as the
 * separator a following cell adds or output appended to it), `body` is growth
 * anywhere above it. Shrinking blocks never subtract.
 */
function contentGrowth(
  prev: VirtualBlockIndex,
  next: VirtualBlockIndex
): { body: number; tail: number } {
  let lastSurvivor = -1
  for (let i = next.blocks.length - 1; i >= 0; i--) {
    if (prev.positions.has(next.blocks[i].id)) {
      lastSurvivor = i
      break
    }
  }
  let body = 0
  let tail = 0
  next.blocks.forEach((block, i) => {
    const before = prev.positions.get(block.id)
    const rows = blockRows(next, i)
    const grown = before === undefined ? rows : Math.max(0, rows - blockRows(prev, before))
    if (i >= lastSurvivor) tail += grown
    else body += grown
  })
  return { body, tail }
}

export function useScroll(): ScrollController {
  const [state, setState] = useState<ScrollState>(INITIAL_STATE)
  const { view, sizes } = state
  // The committed state, so a measurement that changes nothing queues no
  // update: React can call the component again just to find the state equal.
  // ScrollView measures in a passive effect, after this layout effect.
  const committedRef = useRef<ScrollState>(INITIAL_STATE)
  useLayoutEffect(() => {
    committedRef.current = state
  })
  // ScrollView's measure-now, installed by it (see `reportLiveReply`).
  const remeasureRef = useRef<(() => void) | null>(null)
  // Track ScrollView's authoritative total measurement separately from settled
  // cell rows so committing a new cell while `Inflight` is mounted below never
  // snaps `sizes.content` down for one frame (P14).
  const measuredContentRef = useRef(0)
  // The newest geometry `sizes` converges to; ahead of it while pinned growth
  // goes uncommitted. Handlers act on it.
  const latestSizesRef = useRef<Sizes>(INITIAL_STATE.sizes)
  const setView = useCallback((update: (current: ViewState) => ViewState) => {
    setState((state) => {
      const next = update(state.view)
      return next === state.view ? state : { ...state, view: next }
    })
  }, [])
  const [blockIndex, setBlockIndex] = useState<VirtualBlockIndex | null>(null)
  // The content revision the installed block model describes.
  const contentRevisionRef = useRef<number | null>(null)
  // The last height each streamed reply reported, by reply id.
  const liveRepliesRef = useRef(new Map<string, LiveReplyMetric>())
  const measure = useCallback((content: number, viewport: number) => {
    measuredContentRef.current = content
    const measured = { content, viewport }
    latestSizesRef.current = measured
    const committed = committedRef.current
    if (nextSizes(committed.sizes, measured, committed.view.intent.stick) === committed.sizes)
      return
    setState((state) => {
      const next = nextSizes(state.sizes, measured, state.view.intent.stick)
      return next === state.sizes ? state : { ...state, sizes: next }
    })
  }, [])

  // Apply a pure transform to the newest geometry, and commit that geometry
  // with the move: leaving the tail must not clamp to an offset that trails it.
  const apply = useCallback(
    (fn: (i: ScrollIntent, content: number, viewport: number) => ScrollIntent) => {
      const latest = latestSizesRef.current
      const live = blockIndex ? Math.max(0, latest.content - blockIndex.totalRows) : 0
      setState((state) => {
        const view = moveTo(
          state.view,
          fn(state.view.intent, latest.content, latest.viewport),
          live
        )
        const sizes =
          state.sizes.content === latest.content && state.sizes.viewport === latest.viewport
            ? state.sizes
            : latest
        return view === state.view && sizes === state.sizes ? state : { view, sizes }
      })
    },
    [blockIndex]
  )

  const pageUp = useCallback(() => apply((i, c, v) => scrollPage(i, "up", c, v)), [apply])
  const pageDown = useCallback(() => apply((i, c, v) => scrollPage(i, "down", c, v)), [apply])
  const halfPageUp = useCallback(
    () => apply((i, c, v) => scrollByLines(i, -Math.max(1, Math.floor(v / 2)), c, v)),
    [apply]
  )
  const halfPageDown = useCallback(
    () => apply((i, c, v) => scrollByLines(i, Math.max(1, Math.floor(v / 2)), c, v)),
    [apply]
  )
  const lineUp = useCallback(() => apply((i, c, v) => scrollByLines(i, -1, c, v)), [apply])
  const lineDown = useCallback(() => apply((i, c, v) => scrollByLines(i, 1, c, v)), [apply])
  const toTop = useCallback(() => apply(() => scrollToTop()), [apply])
  const toRow = useCallback(
    (targetRow: number) => apply((_i, c, v) => scrollToRow(targetRow, c, v)),
    [apply]
  )

  const setBlockMetrics = useCallback(
    (blocks: readonly VirtualBlockMetric[], contentRevision: number) => {
      const contentChanged =
        contentRevisionRef.current !== null && contentRevisionRef.current !== contentRevision
      contentRevisionRef.current = contentRevision
      if (blockIndex?.blocks === blocks) return
      const next = buildVirtualBlockIndex(blocks)
      if (blockIndex && sameGeometry(blockIndex, next)) return
      const prev = blockIndex
      if (prev) {
        // Count new content only for a content change: a reflow or an expand
        // moves rows around but adds nothing the reader has not seen.
        const growth = contentChanged ? contentGrowth(prev, next) : null
        // A stale measurement must not clamp a committed row (tests and the
        // first frames measure 0).
        const { viewport } = latestSizesRef.current
        const content = Math.max(latestSizesRef.current.content, prev.totalRows)
        setView((current) => {
          if (current.intent.stick) return current
          const top = convertRow(prev, next, effectiveTop(current.intent, content, viewport))
          const intent: ScrollIntent = { top, stick: false }
          if (!growth) return { ...current, intent }
          return {
            intent,
            newRowsBelow:
              current.newRowsBelow + growth.body + Math.max(0, growth.tail - current.seenLiveRows),
            seenLiveRows: Math.max(0, current.seenLiveRows - growth.tail),
          }
        })
      }
      setBlockIndex(next)
      // Never overwrite a larger ScrollView total (which includes live
      // Inflight / WorkflowRunPanel rows) down to settled-only `next.totalRows` (P14).
      const nextContent = Math.max(next.totalRows, measuredContentRef.current)
      latestSizesRef.current = { ...latestSizesRef.current, content: nextContent }
      setState((state) =>
        state.sizes.content === nextContent
          ? state
          : { ...state, sizes: { ...state.sizes, content: nextContent } }
      )
    },
    [blockIndex, setView]
  )

  const reportLiveReply = useCallback(
    (id: string, reply: LiveReplyMetric | null) => {
      const replies = liveRepliesRef.current
      const previous = replies.get(id)
      if (!reply) {
        replies.delete(id)
        return
      }
      replies.set(id, reply)
      // A reply that appears is new from its first row; one that grows says
      // more only when its text changed, never when it reflowed.
      const added = !previous
        ? reply.rows
        : previous.contentRevision === reply.contentRevision
          ? 0
          : Math.max(0, reply.rows - previous.rows)
      // Following the tail counts nothing, so no update (committedRef). The
      // reply may have grown without re-rendering ScrollView, which does not
      // measure on its own while pinned: measure so the size can catch up.
      if (committedRef.current.view.intent.stick) {
        if (reply.rows !== previous?.rows) remeasureRef.current?.()
        return
      }
      if (added === 0) return
      setView((current) =>
        current.intent.stick
          ? current
          : {
              ...current,
              newRowsBelow: current.newRowsBelow + added,
              seenLiveRows: current.seenLiveRows + added,
            }
      )
    },
    [setView]
  )

  const jumpBottom = useCallback(() => {
    setView((current) => moveTo(current, scrollToBottom(), 0))
  }, [setView])

  return {
    offset: effectiveTop(view.intent, sizes.content, sizes.viewport),
    hidden: hiddenRows(view.intent, sizes.content, sizes.viewport),
    atBottom: atBottom(view.intent, sizes.content, sizes.viewport),
    following: view.intent.stick,
    viewportRows: sizes.viewport,
    newRowsBelow: view.newRowsBelow,
    setBlockMetrics,
    reportLiveReply,
    blockIndex,
    measure,
    remeasureRef,
    pageUp,
    pageDown,
    halfPageUp,
    halfPageDown,
    lineUp,
    lineDown,
    toTop,
    toBottom: jumpBottom,
    toRow,
    reset: jumpBottom,
  }
}
