// The text of indexed files, and the parts of it an answer shows.
//
// The index keeps places, not text. A place only means something in the revision
// it was taken from, so text is handed out only when the file still has the
// content that was indexed; otherwise the caller hears that the file has changed.

import crypto from "node:crypto"
import fsp from "node:fs/promises"

import { resolveSourcePath } from "./source-files.ts"
import type { GraphNode } from "./store.ts"

/** One revision of a file. Places in it count UTF-16 units, as JavaScript strings do. */
export interface SourceText {
  text: string
  /** Where each line starts. */
  starts: readonly number[]
}

/** Part of a file, with its place in the indexed revision. */
export interface Excerpt {
  text: string
  startLine: number
  endLine: number
  startOffset: number
  endOffset: number
  /** The symbol has more before or after it. */
  isCut: boolean
}

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1)
  return starts
}

/** The offset of a column on a 1-based line, held to the text. */
function offsetOf({ text, starts }: SourceText, line: number, col: number): number {
  const start = starts[Math.min(Math.max(line, 1), starts.length) - 1]!
  return line > starts.length ? text.length : Math.min(text.length, start + col)
}

/** The 1-based line an offset is on. */
function lineOf(starts: readonly number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (starts[middle]! <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

/** Where in `body` to start so that `size` characters show the most of `words` (`queryWords`). */
function bestStart(body: string, size: number, words: readonly string[]): number {
  const found = words.flatMap((word) => {
    const at = body.search(new RegExp(word, "iu"))
    return at === -1 ? [] : [{ at, end: at + word.length }]
  })
  if (found.every(({ end }) => end <= size)) return 0
  let best = { start: 0, count: found.filter(({ end }) => end <= size).length }
  for (const { at } of found) {
    // Some of what stands before it, from the start of a line where there is one.
    const near = Math.max(0, at - Math.floor(size / 4))
    const line = body.indexOf("\n", near)
    const start = near === 0 ? 0 : line !== -1 && line < at ? line + 1 : near
    const count = found.filter((word) => word.at >= start && word.end <= start + size).length
    if (count > best.count) best = { start, count }
  }
  return best.start
}

/** At most `size` characters of `node`, around the first of `words` when they do not start it. */
export function excerptOf(
  source: SourceText,
  node: Pick<GraphNode, "start_line" | "start_col" | "end_line" | "end_col">,
  size: number,
  words: readonly string[] = []
): Excerpt {
  const from = offsetOf(source, node.start_line, node.start_col)
  const to = Math.max(from, offsetOf(source, node.end_line, node.end_col))
  let start = from
  if (to - from > size) start += bestStart(source.text.slice(from, to), size, words)
  let end = Math.min(to, start + size)
  // Not between the two halves of one character.
  if (start > from && /[\uDC00-\uDFFF]/.test(source.text[start] ?? "")) start -= 1
  if (end < to && /[\uDC00-\uDFFF]/.test(source.text[end] ?? "")) end -= 1
  return {
    text: source.text.slice(start, end),
    startLine: lineOf(source.starts, start),
    endLine: lineOf(source.starts, Math.max(start, end - 1)),
    startOffset: start,
    endOffset: end,
    isCut: start > from || end < to,
  }
}

export interface SourceTexts {
  /**
   * The file's text if it still is the revision with this content hash, else null.
   */
  read(rel: string, hash: string): Promise<SourceText | null>
}

/** Texts kept between two questions about the same files. */
const KEPT = 8

interface Kept {
  hash: string
  size: number
  mtimeMs: number
  source: SourceText
}

/** Reads files below `root`, a path without symbolic links, of at most `maxBytes`. */
export function createSourceTexts(root: string, maxBytes: number): SourceTexts {
  const kept = new Map<string, Kept>()
  return {
    async read(rel, hash) {
      const absolute = resolveSourcePath(root, rel)
      if (!absolute) return null
      try {
        const stat = await fsp.stat(absolute)
        if (stat.size > maxBytes) return null
        const known = kept.get(rel)
        kept.delete(rel)
        if (known?.hash === hash && known.size === stat.size && known.mtimeMs === stat.mtimeMs) {
          kept.set(rel, known)
          return known.source
        }
        const bytes = await fsp.readFile(absolute)
        if (crypto.createHash("sha1").update(bytes).digest("hex") !== hash) return null
        // Decoded as the writer decodes it, which leaves out a byte order mark.
        const text = new TextDecoder().decode(bytes)
        const source = { text, starts: lineStarts(text) }
        kept.set(rel, { hash, size: stat.size, mtimeMs: stat.mtimeMs, source })
        for (const oldest of kept.keys()) {
          if (kept.size <= KEPT) break
          kept.delete(oldest)
        }
        return source
      } catch {
        // Replaced or removed since it was indexed.
        return null
      }
    },
  }
}
