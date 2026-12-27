/**
 * Drag geometry for a kanban board: keyboard movement, and which target a
 * dragged card is over.
 *
 * dnd-kit's `sortableKeyboardCoordinates` assumes one sortable list. This board
 * is six of them side by side, with a tall column droppable wrapping each — and
 * on that shape it misreads left/right entirely: it ranks every droppable by
 * corner distance, the column rects are full-height, and the winner ends up
 * being whichever column's corner happens to be nearest rather than the one
 * next door. Observed live: picking a card up in `todo` immediately reported
 * `canceled` as the target, and the arrow keys never changed it.
 *
 * So horizontal movement is resolved here, against the COLUMNS in the order
 * the caller lays them out, which is what "the next column" means to anyone
 * looking at the board. Generic over the column key so `/issues` and the
 * Squad task board share it through `components/board/kanban-board.tsx`.
 * Vertical movement stays dnd-kit's — within a column it is an ordinary
 * sortable list and its own getter is right.
 *
 * Pure, and rect-shaped rather than DOM-shaped, so the traversal is testable
 * without a browser.
 */

export interface BoardRect {
  left: number
  top: number
  width: number
  height: number
}

/** Left inset of a column's card area (`px-2` on the body). */
const COLUMN_CARD_INSET = 8

/** Height of the column header, so a card never lands on top of it. */
const COLUMN_HEADER_HEIGHT = 44

function centerX(rect: BoardRect): number {
  return rect.left + rect.width / 2
}

/**
 * Which column the dragged card is currently over.
 *
 * Containment first, because that is unambiguous while the card is inside a
 * column; nearest-centre only as the fallback for a card held in the gap
 * between two.
 */
export function currentBoardColumn<K>(
  collisionRect: BoardRect,
  columnRects: ReadonlyMap<K, BoardRect>
): K | null {
  const x = centerX(collisionRect)
  let nearest: { status: K; distance: number } | null = null

  for (const [status, rect] of columnRects) {
    if (x >= rect.left && x <= rect.left + rect.width) return status
    const distance = Math.abs(centerX(rect) - x)
    if (!nearest || distance < nearest.distance) nearest = { status, distance }
  }
  return nearest?.status ?? null
}

/**
 * Where the card should go for one press of Left or Right.
 *
 * Returns null at either end of the board rather than wrapping: running off the
 * last column and reappearing at the first loses the user's place, and a drag
 * is exactly when that hurts.
 *
 * The vertical position is carried across and clamped into the target column,
 * so crossing the board does not also throw the card to the top.
 */
export function nextBoardColumnCoordinates<K>(
  direction: "left" | "right",
  collisionRect: BoardRect,
  columnRects: ReadonlyMap<K, BoardRect>,
  order: readonly K[]
): { x: number; y: number } | null {
  const current = currentBoardColumn(collisionRect, columnRects)
  if (current === null) return null

  const step = direction === "right" ? 1 : -1
  let index = order.indexOf(current) + step

  while (index >= 0 && index < order.length) {
    const target = columnRects.get(order[index])
    if (target) {
      const minTop = target.top + COLUMN_HEADER_HEIGHT
      const maxTop = Math.max(minTop, target.top + target.height - collisionRect.height)
      return {
        x: target.left + COLUMN_CARD_INSET,
        y: Math.min(Math.max(collisionRect.top, minTop), maxTop),
      }
    }
    index += step
  }
  return null
}

/** How far outside every column a card may be held and still belong to the nearest one. */
const COLUMN_GAP_TOLERANCE = 24

export interface BoardDropTargetInput<K> {
  collisionRect: BoardRect
  /** The columns a drop may land in. A column that refuses the card is left out. */
  columnRects: ReadonlyMap<K, BoardRect>
  /** The cards of one column, measured. */
  cardsOf: (column: K) => ReadonlyArray<{ id: K; rect: BoardRect }>
  /** The column the card was picked up in. */
  home: K | null
}

/**
 * What the dragged card is over: a card in the column it is held above, or
 * the column itself when it is empty or the card is held below its last one.
 *
 * The column is decided first, from the card's centre. Ranking cards and
 * columns together by corner distance (`closestCorners`) puts a tall, empty
 * column further away than the card's own old place, so a card held in the
 * middle of it reports the column it came from.
 *
 * In its home column a card is always over a card, never the column: a drop
 * there means a position, and the bottom is the last card's.
 */
export function boardDropTarget<K>({
  collisionRect,
  columnRects,
  cardsOf,
  home,
}: BoardDropTargetInput<K>): K | null {
  const column = currentBoardColumn(collisionRect, columnRects)
  if (column === null) return null
  const columnRect = columnRects.get(column)!
  const x = centerX(collisionRect)
  if (
    x < columnRect.left - COLUMN_GAP_TOLERANCE ||
    x > columnRect.left + columnRect.width + COLUMN_GAP_TOLERANCE
  ) {
    return null
  }

  const y = collisionRect.top + collisionRect.height / 2
  let nearest: { id: K; distance: number } | null = null
  let bottom = Number.NEGATIVE_INFINITY
  for (const { id, rect } of cardsOf(column)) {
    bottom = Math.max(bottom, rect.top + rect.height)
    const distance = Math.abs(rect.top + rect.height / 2 - y)
    if (!nearest || distance < nearest.distance) nearest = { id, distance }
  }
  if (!nearest || (column !== home && y > bottom)) return column
  return nearest.id
}
