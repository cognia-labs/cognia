import test, { after, mock, type TestContext } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"

import { tmpRepo as emptyRepo, type Files } from "../../../test-support/code-index.ts"
import {
  CODE_SEARCH_MAX_LIMIT,
  CODE_SNIPPET_MAX_CHARS,
  INDEX_BUILD_FAILED,
  INDEX_SEARCH_FAILED,
  closeCodeSearchIndexes,
  searchCode,
  setCodeSearchIndexWait,
  type CodeSearchRequest,
} from "./code-search.ts"
import { heldIndexes, holdIndex, setIndexOpener } from "./index-registry.ts"
import type { IndexService } from "./index-service.ts"

after(() => closeCodeSearchIndexes())

/** A repository (the marker keeps the search from walking up to another one). */
async function repo(t: TestContext, files: Files): Promise<string> {
  const root = await emptyRepo(t, { "package.json": "{}\n", ...files })
  t.after(() => closeCodeSearchIndexes())
  return root
}

/** The answer of a search that has to work. */
async function search(request: CodeSearchRequest) {
  const result = await searchCode(request)
  assert.ok(result.status === "ok", result.status === "unavailable" ? result.reason : "")
  return result
}
const files = async (request: CodeSearchRequest) =>
  (await search(request)).hits.map((hit) => hit.file)

test("one search returns symbols and Markdown sections, with places that can be checked", async (t) => {
  const root = await repo(t, {
    "src/format.ts": "// 格式化\nexport function formatInput(s: string) {\n  return s.trim()\n}\n",
    "docs/guide.md": "# Guide\n\n## Formatting input\n\nformatInput trims the text.\n",
  })
  const result = await search({ cwd: path.join(root, "src"), query: "formatInput" })
  assert.equal(result.root, root)
  assert.deepEqual(result.notes, [])
  const [fn, section] = result.hits
  assert.equal(fn!.kind, "function")
  assert.equal(fn!.match, "name")
  assert.equal(fn!.file, "src/format.ts")
  assert.equal(fn!.startLine, 2)
  assert.equal(fn!.isCut, false)
  assert.match(fn!.contentHash, /^[0-9a-f]{40}$/)
  assert.equal(section!.qualifiedName, "docs/guide.md#Guide > Formatting input")
  assert.equal(section!.language, "markdown")
  for (const hit of result.hits) {
    const text = await fsp.readFile(path.join(root, hit.file), "utf8")
    assert.equal(text.slice(hit.startOffset, hit.endOffset), hit.snippet)
  }
})

test("a long section answers once, with the part and the lines that match", async (t) => {
  const table = Array.from({ length: 60 }, (_, i) => `| entry${i} | ${"lorem ".repeat(200)} |`)
  const root = await repo(t, {
    "docs/map.md": `# Subsystem map\n\n${table.join("\n")}\n`,
    "docs/other.md": "# Other\n\nThe subsystem map is elsewhere.\n",
  })
  const { hits } = await search({ cwd: root, query: "entry59" })
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.name, "Subsystem map")
  assert.match(hits[0]!.snippet, /entry59/)
  assert.ok(hits[0]!.snippetStartLine >= 60, `starts at ${hits[0]!.snippetStartLine}`)
  assert.equal(hits[0]!.isCut, true)
  // Every part matches the heading; the other file still gets its place.
  assert.deepEqual((await files({ cwd: root, query: "subsystem map", limit: 2 })).sort(), [
    "docs/map.md",
    "docs/other.md",
  ])
})

test("the end of a very long line is found and shown", async (t) => {
  const root = await repo(t, {
    "notes.md": `# Glossary\n\n${"filler ".repeat(2_000)}endsGlossary\n`,
  })
  const { hits } = await search({ cwd: root, query: "endsGlossary" })
  assert.equal(hits.length, 1)
  assert.match(hits[0]!.snippet, /endsGlossary/)
  assert.ok(hits[0]!.snippet.length <= CODE_SNIPPET_MAX_CHARS)
})

