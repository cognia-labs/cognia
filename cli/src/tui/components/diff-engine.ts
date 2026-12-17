/** Shared monotone alignment for tool previews, approvals and Git patches. */
import { INTRALINE_MIN_SIMILARITY } from "@/lib/artifacts/diff-view-model"
import { computeIntralineDiff } from "@/lib/chat/intraline-diff"
import type { DiffLine, PatchSegment } from "../markdown/types"

/** Tokenise for word diff: identifier-ish runs, whitespace, then punctuation. */
const TOKEN_RE = /[\p{L}\p{N}_$]+|\s+|[^\s\p{L}\p{N}_$]+/gu

/** Above this token count per side the O(n·m) LCS is not worth it. */
const LCS_TOKEN_CAP = 64

function tokenize(text: string): string[] {
  return text.match(TOKEN_RE) ?? []
}

function toSegments(tokens: string[], matched: boolean[]): PatchSegment[] {
  const out: PatchSegment[] = []
  tokens.forEach((token, index) => {
    const hot = !matched[index]
    const last = out[out.length - 1]
    if (last && Boolean(last.hot) === hot) last.text += token
    else out.push({ text: token, ...(hot ? { hot: true } : {}) })
  })
  return out
}

/**
 * Common-prefix/suffix fallback when a full token LCS would be too big. Marks
 * everything between the shared edges as changed — coarser, but bounded.
 */
function edgeSegments(a: string[], b: string[]): { matchedA: boolean[]; matchedB: boolean[] } {
  const matchedA = Array(a.length).fill(false)
  const matchedB = Array(b.length).fill(false)
  let lo = 0
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) {
    matchedA[lo] = matchedB[lo] = true
    lo++
  }
  let hi = 0
  while (
    hi < a.length - lo &&
    hi < b.length - lo &&
    a[a.length - 1 - hi] === b[b.length - 1 - hi]
  ) {
    matchedA[a.length - 1 - hi] = matchedB[b.length - 1 - hi] = true
    hi++
  }
  return { matchedA, matchedB }
}

/**
 * Token-level diff of one deleted line against one added line, GitHub's
 * intra-line highlight. Returns per-line segments with `hot` on the tokens that
 * actually changed; identical lines produce no hot segments at all.
 */
export function diffSegments(
  oldText: string,
  newText: string
): { old: PatchSegment[]; next: PatchSegment[] } {
  const a = tokenize(oldText)
  const b = tokenize(newText)
  if (a.join("") === b.join("")) {
    return { old: [{ text: oldText }], next: [{ text: newText }] }
  }
  if (a.length > LCS_TOKEN_CAP || b.length > LCS_TOKEN_CAP) {
    const { matchedA, matchedB } = edgeSegments(a, b)
    return { old: toSegments(a, matchedA), next: toSegments(b, matchedB) }
  }
  // Classic LCS over tokens, then mark unmatched tokens as changed.
  const rows = a.length + 1
  const cols = b.length + 1
  const dp = new Uint32Array(rows * cols)
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      dp[i * cols + j] =
        a[i - 1] === b[j - 1]
          ? dp[(i - 1) * cols + j - 1] + 1
          : Math.max(dp[(i - 1) * cols + j], dp[i * cols + j - 1])
    }
  }
  const matchedA = Array(a.length).fill(false)
  const matchedB = Array(b.length).fill(false)
  let i = a.length
  let j = b.length
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      matchedA[i - 1] = matchedB[j - 1] = true
      i--
      j--
    } else if (dp[(i - 1) * cols + j] >= dp[i * cols + j - 1]) {
      i--
    } else {
      j--
    }
  }
  return { old: toSegments(a, matchedA), next: toSegments(b, matchedB) }
}

type Line = Pick<DiffLine, "text" | "segments" | "whitespaceOnly" | "moved"> & { kind: string }

/** One budget per document (including all its files, scopes and hunks). */
export const DIFF_BUDGET_MS = 250
export const FIRST_PAINT_MS = 12
export function diffBudget(ms = DIFF_BUDGET_MS) {
  return { until: performance.now() + ms, comparisons: 4096, deferred: false, deferLarge: false }
}

/** Weight exact anchors above edits. Avoid expensive character comparisons for
 * minified input and repeated indentation without any shared source text. */
function similarity(a: string, b: string) {
  const left = a.trim(),
    right = b.trim()
  if (!left || !right) return 0
  if (left === right) return 2
  if (left.length + right.length > 512) return 0
  const diff = computeIntralineDiff(left, right)
  if (!diff) return 0
  const equal = diff.removed.reduce((sum, s) => sum + (s.kind === "equal" ? s.value.length : 0), 0)
  if (equal < Math.min(left.length, right.length) * INTRALINE_MIN_SIMILARITY) return 0
  return (2 * equal) / (left.length + right.length)
}

