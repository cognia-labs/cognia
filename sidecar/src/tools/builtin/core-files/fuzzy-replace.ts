// Edits use exact spans, with a unique line-aligned fallback for whitespace
// drift. Never use similarity to infer the old value of a changed expression.

export type ReplaceErrorCode = "not_found" | "not_unique"

/** A character span in the original content. */
interface Range {
  start: number
  end: number
}

/** What a successful replacement reports. */
export interface ReplaceResult {
  content: string
  matched: string
  count: number
  /** Start of the first replacement, or -1. */
  firstIndex: number
  /** Each replaced span, in ORIGINAL-content coordinates. */
  targets: { start: number; oldLen: number }[]
  newLen: number
}

export class ReplaceError extends Error {
  declare code: ReplaceErrorCode
  constructor(code: ReplaceErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

function allIndices(haystack: string, needle: string, replaceAll: boolean): number[] {
  const out: number[] = []
  let i = haystack.indexOf(needle)
  while (i !== -1) {
    out.push(i)
    i = haystack.indexOf(needle, i + (replaceAll ? needle.length : 1))
  }
  return out
}

/**
 * Match on lines: returns char ranges in `content` whose trimmed lines equal
 * the trimmed lines of `needle` (same line count).
 */
function lineMatches(
  content: string,
  needle: string,
  normalize: (line: string) => string
): Range[] {
  const contentLines = content.split("\n")
  const needleLines = needle.split("\n")
  const includeNewline = needle.endsWith("\n")
  if (includeNewline) needleLines.pop()
  const normNeedle = needleLines.map(normalize)
  const ranges: Range[] = []
  // Precompute char offsets per line start.
  const offsets: number[] = new Array(contentLines.length)
  let acc = 0
  for (let i = 0; i < contentLines.length; i++) {
    offsets[i] = acc
    acc += contentLines[i]!.length + 1
  }
  outer: for (let i = 0; i + needleLines.length <= contentLines.length; i++) {
    for (let j = 0; j < needleLines.length; j++) {
      if (normalize(contentLines[i + j]!) !== normNeedle[j]) continue outer
    }
    const start = offsets[i]!
    const lastIdx = i + needleLines.length - 1
    const end = offsets[lastIdx]! + contentLines[lastIdx]!.length
    if (includeNewline && end === content.length) continue
    ranges.push({ start, end: includeNewline ? end + 1 : end })
  }
  return ranges
}

/**
 * Replace `oldString` with `newString` in `content`.
 *
 * Throws a {@link ReplaceError}: `not_found` when no strategy matches,
 * `not_unique` when multiple matches exist and `replaceAll` is false.
 */
export function replaceWithFallback(
  content: string,
  oldString: unknown,
  newString: string,
  replaceAll = false
): ReplaceResult {
  if (typeof oldString !== "string" || oldString.length === 0) {
    throw new ReplaceError("not_found", "old_string must be a non-empty string")
  }
  if (oldString === newString) {
    throw new ReplaceError("not_found", "old_string and new_string are identical")
  }

  // Strategy 1: exact.
  {
    const idx = allIndices(content, oldString, replaceAll)
    if (idx.length === 1 || (replaceAll && idx.length > 0)) {
      return applyAtIndices(content, idx, oldString.length, newString, "exact", replaceAll)
    }
    if (idx.length > 1) {
      throw new ReplaceError(
        "not_unique",
        `old_string matches ${idx.length} locations. Provide more surrounding context to make it unique, or pass replace_all=true.`
      )
    }
  }

  // Only accept one unambiguous line match. Preserve whitespace in quoted text.
  const strategies: [string, (line: string) => string][] = [
    ["line-trimmed", (l) => l.trim()],
    [
      "whitespace-normalized",
      (l) => (/["'\x60]/.test(l) ? l.trim() : l.replace(/[ \t]+/g, " ").trim()),
    ],
  ]
  for (const [name, normalize] of strategies) {
    const ranges = lineMatches(content, oldString, normalize)
    if (ranges.length === 1) {
      return applyAtRanges(content, ranges, newString, name)
    }
    if (ranges.length > 1 && !replaceAll) {
      throw new ReplaceError(
        "not_unique",
        `old_string fuzzy-matches ${ranges.length} locations (${name}). Provide more surrounding context.`
      )
    }
  }

  throw new ReplaceError(
    "not_found",
    "old_string was not found in the file (after exact and fuzzy matching). Re-read the file and copy the text exactly."
  )
}

function applyAtIndices(
  content: string,
  indices: number[],
  oldLen: number,
  newString: string,
  matched: string,
  replaceAll: boolean
): ReplaceResult {
  const idx = replaceAll ? indices : indices.slice(0, 1)
  return applyAtRanges(
    content,
    idx.map((start) => ({ start, end: start + oldLen })),
    newString,
    matched
  )
}

function applyAtRanges(
  content: string,
  ranges: Range[],
  newString: string,
  matched: string
): ReplaceResult {
  // Ranges from a single strategy never overlap; apply in order.
  let out = ""
  let prev = 0
  // `targets` carries each replaced span in ORIGINAL-content coordinates so
  // callers can locate the edit (the post-edit snippet, multi_edit anchor
  // tracking). `firstIndex` is the start of the first replacement — identical
  // in the produced text because everything before it is untouched.
  const targets = ranges.map((r) => ({ start: r.start, oldLen: r.end - r.start }))
  for (const r of ranges) {
    out += content.slice(prev, r.start) + newString
    prev = r.end
  }
  out += content.slice(prev)
  return {
    content: out,
    matched,
    count: ranges.length,
    firstIndex: ranges.length > 0 ? ranges[0]!.start : -1,
    targets,
    newLen: newString.length,
  }
}
