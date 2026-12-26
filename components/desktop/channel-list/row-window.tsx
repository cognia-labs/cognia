"use client"

/**
 * One rendering window over every conversation row of the sidebar, whichever
 * section it sits in.
 *
 * Windowing used to be each section's own business, decided by that section's
 * length: a thousand conversations filed into five folders of two hundred
 * mounted a thousand rows. What costs is the number of rows on the page, so the
 * whole list decides, and it shares one virtualizer: its items are the rows of
 * every open section in order, with the headers and gaps between two runs of
 * rows as one item of their own (the *seam*).
 *
 * The page around the rows stays ordinary DOM. A section still draws its header
 * (which therefore still sticks), its body and its `<ul>`; the `<ul>` reserves
 * the height of all its rows and holds only the ones this window hands it,
 * placed against the `<ul>` itself. So a seam's size only decides *which* rows
 * are near the viewport, never where one is painted.
 *
 * Rows a reader is holding stay mounted wherever the list is scrolled
 * (`pinnedIds`, plus the row last pressed or focused): unmounting them would
 * drop the keyboard focus, the list's only tab stop, a running drag, or a
 * half-typed name.
 */

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type SyntheticEvent,
} from "react"
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual"

/**
 * Rows past which the list is windowed.
 *
 * High enough that an ordinary profile never pays for the machinery, low enough
 * that the lists which genuinely explode (a search across every workspace,
 * "Show all" on years of chats, folders holding hundreds each) do not paint, and
 * wire a sortable and a live query for, thousands of rows to show twenty.
 */
export const ROW_WINDOW_THRESHOLD = 200

/** The vertical gap between rows: `gap-0.5` in flow, the virtualizer's when windowed. */
const ROW_GAP_PX = 2

/** A seam before it is measured: one section header and the space around it. */
const SEAM_ESTIMATE_PX = 40

/** Marks a run's `<ul>`, which is how its place on the page is read back. */
const RUN_ATTRIBUTE = "data-row-run"

/** One run of rows that scrolls as a block: a section, or one date run of it. */
export interface RowRun {
  key: string
  ids: readonly string[]
}

/** What a windowed row needs to place and measure itself. */
export interface RowPlacement {
  nodeRef: (el: HTMLElement | null) => void
  nodeStyle: CSSProperties
  virtualIndex: number
}

/** The part of one run that is mounted. */
interface RunWindow {
  height: number
  rows: readonly { index: number; placement: RowPlacement }[]
}

const EMPTY_RUN: RunWindow = { height: 0, rows: [] }

const RowWindowContext = createContext<ReadonlyMap<string, RunWindow> | null>(null)

/** Where every row and seam sits in the virtualizer's one flat sequence. */
interface RowWindowModel {
  runs: readonly { key: string; seam: number; first: number; last: number }[]
  /** Item key by index; a seam's names the two runs it joins. */
  keys: readonly string[]
  seams: ReadonlySet<number>
  indexById: ReadonlyMap<string, number>
}

function buildModel(runs: readonly RowRun[]): RowWindowModel {
  const placed: { key: string; seam: number; first: number; last: number }[] = []
  const keys: string[] = []
  const seams = new Set<number>()
  const indexById = new Map<string, number>()
  let previous = ""
  for (const run of runs) {
    // An empty section has no rows to place; what it draws belongs to the seam.
    if (run.ids.length === 0) continue
    const seam = keys.length
    seams.add(seam)
    keys.push(`seam:${previous}>${run.key}`)
    for (const id of run.ids) {
      if (!indexById.has(id)) indexById.set(id, keys.length)
      keys.push(`row:${run.key}/${id}`)
    }
    placed.push({ key: run.key, seam, first: seam + 1, last: keys.length - 1 })
    previous = run.key
  }
  return { runs: placed, keys, seams, indexById }
}

/** Layout position inside `root`, blind to the transforms a drag puts on sections. */
function offsetWithin(element: HTMLElement, root: HTMLElement): number {
  let top = 0
  let node: HTMLElement | null = element
  while (node && node !== root) {
    top += node.offsetTop
    node = node.offsetParent as HTMLElement | null
  }
  return top
}

