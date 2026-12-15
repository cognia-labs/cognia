import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import os from "node:os"
import fsp from "node:fs/promises"

import { gitignoreLineToGlobs, loadIgnoreGlobs, ALWAYS_IGNORE } from "./gitignore.ts"

test("comments, blanks, and negations produce no globs", () => {
  assert.deepEqual(gitignoreLineToGlobs("# comment"), [])
  assert.deepEqual(gitignoreLineToGlobs("   "), [])
  assert.deepEqual(gitignoreLineToGlobs("!keep.log"), [])
})

test("bare name matches at any depth, with contents", () => {
  assert.deepEqual(gitignoreLineToGlobs("node_modules"), ["**/node_modules", "**/node_modules/**"])
})

test("directory-only pattern keeps any-depth semantics", () => {
  assert.deepEqual(gitignoreLineToGlobs("build/"), ["**/build", "**/build/**"])
})

test("leading slash anchors to the root", () => {
  assert.deepEqual(gitignoreLineToGlobs("/out"), ["out", "out/**"])
})

test("pattern with an inner slash is root-anchored", () => {
  assert.deepEqual(gitignoreLineToGlobs("docs/tmp"), ["docs/tmp", "docs/tmp/**"])
})

test("wildcard extension pattern", () => {
  assert.deepEqual(gitignoreLineToGlobs("*.log"), ["**/*.log", "**/*.log/**"])
})

test("loadIgnoreGlobs reads the root .gitignore and always ignores .git", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "gi-"))
  try {
    await fsp.writeFile(path.join(dir, ".gitignore"), "dist/\n#c\n!keep\n*.tmp\n")
    const globs = await loadIgnoreGlobs(dir)
    for (const a of ALWAYS_IGNORE) assert.ok(globs.includes(a))
    assert.ok(globs.includes("**/dist"))
    assert.ok(globs.includes("**/*.tmp"))
    assert.ok(!globs.some((g) => g.includes("keep")))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("loadIgnoreGlobs without a .gitignore returns only defaults", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "gi-"))
  try {
    const globs = await loadIgnoreGlobs(dir)
    assert.deepEqual(globs, [...ALWAYS_IGNORE])
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("loadIgnoreGlobs anchors nested .gitignore patterns to their directory", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "gi-"))
  try {
    await fsp.writeFile(path.join(dir, ".gitignore"), "*.log\n")
    await fsp.mkdir(path.join(dir, "pkg"), { recursive: true })
    await fsp.writeFile(path.join(dir, "pkg", ".gitignore"), "dist/\nlocal.txt\n")
    const globs = await loadIgnoreGlobs(dir)
    // Root pattern stays unanchored.
    assert.ok(globs.includes("**/*.log"))
    // Nested patterns are scoped under their directory.
    assert.ok(globs.includes("pkg/**/dist"))
    assert.ok(globs.includes("pkg/**/local.txt"))
    // A nested pattern must NOT leak to the root scope.
    assert.ok(!globs.includes("**/dist"))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("searchFiles respects nested ignore files and stops at cancellation", async (t) => {
  const { searchFiles } = await import("./gitignore.ts")
  const fs = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = await fs.mkdtemp(join(tmpdir(), "walk-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.mkdir(join(dir, "pkg"))
  for (const name of ["a", "b", "ignored"]) await fs.writeFile(join(dir, "pkg", name), "")
  await fs.writeFile(join(dir, "pkg/.gitignore"), "ignored")
  const ac = new AbortController()
  const files = searchFiles(dir, "**/*", { signal: ac.signal, includeHidden: false })
  assert.match((await files.next()).value ?? "", /^pkg\/[ab]$/)
  ac.abort()
  await assert.rejects(files.next(), /abort/i)
})

test("abort closes discovery even before the first ignore file is found", async (t) => {
  const { PassThrough } = await import("node:stream")
  const { default: fg } = await import("fast-glob")
  const walk = new PassThrough({ objectMode: true })
  t.mock.method(fg, "stream", () => walk)
  const ac = new AbortController()
  const result = loadIgnoreGlobs(".", ac.signal)
  ac.abort()
  const closed = walk.destroyed
  walk.end()
  await assert.rejects(result, /abort/i)
  assert.equal(closed, true)
})