test("words inside unspaced text and inside identifiers are found", async (t) => {
  const root = await repo(t, {
    "a.md": "# 能力\n\n支持本地代码索引能力，也支持检索。\n",
    "b.ts":
      "export function parseHTMLFile() {}\nexport const max_retry_count = 3\nexport const Русский = 1",
  })
  for (const [query, file] of [
    ["代码索引", "a.md"],
    ["索引", "a.md"],
    ["本地代码 检索", "a.md"],
    ["能", "a.md"],
    ["html file", "b.ts"],
    ["parseHTMLFile", "b.ts"],
    ["parseHtmlFile", "b.ts"],
    ["retry", "b.ts"],
    ["max_retry_count", "b.ts"],
    ["Русский", "b.ts"],
  ] as const)
    assert.deepEqual(await files({ cwd: root, query }), [file], query)
  assert.deepEqual(await files({ cwd: root, query: "索能" }), [])
})

test("an exact name comes first, and what holds all words before what holds one", async (t) => {
  const root = await repo(t, {
    "a.ts": "/** save save save save */\nexport function other() {}",
    "b.ts": "export function saver() {}",
    "z.ts": "export function save() {}",
    "message.ts": "/** Keeps every message of a session. */\nexport class Archive {}",
    "session.ts": "export class Session {}",
  })
  assert.equal((await files({ cwd: root, query: "save" }))[0], "z.ts")
  const ranked = await files({ cwd: root, query: "session message" })
  assert.equal(ranked[0], "message.ts")
  assert.ok(ranked.includes("session.ts"))
  assert.equal(
    (await files({ cwd: root, query: "how does Archive keep a message" }))[0],
    "message.ts"
  )
})

test("filters apply before the best hits are chosen", async (t) => {
  const root = await repo(t, {
    "src/save.ts": "export function save() {}",
    "src/save.test.ts": "function save() {}",
    "srcs/save.ts": "export function save() {}",
    "tools/save.py": "def save():\n    pass\n",
    "docs/save.md": "# save\n\nsave\n",
  })
  const only = (filter: CodeSearchRequest["filter"]) =>
    files({ cwd: root, query: "save", limit: 1, filter: filter! })
  assert.deepEqual(await only({ paths: ["src"], tests: false }), ["src/save.ts"])
  assert.deepEqual(await only({ paths: ["./srcs/"] }), ["srcs/save.ts"])
  assert.deepEqual(await only({ paths: ["src/save.test.ts"] }), ["src/save.test.ts"])
  assert.deepEqual(await only({ languages: ["python"] }), ["tools/save.py"])
  assert.deepEqual(await only({ kinds: ["section"] }), ["docs/save.md"])
  assert.deepEqual(await only({ kinds: ["class"] }), [])
})

test("the generation changes when the index does", async (t) => {
  const root = await repo(t, { "a.ts": "export function stableName() { return 1 }\n" })
  const request = { cwd: root, query: "stableName" }
  const first = await search(request)
  assert.equal((await search(request)).generation, first.generation)
  await fsp.writeFile(path.join(root, "a.ts"), "export function stableName() { return 2 }\n")
  // The first answer that runs into the change already shows it.
  const changed = await search(request)
  assert.match(changed.hits[0]!.snippet, /return 2/)
  assert.notEqual(changed.generation, first.generation)
})

test("no hits, and files the index cannot answer for, are told apart", async (t) => {
  const root = await repo(t, {
    "a.ts": "export function whole() {}\nexport function (((",
    "big.ts": "x".repeat(5 * 1024 * 1024 + 1),
  })
  const { hits, notes, coverage } = await search({ cwd: root, query: "missingName" })
  assert.deepEqual(hits, [])
  assert.deepEqual(notes, [
    "Not covered: 1 file left out (too large or unreadable), 1 file with parts the parser could not read.",
  ])
  assert.equal(coverage.files.skipped, 1)
  // Enough hits: what else there may be does not matter.
  assert.deepEqual((await search({ cwd: root, query: "whole", limit: 1 })).notes, [])
})

