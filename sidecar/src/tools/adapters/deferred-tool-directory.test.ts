import { test } from "node:test"
import assert from "node:assert/strict"

import { listDeferredTools, type DeferredTool } from "./deferred-tool-directory.ts"

const from = (source: string, count: number): DeferredTool[] =>
  Array.from({ length: count }, (_, at) => ({
    name: `${source.replace(/\W+$/, "")}_tool_${at}`,
    source,
  }))

test("a catalog within the limit is listed by name, and ends exactly at the limit", () => {
  const tools = from("git", 3)
  const text = "git_tool_0, git_tool_1, git_tool_2"
  assert.deepEqual(listDeferredTools(tools, text.length), { text, complete: true })
  assert.equal(listDeferredTools(tools, text.length - 1).complete, false)
})

test("the longest lists become counts first, so small sources keep their names", () => {
  const { text, complete } = listDeferredTools(
    [...from("files", 2), ...from("mcp__big__*", 400), ...from("plugins", 1)],
    200
  )
  assert.equal(complete, false)
  assert.equal(
    text,
    "files: files_tool_0, files_tool_1; mcp__big__* (400 tools); plugins: plugins_tool_0"
  )
})

test("every tool is counted once and the size stays bounded for any catalog", () => {
  for (const [sources, each] of [
    [1, 5_000],
    [50, 100],
    [2_000, 3],
  ] as const) {
    const tools = Array.from({ length: sources }, (_, at) => from(`mcp__s${at}__*`, each)).flat()
    const { text } = listDeferredTools(tools)
    assert.ok(text.length <= 3_050, `${text.length}`)
    const counted = [...text.matchAll(/\((\d+) tools?\)/g)].reduce(
      (sum, m) => sum + Number(m[1]),
      0
    )
    const named = text.match(/_tool_\d+/g)?.length ?? 0
    assert.equal(counted + named, sources * each)
  }
  assert.match(listDeferredTools(from("x".repeat(90), 2), 20).text, /^1 more source \(2 tools\)$/)
})

test("the same tools always give the same text", () => {
  const tools = [...from("b", 60), ...from("a", 60), ...from("c", 60)]
  const { text } = listDeferredTools(tools, 1_000)
  assert.equal(listDeferredTools([...tools], 1_000).text, text)
  assert.deepEqual(text.match(/\b[abc](?=:| \()/g), ["a", "b", "c"])
})
