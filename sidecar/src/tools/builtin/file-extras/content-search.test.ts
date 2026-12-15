import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import fs from "node:fs"
import os from "node:os"

import { execContentSearch } from "./content-search.ts"
import { firstJson } from "../../../../test-support/tool-result.ts"
import type { ToolResult } from "../../kernel/result.ts"

let TMP: string
before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-fe-content-"))
})
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

interface SearchResult {
  matches: { file: string; line: number; text: string }[]
  truncated: boolean
  note?: string
}

function decode(result: ToolResult): SearchResult {
  return firstJson<SearchResult>(result)
}

test("content_search finds line numbers (substring mode)", async () => {
  const dir = path.join(TMP, "cs-substring")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "x.txt"), "alpha\nbeta\ngamma\nbeta-again\n")
  const r = await execContentSearch({
    respectGitignore: true,
    directory: dir,
    pattern: "beta",
    regex: false,
    caseSensitive: false,
    recursive: true,
    maxResults: 10,
  })
  const data = decode(r)
  assert.equal(data.matches.length, 2)
  assert.equal(data.matches[0]!.line, 2)
  assert.equal(data.matches[1]!.line, 4)
})

test("content_search supports regex mode", async () => {
  const dir = path.join(TMP, "cs-regex")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "y.txt"), "ID-100\nid-200\nfoo\n")
  const r = await execContentSearch({
    respectGitignore: true,
    directory: dir,
    pattern: "^id-\\d+$",
    regex: true,
    caseSensitive: false,
    recursive: true,
    maxResults: 10,
  })
  const data = decode(r)
  assert.equal(data.matches.length, 2)
})

test("content_search caseSensitive=true is enforced", async () => {
  const dir = path.join(TMP, "cs-case")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "z.txt"), "Foo\nfoo\nFOO\n")
  const r = await execContentSearch({
    respectGitignore: true,
    directory: dir,
    pattern: "Foo",
    regex: false,
    caseSensitive: true,
    recursive: true,
    maxResults: 10,
  })
  const data = decode(r)
  assert.equal(data.matches.length, 1)
})

test("content_search skips .gitignored files by default", async () => {
  const dir = path.join(TMP, "cs-gitignore")
  fs.mkdirSync(path.join(dir, "build"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".gitignore"), "build/\n*.gen.txt\n")
  fs.writeFileSync(path.join(dir, "keep.txt"), "needle here\n")
  fs.writeFileSync(path.join(dir, "out.gen.txt"), "needle here\n")
  fs.writeFileSync(path.join(dir, "build", "artifact.txt"), "needle here\n")
  const r = await execContentSearch({
    directory: dir,
    pattern: "needle",
    regex: false,
    caseSensitive: false,
    recursive: true,
    respectGitignore: true,
    maxResults: 10,
  })
  const data = decode(r)
  assert.deepEqual(
    data.matches.map((m) => m.file),
    ["keep.txt"]
  )
})

test("content_search respectGitignore=false searches ignored files too", async () => {
  const dir = path.join(TMP, "cs-noignore")
  fs.mkdirSync(path.join(dir, "build"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".gitignore"), "build/\n")
  fs.writeFileSync(path.join(dir, "keep.txt"), "needle\n")
  fs.writeFileSync(path.join(dir, "build", "artifact.txt"), "needle\n")
  const r = await execContentSearch({
    directory: dir,
    pattern: "needle",
    regex: false,
    caseSensitive: false,
    recursive: true,
    respectGitignore: false,
    maxResults: 10,
  })
  const data = decode(r)
  assert.equal(data.matches.length, 2)
})

test("content_search caps results and surfaces an explicit, non-silent truncation note", async () => {
  const dir = path.join(TMP, "cs-truncate")
  fs.mkdirSync(dir, { recursive: true })
  // 5 matching lines, cap at 2 → must truncate.
  fs.writeFileSync(path.join(dir, "x.txt"), "hit\nhit\nhit\nhit\nhit\n")
  const r = await execContentSearch({
    respectGitignore: true,
    directory: dir,
    pattern: "hit",
    regex: false,
    caseSensitive: false,
    recursive: true,
    maxResults: 2,
  })
  const data = decode(r)
  assert.equal(data.matches.length, 2)
  assert.equal(data.truncated, true)
  assert.match(data.note ?? "", /capped at 2 matches/)
  assert.match(data.note ?? "", /more exist/)
})

