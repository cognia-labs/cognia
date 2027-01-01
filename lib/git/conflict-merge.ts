/**
 * Three-way line merge of a conflicted file, as blocks a person decides one by
 * one.
 *
 * What only one side changed, or both changed the same way, is settled and
 * appears once. The rest is a conflict block per spot, by git's own rule: two
 * changes that touch are in conflict, even when they do not overlap.
 */

import { diffLines } from "@/lib/artifacts/diff"
import { fnv1aHash } from "@/lib/git/hunk-review"
import type { GitConflict } from "@cognia/plugin-contract/types/git/index"

export interface ConflictBlock {
  kind: "conflict"
  ours: string[]
  theirs: string[]
  /** What both sides started from around here; `null` when there is no ancestor. */
  base: string[] | null
}

export type MergeBlock = { kind: "settled"; lines: string[] } | ConflictBlock

export interface MergeBlocks {
  blocks: MergeBlock[]
  /** Whether the merged file ends in a newline. */
  finalNewline: boolean
}

/** `both` keeps the current side first, `bothReversed` the incoming one. */
export type ConflictChoice = "ours" | "theirs" | "both" | "bothReversed"

/** One replaced range of the base, `[start, end)`. */
interface Edit {
  start: number
  end: number
  lines: string[]
}

const OPEN_MARKER = "<<<<<<< current"
const MIDDLE_MARKER = "======="
const CLOSE_MARKER = ">>>>>>> incoming"

function splitLines(text: string): { lines: string[]; finalNewline: boolean } {
  if (text === "") return { lines: [], finalNewline: false }
  const finalNewline = text.endsWith("\n")
  return { lines: (finalNewline ? text.slice(0, -1) : text).split("\n"), finalNewline }
}

/** `null` when the two are too different to line up within the budget. */
function editsBetween(base: string[], side: string[], budget?: number): Edit[] | null {
  let exhausted = false
  const rows = diffLines(base, side, { budget, onBudgetExhausted: () => (exhausted = true) })
  if (exhausted) return null
  const edits: Edit[] = []
  let at = 0
  let open: Edit | null = null
  for (const row of rows) {
    if (row.type === "unchanged") {
      open = null
      at += 1
      continue
    }
    if (!open) {
      open = { start: at, end: at, lines: [] }
      edits.push(open)
    }
    if (row.type === "removed") {
      at += 1
      open.end = at
    } else {
      open.lines.push(row.content)
    }
  }
  return edits
}

/** The side's text for base range `[start, end)`, given its edits in there. */
function spanOf(base: string[], start: number, end: number, edits: Edit[]): string[] {
  const out: string[] = []
  let at = start
  for (const edit of edits) {
    out.push(...base.slice(at, edit.start), ...edit.lines)
    at = edit.end
  }
  out.push(...base.slice(at, end))
  return out
}

function sameLines(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index])
}

/**
 * Lines up a conflict. `null` when the versions cannot be lined up (binary, a
 * deleted side, or too different): there is nothing safe to combine then, and
 * the file has to be written by hand or taken from one side.
 */
