/**
 * Pure mapping from a terminal mouse-click position to a composer buffer
 * cursor. Kept separate from `Input.tsx` so the column/row math is unit-tested
 * without rendering Ink or faking a terminal.
 */
import { displayColumnToBufferColumn } from "./buffer"

/**
 * Translate a screen column (counting display cells, where a CJK / fullwidth
 * glyph is 2 cells) into a buffer column (a UTF-16 index, matching how the
 * buffer slices lines). Snaps to the nearer edge of the clicked cell so clicking
 * the right half of a wide glyph lands the cursor after it.
 */
export function screenColToBufferCol(line: string, screenCol: number): number {
  return displayColumnToBufferColumn(line, screenCol, { minCellWidth: 1 })
}