test("content_search omits the truncation note when results fit", async () => {
  const dir = path.join(TMP, "cs-fit")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "x.txt"), "hit\nmiss\nhit\n")
  const r = await execContentSearch({
    respectGitignore: true,
    directory: dir,
    pattern: "hit",
    regex: false,
    caseSensitive: false,
    recursive: true,
    maxResults: 10,
  })
  const data = decode(r)
  assert.equal(data.matches.length, 2)
  assert.equal(data.truncated, false)
  assert.equal(data.note, undefined)
})

test("content_search preserves deterministic file+line order under concurrent reads", async () => {
  const dir = path.join(TMP, "cs-order")
  fs.mkdirSync(dir, { recursive: true })
  // More files than READ_CONCURRENCY (16) so batching is exercised; each file
  // has the needle so every batch produces matches. Zero-padded names keep
  // fast-glob's lexical order unambiguous.
  const names = []
  for (let i = 0; i < 40; i++) {
    const name = `f${String(i).padStart(3, "0")}.txt`
    names.push(name)
    fs.writeFileSync(path.join(dir, name), "noise\nneedle\n")
  }
  const r = await execContentSearch({
    respectGitignore: true,
    directory: dir,
    pattern: "needle",
    regex: false,
    caseSensitive: false,
    recursive: true,
    maxResults: 100,
  })
  const data = decode(r)
  assert.equal(data.matches.length, 40)
  // File order is fast-glob lexical; line is always 2 (1-based, after "noise").
  assert.deepEqual(
    data.matches.map((m) => m.file),
    [...names].sort()
  )
  assert.ok(data.matches.every((m) => m.line === 2))
})

test("content_search rejects non-directory roots", async () => {
  const f = path.join(TMP, "cs.txt")
  fs.writeFileSync(f, "x")
  const r = await execContentSearch({
    respectGitignore: true,
    directory: f,
    pattern: "x",
    regex: false,
    caseSensitive: false,
    recursive: true,
    maxResults: 10,
  })
  assert.equal(r.isError, true)
})

test("only one extra observed match proves truncation and snippets center long matches", async () => {
  const directory = path.join(TMP, "caps")
  fs.mkdirSync(directory)
  const args = {
    directory,
    pattern: "needle",
    regex: false,
    caseSensitive: true,
    respectGitignore: true,
    recursive: true,
    maxResults: 2,
  }
  for (const n of [0, 1, 2, 3]) {
    fs.writeFileSync(path.join(directory, "f"), ("数".repeat(4000) + "needle\n").repeat(n))
    const data = decode(await execContentSearch(args))
    assert.equal(data.matches.length, Math.min(n, 2))
    assert.equal(data.truncated, n > 2)
    for (const m of data.matches) assert.match(m.text, /needle/)
  }
  const cancelled = await execContentSearch(args, { signal: AbortSignal.abort() })
  assert.equal(cancelled.isError, true)
})

test("oversized files explicitly mark the scan partial and hidden files have an opt-in", async () => {
  const directory = path.join(TMP, "partial")
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, "big"), "x".repeat(5 * 1024 * 1024 + 1))
  fs.writeFileSync(path.join(directory, ".hidden"), "needle")
  const args = {
    directory,
    pattern: "needle",
    regex: false,
    caseSensitive: true,
    respectGitignore: true,
    recursive: true,
    maxResults: 2,
  }
  const data = decode(await execContentSearch(args))
  assert.equal(data.truncated, true)
  assert.match(data.note ?? "", /5 MiB/)
  assert.equal(data.matches.length, 0)
  const withHidden = decode(await execContentSearch({ ...args, includeHidden: true }))
  assert.equal(withHidden.matches[0]?.file, ".hidden")
})

test("regex content search rejects unbounded patterns", async () => {
  const result = await execContentSearch({
    directory: TMP,
    pattern: "x".repeat(8193),
    regex: true,
    caseSensitive: false,
    recursive: true,
    respectGitignore: true,
    maxResults: 5,
  })
  assert.match(JSON.stringify(result), /pattern too long/)
})
