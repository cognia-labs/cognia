/**
 * Cut a hunk's patch down to chosen lines, so part of one hunk can be staged or
 * unstaged on its own.
 *
 * The Host applies a hunk patch to the index, forwards to stage and in reverse
 * to unstage. The side already in the index has to match it exactly: the old
 * side when staging, the new side when unstaging. A line that is left out
 * therefore stays as context when that side has it, and disappears when it does
 * not. Pure: text in, text out.
 */

export type PartialPatchDirection = "stage" | "unstage"

interface PatchLine {
  kind: "context" | "add" | "del"
  text: string
  /** A `\ No newline at end of file` marker followed it. */
  noEol: boolean
  /** Picked; always true for context. */
  picked: boolean
}

interface ParsedHunk {
  header: string[]
  oldStart: number
  newStart: number
  section: string
  lines: PatchLine[]
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/
const KIND: Record<string, PatchLine["kind"]> = { " ": "context", "+": "add", "-": "del" }
const MARK: Record<PatchLine["kind"], string> = { context: " ", add: "+", del: "-" }

/** `null` for anything that is not one file header and one hunk. */
function parse(patch: string, picked: ReadonlySet<number>): ParsedHunk | null {
  const rows = patch.split("\n")
  if (rows.at(-1) === "") rows.pop()
  const at = rows.findIndex((row) => row.startsWith("@@ "))
  const match = at === -1 ? null : HUNK_HEADER.exec(rows[at])
  if (!match) return null
  const lines: PatchLine[] = []
  for (const row of rows.slice(at + 1)) {
    if (row.startsWith("\\")) {
      const last = lines.at(-1)
      if (!last) return null
      last.noEol = true
      continue
    }
    // Some producers drop the single space of an empty context line.
    const kind = row === "" ? "context" : KIND[row[0]]
    if (!kind) return null
    const index = lines.length
    lines.push({
      kind,
      text: row.slice(1),
      noEol: false,
      picked: kind === "context" || picked.has(index),
    })
  }
  return {
    header: rows.slice(0, at),
    oldStart: Number(match[1]),
    newStart: Number(match[2]),
    section: match[3],
    lines,
  }
}

/** Swap the two sides: what was added is removed, and the other way round. */
function swapSides(lines: readonly PatchLine[]): PatchLine[] {
  return lines.map((line) => ({
    ...line,
    kind: line.kind === "add" ? "del" : line.kind === "del" ? "add" : "context",
  }))
}

/**
 * Put the first removed line of a change beside the first added one, and so on.
 * A patch lists all removals before all additions, and with the second of two
 * replaced lines left out, that order would move the first below it.
 */
function pairChanges(lines: readonly PatchLine[]): PatchLine[] {
  const out: PatchLine[] = []
  for (let at = 0; at < lines.length;) {
    if (lines[at].kind === "context") {
      out.push(lines[at++])
      continue
    }
    const dels: PatchLine[] = []
    const adds: PatchLine[] = []
    while (at < lines.length && lines[at].kind !== "context") {
      const line = lines[at++]
      ;(line.kind === "del" ? dels : adds).push(line)
    }
    for (let pair = 0; pair < Math.max(dels.length, adds.length); pair += 1) {
      if (dels[pair]) out.push(dels[pair])
      if (adds[pair]) out.push(adds[pair])
    }
  }
  return out
}

/** Keep the old side whole; give the new side only the picked changes. */
function cutForward(lines: readonly PatchLine[]): PatchLine[] {
  const kept = pairChanges(lines).flatMap((line): PatchLine[] => {
    if (line.picked) return [line]
    return line.kind === "del" ? [{ ...line, kind: "context" }] : []
  })
  const last = kept.findLastIndex((line) => line.kind !== "del")
  return kept.flatMap((line, index): PatchLine[] => {
    if (!line.noEol || line.kind === "del" || index === last) return [line]
    // No longer the last line of the new side, so there it needs its newline.
    if (line.kind === "add") return [{ ...line, noEol: false }]
    return [
      { ...line, kind: "del" },
      { ...line, kind: "add", noEol: false },
    ]
  })
}

/** `a/x` ⇄ `b/x`, quoted or not. */
function onSide(token: string, side: "a" | "b"): string {
  return token.replace(/^("?)[ab]\//, `$1${side}/`)
}

/**
 * The file header of a cut patch: a plain edit of the file the index has. Part
 * of a deletion leaves the file there, part of a rename or a mode change is
 * neither. A file the index does not have yet keeps its own header, which is
 * what creates it. `null` when the patch names no usable file.
 */
function cutHeader(header: readonly string[], direction: PartialPatchDirection): string[] | null {
  const find = (mark: string) => header.find((row) => row.startsWith(mark))?.slice(mark.length)
  const oldFile = find("--- ")
  const newFile = find("+++ ")
  if (!oldFile || !newFile) return null
  const indexed = direction === "stage" ? oldFile : newFile
  if (indexed === "/dev/null") return [...header]
  const before = onSide(indexed, "a")
  const after = onSide(indexed, "b")
  const bare = (token: string) => token.replace(/\t.*$/, "")
  return [`diff --git ${bare(before)} ${bare(after)}`, `--- ${before}`, `+++ ${after}`]
}

/**
 * The patch that stages (or unstages) only the picked lines of `patch`.
 * `picked` holds positions among the hunk's lines, as `GitHunk.lines` numbers
 * them. The whole patch when every change is picked, `null` when none is or the
 * patch cannot be cut.
 */
export function partialHunkPatch(
  patch: string,
  picked: ReadonlySet<number>,
  direction: PartialPatchDirection
): string | null {
  const hunk = parse(patch, picked)
  if (!hunk) return null
  const changes = hunk.lines.filter((line) => line.kind !== "context")
  const chosen = changes.filter((line) => line.picked).length
  if (chosen === 0) return null
  if (chosen === changes.length) return patch

  const header = cutHeader(hunk.header, direction)
  if (!header) return null
  const lines =
    direction === "stage" ? cutForward(hunk.lines) : swapSides(cutForward(swapSides(hunk.lines)))

  const oldCount = lines.filter((line) => line.kind !== "add").length
  const newCount = lines.filter((line) => line.kind !== "del").length
  // Both sides start where the side in the index has the hunk.
  const first = Math.max(1, direction === "stage" ? hunk.oldStart : hunk.newStart)
  const range = (count: number) => (count === 0 ? `${first - 1},0` : `${first},${count}`)
  return [
    ...header,
    `@@ -${range(oldCount)} +${range(newCount)} @@${hunk.section}`,
    ...lines.flatMap((line) => [
      `${MARK[line.kind]}${line.text}`,
      ...(line.noEol ? ["\\ No newline at end of file"] : []),
    ]),
    "",
  ].join("\n")
}