test("the number of hits and the length of a snippet are capped", async (t) => {
  const body = Array.from({ length: 400 }, (_, i) => `  const v${i} = ${i}`).join("\n")
  const root = await repo(t, {
    "long.ts": `export function hugeWidget() {\n${body}\n}\n`,
    "many.ts": Array.from(
      { length: CODE_SEARCH_MAX_LIMIT + 10 },
      (_, i) => `export function widget${i}() {}\n`
    ).join(""),
  })
  const many = await search({ cwd: root, query: "widget", limit: 10_000 })
  assert.equal(many.hits.length, CODE_SEARCH_MAX_LIMIT)
  const [huge] = (await search({ cwd: root, query: "hugeWidget" })).hits
  assert.equal(huge!.snippet.length, CODE_SNIPPET_MAX_CHARS)
  assert.equal(huge!.isCut, true)
  assert.equal(huge!.endLine, 402)
  assert.ok(huge!.snippetEndLine < 402)
})

test("an empty query answers with no hits; no working directory is unavailable", async (t) => {
  const root = await repo(t, { "a.ts": "export function a() {}\n" })
  assert.deepEqual((await search({ cwd: root, query: "   " })).hits, [])
  assert.deepEqual((await search({ cwd: root, query: "*** ()" })).hits, [])
  assert.deepEqual(await searchCode({ cwd: "", query: "a" }), {
    status: "unavailable",
    reason: "the session has no working directory",
  })
})

test("a sandbox that covers neither the repository nor the session refuses the search", async (t) => {
  const root = await repo(t, { "a.ts": "export function a() {}\n" })
  const elsewhere = await emptyRepo(t, {})
  const result = await searchCode({
    cwd: root,
    sandbox: { writableRoots: [elsewhere], readableRoots: [] },
    query: "a",
  })
  assert.ok(result.status === "unavailable")
  assert.match(result.reason, /outside authorized writable roots/)
  assert.equal(fs.existsSync(path.join(root, ".cognia")), false)
})

test("a nested sandboxed session indexes only its own directory", async (t) => {
  const root = await repo(t, {
    "outside.ts": "export function sharedName() {}\n",
    "workspace/inside.ts": "export function sharedName() {}\n",
  })
  const cwd = path.join(root, "workspace")
  const result = await search({ cwd, sandbox: { writableRoots: [cwd] }, query: "sharedName" })
  assert.equal(result.root, cwd)
  assert.deepEqual(
    result.hits.map((hit) => hit.file),
    ["inside.ts"]
  )
})

// ---- which indexes stay open ----

interface Fake {
  service: IndexService
  busy: boolean
  disposed: number
  signals: (AbortSignal | undefined)[]
}

const CURRENT = {
  building: false,
  unchecked: false,
  stale: [],
  files: { indexed: 1, pending: 0, skipped: 0, incomplete: 0 },
  failure: null,
}

/** Open fakes instead of indexes until the test ends. */
function fakes(t: TestContext, over: Partial<IndexService> = {}): Map<string, Fake> {
  const opened = new Map<string, Fake>()
  const previous = setIndexOpener((root) => {
    const fake: Fake = {
      busy: false,
      disposed: 0,
      signals: [],
      service: {
        root,
        refresh: async () => undefined,
        search: async (_query: string, options?: { signal?: AbortSignal }) => {
          fake.signals.push(options?.signal)
          return { hits: [], revision: 1, coverage: CURRENT }
        },
        isBusy: () => fake.busy,
        watch: () => undefined,
        dispose: () => void (fake.disposed += 1),
        ...over,
      } as unknown as IndexService,
    }
    opened.set(root, fake)
    return fake.service
  })
  t.after(() => {
    closeCodeSearchIndexes()
    setIndexOpener(previous)
  })
  return opened
}

