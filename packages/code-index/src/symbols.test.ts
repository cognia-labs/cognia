import test from "node:test"
import assert from "node:assert/strict"

import { fileOf, symbolOf, traversalOf } from "./symbols.ts"
import { indexed } from "./test-support.ts"

test("a row is shown by names, with flags as booleans", async (t) => {
  const index = await indexed(t, {
    "a.ts": "/** Says it. */\nexport async function say(word: string): Promise<void> {}\n",
  })
  assert.deepEqual(symbolOf(index.node("a.ts::say")), {
    id: "a.ts::say",
    kind: "function",
    name: "say",
    qualifiedName: "say",
    file: "a.ts",
    language: "typescript",
    startLine: 2,
    endLine: 2,
    signature: "async function say(word: string): Promise<void>",
    documentation: "Says it.",
    visibility: null,
    returnType: "Promise<void>",
    isExported: true,
    isAsync: true,
    isStatic: false,
  })
})

test("a traversal is shown with the place and the other end of each relation", async (t) => {
  const index = await indexed(t, {
    "a.ts": "export function target() {}\n",
    "b.ts":
      "import { target } from './a'\nexport function caller(it: any) {\n  target()\n  it.run()\n}\n",
  })
  const { reached, incomplete } = traversalOf(index.graph.callers(index.node("a.ts::target").key))
  assert.equal(incomplete, false)
  assert.deepEqual(
    reached.map(({ symbol, distance, by, through }) => [symbol.id, distance, by, through.id]),
    [["b.ts::caller", 1, { kind: "calls", line: 3, column: 2 }, "a.ts::target"]]
  )
  const { uncertain } = traversalOf(
    index.graph.callees(index.node("b.ts::caller").key, { samples: 5 })
  )
  assert.equal(uncertain.total, 1)
  assert.deepEqual(
    uncertain.samples.map(({ symbol, site, name, why }) => [symbol.id, site.line, name, why]),
    [["b.ts::caller", 4, "run", "receiver"]]
  )
})

test("a file says how much it holds, and what was left out or not read", async (t) => {
  const index = await indexed(t, {
    "a.ts": "export function one() {}\nexport function two() {}\n",
    "broken.ts": "export function (((\n",
    "large.ts": "x".repeat(5 * 1024 * 1024 + 1),
  })
  const files = index.store.allFiles().map(fileOf)
  const named = (name: string) => files.find((file) => file.path === name)!
  assert.deepEqual(named("a.ts"), {
    path: "a.ts",
    language: "typescript",
    symbols: 2,
    leftOut: null,
    unread: [],
  })
  assert.ok(named("broken.ts").unread.length > 0)
  assert.equal(named("large.ts").leftOut, "too-large")
})
