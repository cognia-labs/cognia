/**
 * Split a composer line into segments so the `Input` component can color the
 * mention tokens it contains (`@skill:…`, `@agent:…`, `@file:…`) without
 * changing the underlying plain-text buffer. Pure + cosmetic.
 */
import type { MentionKind } from "./types"
import { UNSPACED_SCRIPT_CHAR } from "../../agent/attachments/classify"

export interface LineSegment {
  text: string
  /** The mention kind when this segment is a token, else `undefined` (plain). */
  kind?: MentionKind
}

// Explicit `@skill:`, `@agent:`, `@file:` tokens OR bare `@path/to/file`,
// `@file.ext`, or `@"path with spaces"` at start-of-line, after whitespace or
// right after CJK text (never matching email addresses like `user@example.com`, P31).
const TOKEN = new RegExp(
  String.raw`(^|\s|[${UNSPACED_SCRIPT_CHAR}])(@(?:(skill|agent|file):\S+|"[^"\n]+"|(?:[^\s@"]*[/\\][^\s@"]*|[^\s@"]+\.[A-Za-z0-9_-]+(?:#L\d+(?:-\d+)?)?)))`,
  "gu"
)
/** A path token runs on into following CJK prose (`@src/a.ts的代码`); the file
 * ends at its extension, as send-time extraction reads it. */
const PATH_BEFORE_PROSE = new RegExp(
  String.raw`^(@[^\s@"]*\.[A-Za-z0-9_-]+(?:#L\d+(?:-\d+)?)?)[${UNSPACED_SCRIPT_CHAR}]`,
  "u"
)

/**
 * Tokenize a single line into plain + mention segments, in order. A line with
 * no mention tokens returns a single plain segment (the whole line).
 */
export function highlightMentions(line: string): LineSegment[] {
  const segments: LineSegment[] = []
  let last = 0
  const re = new RegExp(TOKEN.source, TOKEN.flags)
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    const leading = m[1] ?? ""
    const explicit = m[3] as "skill" | "agent" | "file" | undefined
    const token = (!explicit && PATH_BEFORE_PROSE.exec(m[2])?.[1]) || m[2]
    const start = m.index + leading.length
    if (start > last) segments.push({ text: line.slice(last, start) })
    segments.push({ text: token, kind: (explicit ?? "file") as MentionKind })
    last = start + token.length
    // Rewind past any trailing CJK prose trimmed by `PATH_BEFORE_PROSE` so it
    // remains available as the leading boundary for a subsequent `@path`.
    if (re.lastIndex > last) re.lastIndex = last
  }
  if (last < line.length) segments.push({ text: line.slice(last) })
  if (segments.length === 0) segments.push({ text: line })
  return segments
}

/** A {@link LineSegment} plus a flag for the single run the caret occupies. */
export interface CursorLineSegment extends LineSegment {
  cursor?: boolean
  /**
   * The caret sits past the last character, so it is a glyph of its own rather
   * than a highlighted character.
   *
   * The renderer has to know the difference. A caret ON a character is drawn by
   * inverting that cell, which reads as a block. The same inversion applied to
   * {@link END_OF_LINE_CARET} paints a full block in the terminal's BACKGROUND
   * colour on a foreground-coloured cell, and a full block covers the whole
   * cell, so the result is a cell the colour of the background: the caret was
   * being drawn and was invisible. This flag lets the end-of-line caret be
   * drawn as an ordinary coloured block instead.
   */
  atEnd?: boolean
}

/**
 * The block glyph the caret uses when it sits past the last character.
 *
 * Ink trims styling from a trailing blank cell, so an inverse space at the end
 * of a line renders as nothing at all. A block glyph survives that pass while
 * showing the same single-cell caret. It is drawn as a coloured glyph, never
 * inverted, for the reason spelled out on {@link CursorLineSegment.atEnd}.
 */
export const END_OF_LINE_CARET = "█"

/**
 * Tokenize a line and split out the cell the caret occupies, so the row the
 * cursor is on can be drawn with both the caret and its mention colours.
 *
 * The composer used to fall back to unhighlighted text on whichever row held
 * the cursor, so an `@agent:` token changed colour as the cursor moved onto
 * and off its line. `cursorEnd` is the next grapheme boundary, so a caret over
 * a wide or combined character covers the whole cluster.
 */
export function highlightMentionsWithCursor(
  line: string,
  cursorCol: number,
  cursorEnd: number
): CursorLineSegment[] {
  const out: CursorLineSegment[] = []
  let offset = 0
  for (const segment of highlightMentions(line)) {
    const end = offset + segment.text.length
    if (cursorCol >= offset && cursorCol < end) {
      const kind = segment.kind ? { kind: segment.kind } : {}
      const from = cursorCol - offset
      const to = Math.min(Math.max(cursorEnd - offset, from + 1), segment.text.length)
      const before = segment.text.slice(0, from)
      const after = segment.text.slice(to)
      if (before) out.push({ text: before, ...kind })
      out.push({ text: segment.text.slice(from, to), ...kind, cursor: true })
      if (after) out.push({ text: after, ...kind })
    } else if (segment.text) {
      out.push(segment)
    }
    offset = end
  }
  // Past the last character: an empty line, or the cursor parked at the end.
  if (cursorCol >= offset) out.push({ text: END_OF_LINE_CARET, cursor: true, atEnd: true })
  return out
}
