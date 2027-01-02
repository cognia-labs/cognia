import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fsp from "node:fs/promises"
import path from "node:path"

import { createSourceFiles } from "./source-files.ts"
import { createSourceTexts, excerptOf, type SourceText } from "./source-text.ts"
import { tmpRepo, writeFiles } from "./test-support.ts"

const sha1 = (text: string) => crypto.createHash("sha1").update(text).digest("hex")

test("text is handed out only for the revision that was indexed", async (t) => {
  const root = await tmpRepo(t, { "a.ts": "one\ntwo\n", "big.ts": "x".repeat(200) })
  const texts = createSourceTexts(createSourceFiles(root), 100)
  const source = await texts.read("a.ts", sha1("one\ntwo\n"))
  assert.equal(source!.text, "one\ntwo\n")
  assert.deepEqual(source!.starts, [0, 4, 8])
  assert.equal(await texts.read("a.ts", sha1("one\ntwo\n")), source, "read once while unchanged")
  assert.equal(await texts.read("a.ts", sha1("other")), null)
  // Same size, another content.
  await writeFiles(root, { "a.ts": "one\nTWO\n" })
  assert.equal(await texts.read("a.ts", sha1("one\ntwo\n")), null)
  assert.equal(await texts.read("big.ts", sha1("x".repeat(200))), null)
  assert.equal(await texts.read("gone.ts", ""), null)
  assert.equal(await texts.read("../a.ts", ""), null)
  await fsp.symlink(path.join(root, "a.ts"), path.join(root, "link.ts"))
  assert.equal(await texts.read("link.ts", sha1("one\nTWO\n")), null)
})

test("only a few texts are kept", async (t) => {
  const names = Array.from({ length: 10 }, (_, at) => `f${at}.ts`)
  const root = await tmpRepo(t, Object.fromEntries(names.map((name) => [name, name])))
  const texts = createSourceTexts(createSourceFiles(root), 100)
  const first = await texts.read("f0.ts", sha1("f0.ts"))
  for (const name of names) await texts.read(name, sha1(name))
  assert.notEqual(await texts.read("f0.ts", sha1("f0.ts")), first)
})

function sourceOf(text: string): SourceText {
  const starts = [0]
  for (const { index } of text.matchAll(/\n/g)) starts.push(index + 1)
  return { text, starts }
}
const place = (start_line: number, start_col: number, end_line: number, end_col: number) => ({
  start_line,
  start_col,
  end_line,
  end_col,
})

test("a short symbol is shown whole, from its own column", () => {
  const source = sourceOf("const a = 1, b = 2\nnext\n")
  assert.deepEqual(excerptOf(source, place(1, 13, 1, 18), 100), {
    text: "b = 2",
    startLine: 1,
    endLine: 1,
    startOffset: 13,
    endOffset: 18,
    isCut: false,
  })
})

test("a long one is shown where most of the words are, from the start of a line", () => {
  const lines = Array.from({ length: 100 }, (_, at) => `  line ${at} of the body`)
  lines[60] = "  the budget is checked here"
  lines[62] = "  and the budget limit too"
  const source = sourceOf(lines.join("\n"))
  const whole = place(1, 0, 100, lines[99]!.length)
  const excerpt = excerptOf(source, whole, 200, ["budget", "limit"])
  assert.match(excerpt.text, /budget is checked[^]*budget limit/)
  assert.match(excerpt.text, /^ {2}line \d+/)
  assert.equal(excerpt.isCut, true)
  assert.equal(source.text.slice(excerpt.startOffset, excerpt.endOffset), excerpt.text)
  assert.equal(source.text.split("\n")[excerpt.startLine - 1], excerpt.text.split("\n")[0])
  // Without words, or with them at the start, from the start.
  assert.equal(excerptOf(source, whole, 200).startOffset, 0)
  assert.equal(excerptOf(source, whole, 200, ["line"]).startOffset, 0)
})

test("a character is never cut in half, and places outside the text are held to it", () => {
  const source = sourceOf("ab🙂cd")
  assert.equal(excerptOf(source, place(1, 0, 1, 6), 3).text, "ab")
  assert.deepEqual(
    [
      excerptOf(source, place(1, 0, 9, 0), 100).text,
      excerptOf(source, place(7, 0, 9, 0), 100).text,
    ],
    ["ab🙂cd", ""]
  )
})
