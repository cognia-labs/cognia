/**
 * Where a selection sits in its message, and the part of the message around it
 * that an explanation reads.
 *
 * The reader selects in the rendered transcript; the explanation reads the
 * stored Markdown. The same words can appear several times in one message, so
 * finding the text is not finding the selection. The rendered side therefore
 * says WHICH occurrence was selected, and the stored side is only trusted when
 * both sides hold the same number of them.
 */

/**
 * The part of the conversation around a selection an explanation may read.
 *
 * An explanation of "this" needs the paragraph "this" sits in; it does not need
 * the rest of a long answer, and every character here is re-sent per chunk.
 */
export const SELECTION_CONTEXT_MAX_CHARS = 4_000

/** Where a selection starts in the first message it touches, as rendered. */
export interface SelectionPosition {
  /** That message's rendered text. */
  rendered: string
  /** Characters of it in front of the selection. */
  offset: number
}

/** Read the position off the DOM, once, when an action needs it. */
export function selectionPositionIn(row: Element, range: Range): SelectionPosition | undefined {
  if (!row.contains(range.startContainer)) return undefined
  const before = row.ownerDocument.createRange()
  before.selectNodeContents(row)
  before.setEnd(range.startContainer, range.startOffset)
  return { rendered: row.textContent ?? "", offset: before.toString().length }
}

function occurrences(text: string, needle: string): number[] {
  const found: number[] = []
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
    found.push(at)
  }
  return found
}

/**
 * The index in `body` of a piece of the selection, or null when it cannot be
 * told which of several identical pieces was selected.
 *
 * The whole selection is tried first, then its lines, longest first: a passage
 * that runs over formatting is not verbatim in the Markdown, but one of its
 * lines usually is. `body` is the first message the selection touches.
 */
export function locateSelection(
  body: string,
  selected: string,
  position?: SelectionPosition
): number | null {
  const whole = selected.trim()
  const lines = whole
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  for (const needle of new Set([whole, ...lines])) {
    if (!needle) continue
    const stored = occurrences(body, needle)
    if (stored.length === 0) continue
    if (position) {
      const rendered = occurrences(position.rendered, needle)
      const nth = rendered.filter((at) => at < position.offset).length
      if (rendered.length === stored.length && nth < stored.length) return stored[nth]!
    }
    if (needle === whole && stored.length === 1) return stored[0]!
  }
  return null
}

export interface SelectionContext {
  text: string
  /**
   * False when the material was too long to send whole and where the selection
   * sits in it is not known: `text` is then its beginning, not what surrounds
   * the selection.
   */
  surrounds: boolean
}

/** Trim `context` to `max` characters around the selection, marking what was cut. */
export function clampSelectionContext(
  context: string,
  selected: string,
  {
    position,
    firstBody = context,
    max = SELECTION_CONTEXT_MAX_CHARS,
  }: {
    position?: SelectionPosition
    /** The first message's part of `context`, where the selection starts. */
    firstBody?: string
    max?: number
  } = {}
): SelectionContext {
  const trimmed = context.trim()
  if (trimmed.length <= max) return { text: trimmed, surrounds: true }
  const lead = context.length - context.trimStart().length
  const at = locateSelection(firstBody, selected, position)
  const centre = at === null ? 0 : at - lead + Math.min(selected.trim().length, max) / 2
  const start = Math.max(0, Math.min(trimmed.length - max, Math.round(centre - max / 2)))
  const slice = trimmed.slice(start, start + max)
  return {
    text: `${start > 0 ? "…" : ""}${slice}${start + max < trimmed.length ? "…" : ""}`,
    surrounds: at !== null,
  }
}
