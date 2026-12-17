import { diffBudget, markMoves, pairDelAddLines } from "./diff-engine"
import type { DiffLine } from "../markdown/types"

it("leaves ambiguous duplicate edits unpaired and does not cross a context line", () => {
  const rows: DiffLine[] = [
    { kind: "del", text: "a = 1" },
    { kind: "del", text: "a = 1" },
    { kind: "add", text: "a = 2" },
    { kind: "context", text: "c" },
    { kind: "add", text: "a = 1" },
  ]
  expect(pairDelAddLines(rows).size).toBe(0)
  expect(rows.some((row) => row.segments)).toBe(false)
})

it("keeps exact base rows under a shared exhausted document budget", () => {
  const rows: DiffLine[] = [
    { kind: "del", text: "foo(1)" },
    { kind: "add", text: "foo(2)" },
  ]
  const budget = { ...diffBudget(), until: -1 }
  expect(pairDelAddLines(rows, undefined, budget).size).toBe(0)
  markMoves([{ rows }], budget)
  expect(rows).toEqual([
    { kind: "del", text: "foo(1)" },
    { kind: "add", text: "foo(2)" },
  ])
})

it("detects a unique exact run embedded inside longer independent changes without guessing duplicates", () => {
  const removed = ["left", "a", "b", "", "c", "d", "right"].map((text, i): DiffLine => ({
    kind: "del",
    text,
    oldNo: i + 1,
  }))
  const added = ["a", "b", "", "c", "d", "extra"].map((text, i): DiffLine => ({
    kind: "add",
    text,
    newNo: i + 30,
  }))
  markMoves([{ rows: removed }, { rows: added }])
  expect(removed.filter((row) => row.moved).map((row) => row.text)).toEqual([
    "a",
    "b",
    "",
    "c",
    "d",
  ])
  expect(removed[1].moveLine).toBe(30)
  expect(added[0].moveLine).toBe(2)
})
