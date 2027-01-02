import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fsp from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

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

test(
  "V8 optimises everything but the grammars",
  { skip: process.versions.bun !== undefined },
  async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--trace-wasm-compilation-times",
        // Optimised at once and not in the background, so that nothing is waited for.
        "--wasm-sync-tier-up",
        "--input-type=module",
        "--eval",
        `const { getParser } = await import(${JSON.stringify(new URL("./parser.ts", import.meta.url).href)})
         const source = "export const f = (a: number) => { return [a, 'text'] }\\n".repeat(2_000)
         const parsers = await Promise.all(["typescript", "tsx"].map(getParser))
         for (const parser of parsers)
           for (let round = 0; round < 10; round += 1) parser.parse(source).delete()`,
      ],
      { maxBuffer: 64 * 1024 * 1024 }
    )
    const compiled = [
      ...stdout.matchAll(/^Compiled function (\w+)#\d+ using (\w+),.* bodysize (\d+)/gm),
    ].map(([, module, compiler, size]) => ({ module, compiler, size: Number(size) }))
    const modules = (found: typeof compiled) => [...new Set(found.map(({ module }) => module))]
    const grammars = modules(compiled.filter(({ size }) => size > 100_000))
    assert.equal(grammars.length, 2, "only these two have a function this large")
    const optimised = modules(compiled.filter(({ compiler }) => compiler === "TurboFan"))
    assert.ok(optimised.length > 0)
    assert.deepEqual(
      optimised.filter((module) => grammars.includes(module)),
      []
    )
  }
)
