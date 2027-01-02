import test from "node:test"
import assert from "node:assert/strict"

import { fileNode, lineCount, NodeIds } from "./model.ts"

test("a name is an id once; later uses are numbered", () => {
  const ids = new NodeIds("a.ts")
  assert.deepEqual(
    ["f", "g", "f", "f"].map((name) => ids.next(name)),
    ["a.ts::f", "a.ts::g", "a.ts::f#2", "a.ts::f#3"]
  )
})

test("a file is a node over all its lines", () => {
  assert.deepEqual(
    [lineCount(""), lineCount("a"), lineCount("a\nb"), lineCount("a\n")],
    [1, 1, 2, 2]
  )
  const { id, kind, parent, start_line, end_line } = fileNode("src/a.ts", "a.ts", 7)
  assert.deepEqual([id, kind, parent, start_line, end_line], ["src/a.ts", "file", null, 1, 7])
})
