export interface VirtualBlockMetric {
  id: string
  rows: number
}

/**
 * The exact height of a reply that is still streaming. `contentRevision`
 * changes only when its text changed: a reflow at another width keeps it, so a
 * scroll controller can tell rows that say something new from rows that moved.
 */
export interface LiveReplyMetric {
  rows: number
  contentRevision: number
}

export interface VirtualBlockIndex {
  blocks: readonly VirtualBlockMetric[]
  /** `prefixRows[i]` is the first row of block i; final item is total rows. */
  prefixRows: readonly number[]
  totalRows: number
  positions: ReadonlyMap<string, number>
}

export interface ViewportAnchor {
  blockId: string
  intraRow: number
}

export interface VirtualWindow {
  start: number
  end: number
  padTop: number
  padBottom: number
  renderedRows: number
}

export function buildVirtualBlockIndex(blocks: readonly VirtualBlockMetric[]): VirtualBlockIndex {
  const prefixRows = [0]
  const positions = new Map<string, number>()
  let totalRows = 0
  blocks.forEach((block, index) => {
    positions.set(block.id, index)
    totalRows += Math.max(1, Math.floor(block.rows))
    prefixRows.push(totalRows)
  })
  return { blocks, prefixRows, totalRows, positions }
}

/** Index of the block containing row, clamped to the available range. */
function blockAtRow(index: VirtualBlockIndex, row: number): number {
  if (index.blocks.length === 0) return -1
  const target = Math.max(0, Math.min(Math.floor(row), Math.max(0, index.totalRows - 1)))
  let low = 0
  let high = index.blocks.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (index.prefixRows[mid + 1] <= target) low = mid + 1
    else high = mid
  }
  return Math.min(low, index.blocks.length - 1)
}

export function anchorAtRow(index: VirtualBlockIndex, row: number): ViewportAnchor | null {
  const blockIndex = blockAtRow(index, row)
  if (blockIndex < 0) return null
  const block = index.blocks[blockIndex]
  const height = index.prefixRows[blockIndex + 1] - index.prefixRows[blockIndex]
  return {
    blockId: block.id,
    intraRow: Math.max(0, Math.min(Math.floor(row) - index.prefixRows[blockIndex], height - 1)),
  }
}

export function rowForAnchor(index: VirtualBlockIndex, anchor: ViewportAnchor | null): number {
  if (!anchor) return 0
  const position = index.positions.get(anchor.blockId)
  if (position === undefined) return 0
  const height = index.prefixRows[position + 1] - index.prefixRows[position]
  return index.prefixRows[position] + Math.max(0, Math.min(Math.floor(anchor.intraRow), height - 1))
}

export function virtualWindow(
  index: VirtualBlockIndex,
  top: number,
  viewportRows: number,
  overscanViewports = 2
): VirtualWindow {
  if (index.blocks.length === 0) {
    return { start: 0, end: 0, padTop: 0, padBottom: 0, renderedRows: 0 }
  }
  const viewport = Math.max(1, Math.floor(viewportRows))
  const clampedTop = Math.max(0, Math.min(Math.floor(top), Math.max(0, index.totalRows - viewport)))
  const overscan = Math.max(0, Math.floor(overscanViewports)) * viewport
  const startRow = Math.max(0, clampedTop - overscan)
  const endRow = Math.min(index.totalRows, clampedTop + viewport + overscan)
  const start = blockAtRow(index, startRow)
  const last = blockAtRow(index, Math.max(startRow, endRow - 1))
  const end = last + 1
  const padTop = index.prefixRows[start]
  const renderedRows = index.prefixRows[end] - padTop
  return {
    start,
    end,
    padTop,
    renderedRows,
    padBottom: index.totalRows - index.prefixRows[end],
  }
}

/** A block whose height may still be an estimate. */
export interface LazyBlockMetric extends VirtualBlockMetric {
  /** `rows` is the laid-out height; false while it is an estimate. */
  exact: boolean
}

/**
 * Make every block the window around `top` touches exact, laying out only
 * those (and any `required` positions), and return the index over the
 * resulting heights. Off-screen blocks keep their estimates.
 *
 * Laying a block out can change its height, which moves the window, which
 * can bring more estimated blocks into it; the loop runs until the window it
 * computes holds only exact blocks. Each pass lays out at least one block, so
 * it ends. `blocks` is updated in place; the metrics in the returned index are
 * fresh objects, so an index handed out earlier never changes under its holder.
 */
export function settleVirtualWindow(
  blocks: LazyBlockMetric[],
  layout: (position: number) => number,
  top: number,
  viewportRows: number,
  overscanViewports = 2,
  required: readonly number[] = []
): VirtualBlockIndex {
  const lay = (position: number): boolean => {
    const block = blocks[position]
    if (!block || block.exact) return false
    const rows = layout(position)
    block.exact = true
    if (rows === block.rows) return false
    block.rows = rows
    return true
  }
  for (const position of required) lay(position)
  for (;;) {
    const index = buildVirtualBlockIndex(blocks.map(({ id, rows }) => ({ id, rows })))
    const window = virtualWindow(index, top, viewportRows, overscanViewports)
    let moved = false
    for (let position = window.start; position < window.end; position++) {
      if (lay(position)) moved = true
    }
    if (!moved) return index
  }
}
