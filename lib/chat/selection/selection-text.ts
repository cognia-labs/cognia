/**
 * What counts as a selection worth acting on, and what to call it.
 *
 * Pure, so the transcript capsule, the mobile "select text" sheet and the chip a
 * selection becomes all agree on both questions.
 */

/**
 * Shortest deliberate selection, in characters, whatever the script.
 *
 * Two, because the everyday short terms people ask about are two characters
 * long: AI, UI, id, 变量, 関数, 함수. A single character is a mis-drag. A
 * surface that acts on something wider when nothing is selected must tell that
 * apart from a selection this refuses (`isDeliberateSelection` false on
 * non-empty text), or it would act on text the user did not choose.
 */
export const MIN_SELECTION_CHARS = 2

/** Whether trimmed selected text is long enough to be deliberate. */
export function isDeliberateSelection(text: string): boolean {
  // Counted in code points: one emoji is two UTF-16 units and still one character.
  return [...text.trim().slice(0, MIN_SELECTION_CHARS * 2)].length >= MIN_SELECTION_CHARS
}

/** Longest selection used verbatim as a name before it is elided. */
export const SELECTION_TITLE_MAX = 48

/**
 * Name something after the text it was made from, elided on a word boundary.
 *
 * Whitespace collapses first: a selection across paragraphs would otherwise
 * name an aside or a chip with a line break in it.
 */
export function selectionTitleFor(text: string, max = SELECTION_TITLE_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= max) return flat
  // Never half of a surrogate pair, which would show as a replacement mark.
  const cut = flat.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")
  const lastSpace = cut.lastIndexOf(" ")
  return `${(lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`
}

/** The selection as a Markdown block quote, ready to type a question under. */
export function quoteSelection(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n")
}