/** The row an event happened in, or `null` for a header or a portaled menu. */
function rowIndexOf(event: SyntheticEvent<HTMLElement>): number | null {
  const target = event.target as HTMLElement
  if (!event.currentTarget.contains(target)) return null
  const index = target.closest<HTMLElement>("[data-index]")?.dataset.index
  return index === undefined ? null : Number(index)
}

export function RowWindow({
  runs,
  enabled,
  pinnedIds,
  estimateRowSize,
  className,
  children,
}: {
  /** Every open section's rows, in the order the page draws them. */
  runs: readonly RowRun[]
  enabled: boolean
  /** Rows that stay mounted wherever the list is scrolled. Hold it stable. */
  pinnedIds: readonly string[]
  /** A row's height before it has been measured. */
  estimateRowSize: number
  className?: string
  children: ReactNode
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const model = useMemo(() => buildModel(enabled ? runs : []), [enabled, runs])
  const [heldKey, setHeldKey] = useState<string | null>(null)

  const pinnedIndexes = useMemo(() => {
    const indexes = new Set<number>()
    for (const id of pinnedIds) {
      const index = model.indexById.get(id)
      if (index !== undefined) indexes.add(index)
    }
    const held = heldKey === null ? -1 : model.keys.indexOf(heldKey)
    if (held >= 0) indexes.add(held)
    return indexes
  }, [pinnedIds, heldKey, model])
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = new Set(defaultRangeExtractor(range))
      for (const index of pinnedIndexes) if (index < range.count) indexes.add(index)
      return [...indexes].sort((a, b) => a - b)
    },
    [pinnedIndexes]
  )
  const getItemKey = useCallback((index: number) => model.keys[index]!, [model])

  // TanStack Virtual returns functions that are not safe to memoize; that is
  // what this lint flags. No React Compiler runs on this code (it is not
  // enabled), so the memoization here is the manual kind throughout.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>({
    // Empty rather than disabled while the list is short: it keeps watching the
    // viewport, so the render that crosses the threshold already knows which
    // rows are on screen and does not drop them for a frame.
    count: model.keys.length,
    getScrollElement: () =>
      rootRef.current?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? null,
    estimateSize: (index) => (model.seams.has(index) ? SEAM_ESTIMATE_PX : estimateRowSize),
    gap: ROW_GAP_PX,
    overscan: 8,
    getItemKey,
    rangeExtractor,
  })

  const measuredSeams = useRef(new Set<string>())
  // Density and the optional lines change every row's height, and the rows out
  // of the window keep the size they had when they were last on screen.
  const estimateRef = useRef(estimateRowSize)
  useLayoutEffect(() => {
    if (estimateRef.current === estimateRowSize) return
    estimateRef.current = estimateRowSize
    measuredSeams.current.clear()
    virtualizer.measure()
    // The mounted rows keep the sizes they are drawn at: they report a size
    // only when it changes, and not every row changes with the estimate. The
    // read lays the list out on the new estimates first; `resizeItem` compares
    // against that layout and would drop a size equal to the old one's.
    virtualizer.getVirtualItems()
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false
    for (const row of rootRef.current?.querySelectorAll<HTMLElement>("[data-index]") ?? []) {
      virtualizer.resizeItem(Number(row.dataset.index), row.offsetHeight)
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
  }, [estimateRowSize, virtualizer])

  const measureSeams = useCallback(() => {
    const root = rootRef.current
    const viewport = virtualizer.scrollElement
    if (!root || !viewport || model.runs.length === 0) return
    const lists = new Map<string, HTMLElement>()
    for (const list of root.querySelectorAll<HTMLElement>(`[${RUN_ATTRIBUTE}]`)) {
      lists.set(list.getAttribute(RUN_ATTRIBUTE)!, list)
    }
    const rootTop =
      root.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop
    const sizes: { index: number; size: number }[] = []
    let previousEnd: number | null = null
    for (const run of model.runs) {
      const list = lists.get(run.key)
      if (!list) continue
      const top = rootTop + offsetWithin(list, root)
      // The virtualizer puts its gap on both sides of a seam.
      const size = previousEnd === null ? top - ROW_GAP_PX : top - previousEnd - 2 * ROW_GAP_PX
      sizes.push({ index: run.seam, size: Math.max(0, size) })
      previousEnd = top + list.offsetHeight
    }
    for (const { index, size } of sizes) {
      const key = model.keys[index]!
      // A first measurement corrects a guess about a page that is already laid
      // out: nothing moved, so the scroll position must not either. Later ones
      // report a header that really changed height and are compensated like any
      // row above the viewport.
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = measuredSeams.current.has(key)
        ? undefined
        : () => false
      virtualizer.resizeItem(index, size)
      measuredSeams.current.add(key)
    }
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
  }, [model, virtualizer])
  useLayoutEffect(() => {
    if (!enabled) return
    measureSeams()
    const root = rootRef.current
    const viewport = virtualizer.scrollElement
    if (!root || !viewport) return
    // Anything between two runs changing height changes the root's, and the
    // viewport covers the rail being resized.
    const observer = new ResizeObserver(measureSeams)
    observer.observe(root)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [enabled, measureSeams, virtualizer])

  const holdRow = useCallback(
    (event: SyntheticEvent<HTMLElement>) => {
      const index = rowIndexOf(event)
      if (index !== null) setHeldKey(model.keys[index] ?? null)
    },
    [model]
  )

  const items = virtualizer.getVirtualItems()
  // Rebuilt by `getVirtualItems` whenever a size changed, so it is current here.
  const measurements = virtualizer.measurementsCache
  const { measureElement } = virtualizer
  const windows = useMemo(() => {
    if (!enabled) return null
    const byRun = new Map<string, RunWindow>()
    let cursor = 0
    for (const run of model.runs) {
      const first = measurements[run.first]
      const last = measurements[run.last]
      if (!first || !last) continue
      const rows: RunWindow["rows"][number][] = []
      while (cursor < items.length && items[cursor]!.index < run.first) cursor++
      for (; cursor < items.length && items[cursor]!.index <= run.last; cursor++) {
        const item = measurements[items[cursor]!.index]!
        rows.push({
          index: item.index - run.first,
          placement: {
            // Stable, and it reads the row's `data-index`, so a re-render never
            // detaches and re-attaches it (each re-attach is a layout read).
            nodeRef: measureElement,
            virtualIndex: item.index,
            // `top`, not a transform: the transform belongs to the drag.
            nodeStyle: { position: "absolute", left: 0, right: 0, top: item.start - first.start },
          },
        })
      }
      byRun.set(run.key, { height: last.end - first.start, rows })
    }
    return byRun
  }, [enabled, model, items, measurements, measureElement])

  return (
    <RowWindowContext.Provider value={windows}>
      <div
        ref={rootRef}
        className={className}
        // The window compensates for rows above the viewport itself; the
        // browser doing it too would move the list twice.
        style={enabled ? { position: "relative", overflowAnchor: "none" } : undefined}
        onFocusCapture={enabled ? holdRow : undefined}
        onPointerDownCapture={enabled ? holdRow : undefined}
      >
        {children}
      </div>
    </RowWindowContext.Provider>
  )
}

/** Whether the surrounding list is windowed. */
export function useRowsWindowed(): boolean {
  return useContext(RowWindowContext) !== null
}

/**
 * One run's `<ul>`: every row in flow in a short list, the rows near the
 * viewport in a windowed one. The markup is the same either way, so a list that
 * crosses the threshold keeps the rows it is already showing.
 */
export function RowRunList<Row>({
  runKey,
  rows,
  renderRow,
  className,
  empty,
}: {
  runKey: string
  rows: readonly Row[]
  renderRow: (row: Row, placement?: RowPlacement) => ReactNode
  /** Indentation; on the wrapper, since windowed rows are absolutely placed. */
  className?: string
  /** Rendered inside the list when it holds no rows. */
  empty?: ReactNode
}) {
  const windows = useContext(RowWindowContext)
  // A run the window does not know is one that just closed.
  const windowed = windows && rows.length > 0 ? (windows.get(runKey) ?? EMPTY_RUN) : null
  return (
    <div className={className}>
      <ul
        className="relative flex flex-col gap-0.5"
        {...(windowed && {
          [RUN_ATTRIBUTE]: runKey,
          "data-testid": "channel-list-virtual-rows",
          style: { height: windowed.height },
        })}
      >
        {windowed
          ? windowed.rows.map(
              ({ index, placement }) => rows[index] && renderRow(rows[index], placement)
            )
          : rows.length === 0
            ? empty
            : rows.map((row) => renderRow(row))}
      </ul>
    </div>
  )
}
