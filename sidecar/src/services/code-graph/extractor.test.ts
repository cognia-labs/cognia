import test from "node:test"
import assert from "node:assert/strict"

import { extractFile } from "./extractor.ts"

test("each language goes to the module that reads it", async () => {
  for (const [file, source, language, name] of [
    ["a.ts", "export function one() {}", "typescript", "one"],
    ["a.jsx", "export const View = () => <div />", "javascript", "View"],
    ["a.py", "def one():\n    pass\n", "python", "one"],
    ["a.rs", "pub fn one() {}", "rust", "one"],
    ["a.md", "# One\n\nText.\n", "markdown", "One"],
  ] as const) {
    const extracted = await extractFile(file, source)
    assert.equal(extracted.language, language)
    assert.deepEqual(extracted.errors, [])
    assert.deepEqual(
      extracted.nodes.map((node) => node.name),
      [file, name]
    )
    assert.deepEqual(
      extracted.nodes.map((node) => node.parent),
      [null, 0]
    )
  }
})

test("a file no module reads is empty and says so", async () => {
  const { language, nodes, errors } = await extractFile("notes.txt", "# hi")
  assert.equal(language, null)
  assert.deepEqual(nodes, [])
  assert.deepEqual(errors, ["unsupported language"])
})

test("syntax the parser cannot read is reported with its place; what it could read stays", async () => {
  const { nodes, errors } = await extractFile(
    "bad.ts",
    "export function whole() {}\n\nexport function ((("
  )
  assert.deepEqual(
    nodes.map((node) => node.name),
    ["bad.ts", "whole"]
  )
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /first at line 3/)
})

test("a type import the grammar trips over does not make the file incomplete", async () => {
  const { modules, errors } = await extractFile(
    "a.ts",
    'export function use(it: Array<import("./thing").Thing>) { return it }'
  )
  assert.deepEqual(errors, [])
  assert.deepEqual(modules, ["./thing"])
})
