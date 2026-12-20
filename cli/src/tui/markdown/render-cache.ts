/**
 * Memoization for the markdown path, keyed by content (and, for code, by
 * theme). highlight.js (not the lexer) is the dominant cost of re-rendering a
 * completed code block; these bounded LRU caches make an unchanged block O(1)
 * to re-render, so a busy turn (and any transcript re-render that remounts
 * `<Static>`) stays cheap. The growing in-flight answer does not go through
 * the whole-text LRU: `StreamingMarkdownTokenizer` lexes only its tail.
 *
 * Cache hits return the exact same value a direct call would, so output is
 * identical — only the work is saved. Caches are process-wide and bounded; the
 * LRU eviction keeps memory flat regardless of stream length.
 */
import { LruCache } from "@cognia/primitives/lru-cache"

import { highlightBlockLines, highlightCode } from "./highlight"
import { tokenizeMarkdown } from "./tokenize"
import type { ThemePalette } from "../theme/palette"
import type { Theme } from "cli-highlight"
import type { MdLine } from "./types"
import { measurePhase } from "../runtime/render-diagnostics"

export { LruCache } from "@cognia/primitives/lru-cache"

const NUL = "\0"

const TOKENIZE_CACHE = new LruCache<MdLine[]>(128, {
  maxWeight: 4 * 1024 * 1024,
  weigh: (lines) => lines.length * 128,
})
const HIGHLIGHT_CACHE = new LruCache<string>(512, {
  maxWeight: 4 * 1024 * 1024,
  weigh: (value) => value.length * 2,
})
const HIGHLIGHT_BLOCK_CACHE = new LruCache<string[]>(256, {
  maxWeight: 4 * 1024 * 1024,
  weigh: (lines) => lines.reduce((sum, line) => sum + line.length * 2 + 32, 0),
})

/** {@link tokenizeMarkdown} with an LRU on the raw source. */
export function tokenizeCached(raw: string): MdLine[] {
  const hit = TOKENIZE_CACHE.get(raw)
  if (hit) return hit
  const lines = measurePhase("markdown", () => tokenizeMarkdown(raw))
  TOKENIZE_CACHE.set(raw, lines)
  return lines
}

/**
 * A stable string identifying a palette's code-highlight colours, so a theme
 * change busts the highlight cache but identical themes share entries.
 */
export function themeCodeKey(palette: ThemePalette): string {
  return [
    palette.codeHighlight ?? "",
    palette.codeKeyword,
    palette.codeString,
    palette.codeNumber,
    palette.codeComment,
    palette.codeFunction,
    palette.codeBuiltin,
  ].join(NUL)
}

/**
 * {@link highlightCode} with an LRU keyed by (themeKey, lang, code). `theme` is
 * the already-built cli-highlight theme (or undefined for the default); `key`
 * identifies it for the cache (see {@link themeCodeKey}).
 */
export function highlightCached(
  code: string,
  lang: string | undefined,
  theme: Theme | undefined,
  key: string
): string {
  if (!code) return ""
  const cacheKey = `${key}${NUL}${lang ?? ""}${NUL}${code}`
  const hit = HIGHLIGHT_CACHE.get(cacheKey)
  if (hit !== undefined) return hit
  const out = highlightCode(code, lang, theme)
  HIGHLIGHT_CACHE.set(cacheKey, out)
  return out
}

/**
 * Whole-block syntax highlighting with an LRU keyed by (themeKey, lang, fullBlock).
 * Every line in a fenced code block hits this cache in O(1) while preserving
 * multi-line lexer state.
 */
export function highlightBlockLinesCached(
  code: string,
  lang: string | undefined,
  theme: Theme | undefined,
  key: string
): string[] {
  if (!code) return [""]
  const cacheKey = `${key}${NUL}${lang ?? ""}${NUL}${code}`
  const hit = HIGHLIGHT_BLOCK_CACHE.get(cacheKey)
  if (hit !== undefined) return hit
  const out = highlightBlockLines(code, lang, theme)
  HIGHLIGHT_BLOCK_CACHE.set(cacheKey, out)
  return out
}
