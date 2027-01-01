import {
  conflictBlocks,
  conflictId,
  hasOpenMarkers,
  markedText,
  mergeBlocks,
  mergedText,
  type ConflictChoice,
} from "./conflict-merge"
import type { GitConflict } from "@cognia/plugin-contract/types/git/index"

function conflict(ours: string, theirs: string, base: string | null): GitConflict {
  return { path: "a.ts", ours, theirs, base }
}

/** The merge with every open spot given the same choice. */
function merge(c: GitConflict, choice: ConflictChoice): string {
  const merged = mergeBlocks(c)!
  const choices = Object.fromEntries(conflictBlocks(merged).map((_, i) => [i, choice]))
  return mergedText(merged, choices)
}

const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("")

describe("mergeBlocks", () => {
  it.each([30, 501, 1_500, 20_000])(
    "keeps the shared lines of a %i-line file once when both sides are taken",
    (count) => {
      const lines = Array.from({ length: count }, (_, i) => `line ${i}`)
      const at = Math.floor(count / 2)
      const edit = (to: string) => lines.map((line, i) => (i === at ? to : line))
      const c = conflict(text(edit("ours")), text(edit("theirs")), text(lines))
      const merged = mergeBlocks(c)!
      expect(conflictBlocks(merged)).toEqual([
        { kind: "conflict", ours: ["ours"], theirs: ["theirs"], base: [`line ${at}`] },
      ])
      const both = merge(c, "both").split("\n")
      expect(both).toHaveLength(count + 2)
      expect(both.slice(at, at + 2)).toEqual(["ours", "theirs"])
      expect(merge(c, "ours")).toBe(c.ours)
      expect(merge(c, "theirs")).toBe(c.theirs)
      expect(
        merge(c, "bothReversed")
          .split("\n")
          .slice(at, at + 2)
      ).toEqual(["theirs", "ours"])
    }
  )

  it("settles what only one side changed and what both changed alike", () => {
    const merged = mergeBlocks(
      conflict("A\nb\nc\nx\nSAME\n", "a\nb\nC\nx\nSAME\n", "a\nb\nc\nx\nd\n")
    )!
    expect(merged.blocks).toEqual([{ kind: "settled", lines: ["A", "b", "C", "x", "SAME"] }])
    expect(mergedText(merged, {})).toBe("A\nb\nC\nx\nSAME\n")
  })

  it("finds each spot on its own, so each can be decided differently", () => {
    const c = conflict("1o\nx\ny\n2o\n", "1t\nx\ny\n2t\n", "1\nx\ny\n2\n")
    const merged = mergeBlocks(c)!
    expect(conflictBlocks(merged)).toHaveLength(2)
    expect(mergedText(merged, { 0: "ours", 1: "theirs" })).toBe("1o\nx\ny\n2t\n")
  })

  it("treats changes that touch as a conflict, as git does", () => {
    const merged = mergeBlocks(conflict("A\nb\n", "a\nB\n", "a\nb\n"))!
    expect(conflictBlocks(merged)).toHaveLength(1)
    expect(conflictBlocks(merged)[0].base).toEqual(["a", "b"])
  })

  it("keeps one side's deletion against the other side's edit as a choice", () => {
    const merged = mergeBlocks(conflict("a\nc\n", "a\nB\nc\n", "a\nb\nc\n"))!
    expect(conflictBlocks(merged)).toEqual([
      { kind: "conflict", ours: [], theirs: ["B"], base: ["b"] },
    ])
    expect(mergedText(merged, { 0: "ours" })).toBe("a\nc\n")
  })

  it("merges two new files line by line when there is no ancestor", () => {
    const merged = mergeBlocks(conflict("same\nours\n", "same\ntheirs\n", null))!
    expect(merged.blocks).toEqual([
      { kind: "settled", lines: ["same"] },
      { kind: "conflict", ours: ["ours"], theirs: ["theirs"], base: null },
    ])
  })

  it("carries a changed newline at the end of the file", () => {
    expect(mergedText(mergeBlocks(conflict("a", "a\n", "a\n"))!, {})).toBe("a")
    expect(mergedText(mergeBlocks(conflict("a\n", "a", "a\n"))!, {})).toBe("a")
    expect(merge(conflict("a\n", "b", null), "both")).toBe("a\nb\n")
    expect(merge(conflict("a", "b", null), "both")).toBe("a\nb")
  })

  it("keeps blank lines and CRLF as they are", () => {
    expect(merge(conflict("\n", "x\n", ""), "both")).toBe("\nx\n")
    const crlf = conflict("a\r\nO\r\n", "a\r\nT\r\n", "a\r\nb\r\n")
    expect(merge(crlf, "both")).toBe("a\r\nO\r\nT\r\n")
  })

  it("refuses instead of guessing when the versions cannot be lined up", () => {
    const unrelated = (prefix: string) =>
      text(Array.from({ length: 400 }, (_, i) => `${prefix} ${i}`))
    const c = conflict(unrelated("ours"), unrelated("theirs"), unrelated("base"))
    expect(mergeBlocks(c, 100)).toBeNull()
    expect(mergeBlocks({ ...c, base: null }, 100)).toBeNull()
  })

  it("has nothing to line up for a binary file or a deleted side", () => {
    expect(mergeBlocks({ ...conflict("", "", null), isBinary: true })).toBeNull()
    expect(mergeBlocks({ ...conflict("", "x\n", "y\n"), oursState: "absent" })).toBeNull()
    expect(mergeBlocks({ ...conflict("x\n", "", "y\n"), theirsState: "absent" })).toBeNull()
  })
})

describe("open markers", () => {
  it("marks a spot nobody decided and notices while it is there", () => {
    const merged = mergeBlocks(conflict("a\nO\n", "a\nT\n", "a\nb\n"))!
    const open = mergedText(merged, {})
    expect(open).toBe("a\n<<<<<<< current\nO\n=======\nT\n>>>>>>> incoming\n")
    expect(hasOpenMarkers(open)).toBe(true)
    expect(hasOpenMarkers(open.replace("<<<<<<< current\n", ""))).toBe(true)
    expect(hasOpenMarkers(mergedText(merged, { 0: "ours" }))).toBe(false)
  })

  it("does not take a heading underline or somebody else's marker for its own", () => {
    expect(hasOpenMarkers("Title\n=======\n<<<<<<< HEAD\n")).toBe(false)
  })

  it("puts both whole files between markers", () => {
    expect(markedText(conflict("o\n", "t\n", null))).toBe(
      "<<<<<<< current\no\n=======\nt\n>>>>>>> incoming\n"
    )
  })
})

describe("conflictId", () => {
  it("differs when the same path conflicts again", () => {
    const stages = { ours: "1", theirs: "2", base: null }
    const first = { ...conflict("a", "b", null), stages }
    expect(conflictId(first)).toBe("1:2:-")
    expect(conflictId({ ...first, stages: { ...stages, theirs: "3" } })).not.toBe(conflictId(first))
    expect(conflictId(conflict("a", "b", null))).not.toBe(conflictId(conflict("a", "c", null)))
  })
})
