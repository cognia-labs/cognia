import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import path from "node:path"

import { getParser, ParserUnavailableError, resetParsers, setResources } from "./parser.ts"
import { grammarsDirectory } from "./resources.ts"
import { tmpRepo } from "./test-support.ts"

afterEach(() => {
  setResources()
  resetParsers()
})

test("getParser rejects unknown grammar keys", async () => {
  await assert.rejects(() => getParser("cobol"), /unknown grammar key/)
})

test("getParser parses real source for every supported grammar", async () => {
  const cases: [string, string][] = [
    ["typescript", "function f(): void {}"],
    ["tsx", "const A = () => <div/>;"],
    ["rust", "fn main() {}"],
    ["python", "def f():\n    pass\n"],
  ]
  for (const [key, src] of cases) {
    const tree = (await getParser(key)).parse(src)
    assert.ok(tree.rootNode, `${key} produced a root node`)
    assert.ok(tree.rootNode.namedChildren.length >= 1, `${key} has children`)
  }
})

test("a grammar comes from where the host put it, and a missing one can arrive later", async (t) => {
  const grammars = await tmpRepo(t, {})
  setResources({ grammars })
  await assert.rejects(getParser("rust"), (error) => {
    assert.ok(error instanceof ParserUnavailableError)
    assert.match(error.message, /failed to load grammar "rust"/)
    return true
  })
  await fsp.copyFile(
    path.join(grammarsDirectory(), "tree-sitter-rust.wasm"),
    path.join(grammars, "tree-sitter-rust.wasm")
  )
  assert.equal((await getParser("rust")).parse("fn main() {}").rootNode.type, "source_file")
})