export function mergeBlocks(conflict: GitConflict, budget?: number): MergeBlocks | null {
  if (
    conflict.isBinary ||
    conflict.oursState === "binary" ||
    conflict.theirsState === "binary" ||
    conflict.oursState === "absent" ||
    conflict.theirsState === "absent"
  ) {
    return null
  }
  const ours = splitLines(conflict.ours)
  const theirs = splitLines(conflict.theirs)
  const base = conflict.base === null ? null : splitLines(conflict.base)

  const blocks: MergeBlock[] = []
  const settle = (lines: string[]) => {
    if (lines.length === 0) return
    const last = blocks.at(-1)
    if (last?.kind === "settled") last.lines.push(...lines)
    else blocks.push({ kind: "settled", lines: [...lines] })
  }
  /** Both sides changed a region: what they agree on inside it is settled too. */
  const contest = (mine: string[], incoming: string[], origin: string[] | null): void => {
    const inner = editsBetween(mine, incoming, budget)
    if (!inner) {
      blocks.push({ kind: "conflict", ours: mine, theirs: incoming, base: origin })
      return
    }
    let at = 0
    for (const edit of inner) {
      settle(mine.slice(at, edit.start))
      blocks.push({
        kind: "conflict",
        ours: mine.slice(edit.start, edit.end),
        theirs: edit.lines,
        base: origin,
      })
      at = edit.end
    }
    settle(mine.slice(at))
  }

  if (!base) {
    if (!editsBetween(ours.lines, theirs.lines, budget)) return null
    contest(ours.lines, theirs.lines, null)
  } else {
    const mine = editsBetween(base.lines, ours.lines, budget)
    const incoming = editsBetween(base.lines, theirs.lines, budget)
    if (!mine || !incoming) return null
    let at = 0
    let m = 0
    let i = 0
    while (m < mine.length || i < incoming.length) {
      const start = Math.min(mine[m]?.start ?? Infinity, incoming[i]?.start ?? Infinity)
      settle(base.lines.slice(at, start))
      const [mineFrom, incomingFrom] = [m, i]
      let end = start
      let grew = true
      while (grew) {
        grew = false
        for (; m < mine.length && mine[m].start <= end; m++, grew = true) {
          end = Math.max(end, mine[m].end)
        }
        for (; i < incoming.length && incoming[i].start <= end; i++, grew = true) {
          end = Math.max(end, incoming[i].end)
        }
      }
      const mineSpan = spanOf(base.lines, start, end, mine.slice(mineFrom, m))
      const incomingSpan = spanOf(base.lines, start, end, incoming.slice(incomingFrom, i))
      if (i === incomingFrom || sameLines(mineSpan, incomingSpan)) settle(mineSpan)
      else if (m === mineFrom) settle(incomingSpan)
      else contest(mineSpan, incomingSpan, base.lines.slice(start, end))
      at = end
    }
    settle(base.lines.slice(at))
  }

  return {
    blocks,
    finalNewline:
      ours.finalNewline === theirs.finalNewline || !base
        ? ours.finalNewline || theirs.finalNewline
        : ours.finalNewline === base.finalNewline
          ? theirs.finalNewline
          : ours.finalNewline,
  }
}

export function conflictBlocks(merge: MergeBlocks): ConflictBlock[] {
  return merge.blocks.filter((block): block is ConflictBlock => block.kind === "conflict")
}

export function chosenLines(block: ConflictBlock, choice: ConflictChoice): string[] {
  switch (choice) {
    case "ours":
      return block.ours
    case "theirs":
      return block.theirs
    case "both":
      return [...block.ours, ...block.theirs]
    case "bothReversed":
      return [...block.theirs, ...block.ours]
  }
}

/**
 * The file with `choices` applied, by conflict index. A spot without a choice
 * is written with conflict markers, see {@link hasOpenMarkers}.
 */
export function mergedText(
  merge: MergeBlocks,
  choices: Readonly<Record<number, ConflictChoice>>
): string {
  const lines: string[] = []
  let index = 0
  for (const block of merge.blocks) {
    if (block.kind === "settled") {
      lines.push(...block.lines)
      continue
    }
    const choice = choices[index++]
    lines.push(...(choice ? chosenLines(block, choice) : markedLines(block.ours, block.theirs)))
  }
  return joinLines(lines, merge.finalNewline)
}

/** Both whole files between one pair of markers, when they cannot be lined up. */
export function markedText(conflict: GitConflict): string {
  const ours = splitLines(conflict.ours)
  const theirs = splitLines(conflict.theirs)
  return joinLines(markedLines(ours.lines, theirs.lines), ours.finalNewline || theirs.finalNewline)
}

function joinLines(lines: string[], finalNewline: boolean): string {
  return lines.length === 0 ? "" : lines.join("\n") + (finalNewline ? "\n" : "")
}

function markedLines(ours: string[], theirs: string[]): string[] {
  return [OPEN_MARKER, ...ours, MIDDLE_MARKER, ...theirs, CLOSE_MARKER]
}

/** Whether a spot {@link mergedText} or {@link markedText} marked is still open. */
export function hasOpenMarkers(text: string): boolean {
  return text
    .split("\n")
    .some((line) => line.trimEnd() === OPEN_MARKER || line.trimEnd() === CLOSE_MARKER)
}

/** Which conflict this is. The same path conflicts again with different content. */
export function conflictId(conflict: GitConflict): string {
  const { stages } = conflict
  return stages
    ? [stages.ours, stages.theirs, stages.base].map((oid) => oid ?? "-").join(":")
    : fnv1aHash([conflict.ours, conflict.theirs, conflict.base ?? ""].join("\0"))
}
