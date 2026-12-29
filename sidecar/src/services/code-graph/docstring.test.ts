import test from "node:test"
import assert from "node:assert/strict"

import { cleanDocstring } from "./docstring.ts"
import { extractFile } from "./extractor.ts"

test("a comment is its prose, on one line", () => {
  assert.equal(cleanDocstring("/** One.\n * Two.\n */"), "One. Two.")
  assert.equal(cleanDocstring("// One\n/// two"), "One two")
  assert.equal(cleanDocstring('"""One."""'), "One.")
  assert.equal(cleanDocstring("/* */"), null)
  assert.equal(cleanDocstring(`// ${"x".repeat(900)}`)!.length, 500)
})

test("only the comment directly above a declaration is about it", async () => {
  const { nodes } = await extractFile(
    "a.ts",
    `const zero = 0 // about zero
const one = 1

// a heading

// about two,
// in two lines
const two = 2
`
  )
  assert.deepEqual(
    nodes.slice(1).map((node) => [node.name, node.docstring]),
    [
      ["zero", null],
      ["one", null],
      ["two", "about two, in two lines"],
    ]
  )
})