/** Maximise total similarity subject to preserving order and using each row
 * once. Ties with an equally good gap are left unpaired. */
export function* alignDiffRows<T extends Line>(
  rows: T[],
  pairs: Map<T, T>,
  budget: ReturnType<typeof diffBudget>,
  opts?: { requireMixed?: boolean }
): Generator<void> {
  let yieldAt = performance.now() + 4
  let i = 0
  while (i < rows.length) {
    if (rows[i].kind !== "del") {
      i++
      continue
    }
    const start = i
    while (rows[i]?.kind === "del") i++
    const added = i
    while (rows[i]?.kind === "add") i++
    const n = added - start,
      m = i - added
    if (!m || n * m > budget.comparisons) continue
    if (budget.deferLarge && n * m > 256) yield
    budget.comparisons -= n * m
    const width = m + 1
    const scores = new Float64Array((n + 1) * width)
    const paired = new Uint8Array(scores.length)
    for (let a = 1; a <= n; a++) {
      for (let b = 1; b <= m; b++) {
        if (performance.now() >= yieldAt) {
          yield
          yieldAt = performance.now() + 4
        }
        if (performance.now() >= budget.until) {
          budget.deferred = true
          return
        }
        const at = a * width + b
        const gap = Math.max(scores[at - width], scores[at - 1])
        const score = similarity(rows[start + a - 1].text, rows[added + b - 1].text)
        const match = scores[at - width - 1] + score
        scores[at] = Math.max(gap, match)
        paired[at] = match > gap ? 1 : score && match === gap ? 2 : 0
      }
    }
    let a = n,
      b = m
    while (a && b) {
      const at = a * width + b
      if (paired[at] === 1) {
        const del = rows[start + --a],
          add = rows[added + --b]
        pairs.set(del, add)
        if (del.text !== add.text && del.text.trim() === add.text.trim()) {
          del.whitespaceOnly = add.whitespaceOnly = true
          continue
        }
        const { old, next } = diffSegments(del.text, add.text)
        const mixed = (segs: PatchSegment[]) => segs.some((s) => s.hot) && segs.some((s) => !s.hot)
        if (mixed(old) || mixed(next) || (!opts?.requireMixed && del.text === add.text)) {
          del.segments = old
          add.segments = next
        }
      } else if (paired[at] === 2) {
        // Multiple equally good assignments: keep the original rows.
        a--
        b--
      } else if (scores[at - width] >= scores[at - 1]) a--
      else b--
    }
  }
}

/** Input/render time is limited to the first slice. The document viewer
 * can complete the same algorithm after paint with the remaining budget. */
export function pairDelAddLines<T extends Line>(
  rows: T[],
  opts?: { requireMixed?: boolean },
  budget = diffBudget(FIRST_PAINT_MS)
): Map<T, T> {
  const pairs = new Map<T, T>()
  const alignment = alignDiffRows(rows, pairs, budget, opts)
  if (!alignment.next().done) budget.deferred = true
  return pairs
}

/** Unique, exact contiguous runs only. Never treat indentation-only edits as
 * guaranteed moves or pair sections from different scopes. */
export function markMoves(hunks: readonly { rows: DiffLine[] }[], budget = diffBudget()): void {
  const removed = new Map<string, DiffLine[] | null>()
  const added = new Map<string, DiffLine[] | null>()
  // Overlapping windows find a block even when a neighboring line changed
  // too. Blank lines do not count toward the threshold but must match exactly.
  for (const { rows } of hunks) {
    const starts: number[] = []
    for (let i = 0; i < rows.length; i++) {
      if (performance.now() >= budget.until) {
        budget.deferred = true
        return
      }
      const row = rows[i]
      if (row.kind !== rows[i - 1]?.kind) starts.length = 0
      if ((row.kind !== "del" && row.kind !== "add") || !row.text.trim()) continue
      starts.push(i)
      if (starts.length < 3) continue
      const first = starts.shift()!
      const block = rows.slice(first, i + 1)
      const key = block.map((row) => row.text).join("\n")
      const map = row.kind === "del" ? removed : added
      map.set(key, map.has(key) ? null : block)
    }
  }
  for (const [key, from] of removed) {
    const to = added.get(key)
    if (!from || !to || from[0].oldNo === to[0].newNo) continue
    for (let i = 0; i < from.length; i++) {
      from[i].moved = "from"
      from[i].moveLine = to[i].newNo
      to[i].moved = "to"
      to[i].moveLine = from[i].oldNo
    }
  }
}