test("an index that fails answers with a fixed reason, never the fault's own text", async (t) => {
  const root = await repo(t, {})
  const fault = async () => {
    throw new Error("EIO: /private/secret/path/codegraph.db")
  }
  const building = fakes(t, { refresh: fault })
  assert.deepEqual(await searchCode({ cwd: root, query: "a" }), {
    status: "unavailable",
    reason: INDEX_BUILD_FAILED,
  })
  assert.equal([...building.values()][0]!.disposed, 1, "the next search opens it again")
  const searching = fakes(t, { search: fault })
  assert.deepEqual(await searchCode({ cwd: root, query: "a" }), {
    status: "unavailable",
    reason: INDEX_SEARCH_FAILED,
  })
  assert.equal([...searching.values()][0]!.disposed, 0)
})

test("a search that is called off throws, and passes the signal on", async (t) => {
  const root = await repo(t, {})
  const abort = new AbortController()
  const opened = fakes(t, {
    refresh: async (options) => {
      abort.abort(new Error("called off"))
      options!.signal!.throwIfAborted()
    },
  })
  await assert.rejects(searchCode({ cwd: root, query: "a" }, abort.signal), /called off/)
  await assert.rejects(searchCode({ cwd: root, query: "a" }, abort.signal), /called off/)
  assert.equal([...opened.values()][0]!.disposed, 0, "others may be using it")
})

test("a search waits for its index as long as it is told to", async (t) => {
  const root = await repo(t, {})
  const waits: (number | undefined)[] = []
  fakes(t, { refresh: async (options) => void waits.push(options?.waitMs) })
  await search({ cwd: root, query: "a" })
  const previous = setCodeSearchIndexWait(5)
  t.after(() => setCodeSearchIndexWait(previous))
  await search({ cwd: root, query: "a" })
  assert.deepEqual(waits, [undefined, 5])
})

test("the oldest indexes over the limit go, but none that is at work", async (t) => {
  const roots = await Promise.all(Array.from({ length: 6 }, () => repo(t, {})))
  const opened = fakes(t)
  mock.timers.enable({ apis: ["setTimeout"] })
  t.after(() => mock.timers.reset())
  await search({ cwd: roots[0]!, query: "a" })
  opened.get(roots[0]!)!.busy = true
  for (const root of roots.slice(1)) await search({ cwd: root, query: "a" })
  const disposed = () => roots.map((root) => opened.get(root)!.disposed)
  assert.deepEqual(disposed(), [0, 1, 1, 0, 0, 0], "the first is still being built")

  // Ten minutes pass while it still builds, then ten more once it is built.
  mock.timers.tick(10 * 60_000)
  assert.deepEqual(disposed(), [0, 1, 1, 1, 1, 1])
  opened.get(roots[0]!)!.busy = false
  mock.timers.tick(10 * 60_000)
  assert.deepEqual(disposed(), [1, 1, 1, 1, 1, 1])
})

test("an index that kept the number over the limit goes soon after its work is done", async (t) => {
  const roots = await Promise.all(Array.from({ length: 5 }, () => repo(t, {})))
  const opened = fakes(t)
  mock.timers.enable({ apis: ["setTimeout"] })
  t.after(() => mock.timers.reset())
  for (const root of roots) {
    await search({ cwd: root, query: "a" })
    opened.get(root)!.busy = true
  }
  const disposed = () => [...opened.values()].reduce((sum, fake) => sum + fake.disposed, 0)
  assert.equal(disposed(), 0)
  for (const fake of opened.values()) fake.busy = false
  mock.timers.tick(5_000)
  assert.equal(disposed(), 1)
})

test("a search shares the index a session already holds, and leaves it open for the session", async (t) => {
  const root = await repo(t, {})
  const opened = fakes(t)
  const session = holdIndex(root)
  await search({ cwd: root, query: "a" })
  assert.equal(opened.size, 1)
  closeCodeSearchIndexes()
  assert.equal(opened.get(root)!.disposed, 0, "the session still holds it")
  assert.deepEqual([...heldIndexes().values()], [1])
  session.release()
  assert.equal(opened.get(root)!.disposed, 1)
  assert.equal(heldIndexes().size, 0)
})
