// The tools over a real index of a small repository, and over made-up answers where
// what matters is how an answer is put.

import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import path from "node:path"

import { openIndex } from "@cognia/code-index"

import { createCodeGraphTools, CODE_GRAPH_TOOL_NAMES, MAX_ROWS, MAX_SOURCE_CHARS } from "./tools.ts"
import { tmpRepo, type Files } from "../../../../test-support/tmp-repo.ts"
import { findTool, firstJson, firstText } from "../../../../test-support/tool-result.ts"
import type { SessionCodeIndex } from "../../../services/code-graph/lazy-resolver.ts"
import { onFileUnlocked, withFileLock } from "../../state/file-lock.ts"

interface Row {
  id: string
  kind: string
  lines: string
  distance: number
  relation: string
  at: string
  through?: string
}

/** Every field the tools answer with; each test reads its own. */
interface Output {
  callers: Row[]
  callees: Row[]
  impacted: Row[]
  count: number
  countIsAtLeast?: boolean
  shown?: number
  truncated?: string
  uncertain?: {
    count: number
    samples: { name: string; at: string; in: string; why: string; candidates?: string[] }[]
  }
  notes?: string[]
  ambiguous?: string
  candidates: Row[]
  source: string
  files: Record<string, unknown>[] & Record<string, number>
  next?: string
  state: string
  languages?: Record<string, number>
  symbols?: number
}

type Ask = (tool: string, args?: object, extra?: object) => Promise<Output>

function asking(index: SessionCodeIndex, options?: { waitMs?: number }) {
  const tools = createCodeGraphTools(index, options)
  const raw = (tool: string, args: object = {}, extra?: object) =>
    findTool(tools, `codegraph_${tool}`).handler(
      // What the schema fills in when the model leaves it out.
      { depth: 3, details: false, only_incomplete: false, limit: MAX_ROWS, ...args },
      extra
    )
  const ask: Ask = async (...args) => {
    const result = await raw(...args)
    assert.notEqual(result.isError, true, firstText(result))
    return firstJson<Output>(result)
  }
  return { raw, ask }
}

async function over(t: TestContext, files: Files) {
  const root = await tmpRepo(t, files)
  const index = openIndex({ root, database: ":memory:" })
  t.after(() => index.close())
  return { root, index, ...asking(index) }
}

const REPO: Files = {
  "src/format.ts": "export function format(s: string) {\n  return s.trim()\n}",
  "src/run.ts":
    "import { format } from './format'\nexport function run(it: any) {\n  it.close()\n  return format('x')\n}\nexport function main() {\n  run({})\n}",
  "src/store.ts": "export class Store { close() {} }",
  "docs/guide.md": "# Setup\n\nRun pnpm install.\n",
}

test("the tools are exactly the named ones; finding code is retrieval_search's job", () => {
  const names = createCodeGraphTools({} as SessionCodeIndex).map((tool) => tool.name)
  assert.deepEqual(names, [...CODE_GRAPH_TOOL_NAMES])
  for (const gone of ["codegraph_search", "codegraph_context", "codegraph_explore"])
    assert.equal(names.includes(gone), false, gone)
})

test("a relation says where it is, what it is, and what it goes through", async (t) => {
  const { ask } = await over(t, REPO)
  const { callers, count, uncertain, notes } = await ask("callers", { target: "format" })
  assert.equal(count, 2)
  assert.deepEqual(callers, [
    {
      id: "src/run.ts::run",
      kind: "function",
      lines: "2-5",
      distance: 1,
      relation: "calls",
      at: "src/run.ts:4",
    },
    {
      id: "src/run.ts::main",
      kind: "function",
      lines: "6-8",
      distance: 2,
      relation: "calls",
      at: "src/run.ts:7",
      through: "src/run.ts::run",
    },
  ])
  assert.equal(uncertain, undefined)
  assert.equal(notes, undefined)
  const { callees } = await ask("callees", { target: "main" })
  assert.deepEqual(
    callees.map(({ id, at, through }) => ({ id, at, through })),
    [
      { id: "src/run.ts::run", at: "src/run.ts:7", through: undefined },
      { id: "src/format.ts::format", at: "src/run.ts:4", through: "src/run.ts::run" },
    ]
  )
  const { impacted } = await ask("impact", { target: "format", depth: 1 })
  // The import itself breaks as well when `format` goes.
  assert.deepEqual(
    impacted.map(({ id, relation }) => ({ id, relation })),
    [
      { id: "src/run.ts", relation: "imports" },
      { id: "src/run.ts::run", relation: "calls" },
    ]
  )
})

test("what is not certain is counted and explained apart from the list", async (t) => {
  const { ask } = await over(t, REPO)
  const { callers, uncertain } = await ask("callers", { target: "Store.close" })
  assert.deepEqual(callers, [])
  assert.equal(uncertain!.count, 1)
  assert.deepEqual(uncertain!.samples, [
    {
      name: "close",
      at: "src/run.ts:3",
      in: "src/run.ts::run",
      why: "the type of what it is called on is not known",
    },
  ])
  const callees = await ask("callees", { target: "run" })
  assert.deepEqual(callees.uncertain!.samples[0]!.candidates, ["src/store.ts::Store.close"])
})

test("a name with several meanings asks back; an unknown one says how to find it", async (t) => {
  const { ask, raw } = await over(t, {
    "a.ts": "export function save() {}",
    "b.ts": "export function save() {}",
  })
  for (const tool of ["node", "callers", "impact"]) {
    const { ambiguous, candidates } = await ask(tool, { target: "save" })
    assert.match(ambiguous!, /more than one symbol/)
    assert.deepEqual(
      candidates.map((row) => row.id),
      ["a.ts::save", "b.ts::save"]
    )
  }
  const missing = await raw("node", { target: "nowhere" })
  assert.equal(missing.isError, true)
  assert.match(firstText(missing), /no indexed symbol matches "nowhere".*retrieval_search/)
})

test("a node comes with its source; a section reads like a symbol, a file has none", async (t) => {
  const { ask } = await over(t, REPO)
  assert.equal((await ask("node", { target: "format" })).source, REPO["src/format.ts"])
  assert.match(
    (await ask("node", { target: "docs/guide.md::docs/guide.md#Setup" })).source,
    /Run pnpm install/
  )
  assert.equal((await ask("node", { target: "src/run.ts" })).source, undefined)
})

test("a huge source is cut, and says where it goes on", async (t) => {
  const { ask } = await over(t, {
    "a.ts": `export function huge() {\n${"  work()\n".repeat(3_000)}}`,
  })
  const { source, truncated } = await ask("node", { target: "huge" })
  assert.equal(source.length, MAX_SOURCE_CHARS)
  assert.match(truncated!, /ends at line 13\d\d; read the file from there/)
})

test("a long list is cut with its count, and a traversal at its limit counts at least", async (t) => {
  const users = (count: number) =>
    Array.from({ length: count }, (_, at) => `export function f${at}() { target() }`).join("\n")
  const some = await over(t, { "a.ts": `export function target() {}\n${users(MAX_ROWS + 5)}` })
  const cut = await some.ask("callers", { target: "target" })
  assert.equal(cut.count, MAX_ROWS + 5)
  assert.equal(cut.countIsAtLeast, undefined)
  assert.equal(cut.callers.length, MAX_ROWS)
  assert.equal(cut.shown, MAX_ROWS)
  const many = await over(t, { "a.ts": `export function target() {}\n${users(501)}` })
  const limited = await many.ask("callers", { target: "target" })
  assert.equal(limited.count, 500)
  assert.equal(limited.countIsAtLeast, true)
})

test("an empty list in a partly understood language is no evidence", async (t) => {
  const { ask } = await over(t, { "a.py": "def lonely():\n    pass\n" })
  assert.match((await ask("callers", { target: "lonely" })).notes!.join(), /Python is only partly/)
})

test("files come in pages, and the incomplete ones with the reason", async (t) => {
  const { ask } = await over(t, {
    ...REPO,
    "half.ts": "export function whole() {}\nexport function (((",
    "big.ts": "x".repeat(5 * 1024 * 1024 + 1),
  })
  const first = await ask("files", { limit: 2 })
  assert.deepEqual(
    first.files.map((file) => file.path),
    ["big.ts", "docs/guide.md"]
  )
  assert.equal(first.next, "docs/guide.md")
  const rest = await ask("files", { after: first.next!, under: "src" })
  assert.deepEqual(
    rest.files.map((file) => [file.path, file.symbols]),
    [
      ["src/format.ts", 1],
      ["src/run.ts", 2],
      ["src/store.ts", 2],
    ]
  )
  assert.equal(rest.next, undefined)
  const { files } = await ask("files", { only_incomplete: true })
  assert.equal(files.length, 2)
  assert.equal(files[0]!.left_out, "too-large")
  assert.match(String((files[1]!.not_read as string[])[0]), /line 2/)
})

test("status does not wait; its details do the counting", async (t) => {
  const { ask, index } = await over(t, REPO)
  const before = await ask("status")
  assert.equal(before.state, "building")
  assert.match(before.notes!.join(), /still being built/)
  await index.refresh()
  const now = await ask("status")
  assert.equal(now.state, "current")
  assert.equal(now.files.indexed, 4)
  assert.equal(now.languages, undefined)
  const detailed = await ask("status", { details: true })
  assert.equal(detailed.languages!.typescript, 3)
  assert.equal(detailed.symbols, 6)
  assert.equal(detailed.files.indexed, 4, "the counts by state stay")
})

test("what an answer may be missing comes with it", async () => {
  const coverage = {
    building: true,
    unchecked: false,
    stale: ["a.ts"],
    files: { indexed: 1_234, pending: 5_000, skipped: 0, incomplete: 0 },
    failure: null,
  }
  const { ask, raw } = asking({
    files: async () => ({ revision: 1, coverage, files: [], next: null }),
    inspect: async () => ({ revision: 1, coverage, symbol: null, candidates: [], source: null }),
  } as unknown as SessionCodeIndex)
  const { notes } = await ask("files")
  assert.match(notes![0]!, /still being built \(1,234 of 6,234 files so far\)/)
  assert.match(notes![1]!, /Changed and not indexed yet.*a\.ts/)
  // Not finding something means little while the index is being built.
  assert.match(
    firstText(await raw("node", { target: "x" })),
    /no indexed symbol.*still being built/
  )
})

test("the wait and the call's signal reach the index, and a failure is an error result", async () => {
  const seen: { waitMs?: number; signal?: AbortSignal }[] = []
  const { raw } = asking(
    {
      traverse: async (_target: string, options: { waitMs?: number; signal?: AbortSignal }) => {
        seen.push(options)
        throw new Error("EIO while reading")
      },
    } as unknown as SessionCodeIndex,
    { waitMs: 5 }
  )
  const { signal } = new AbortController()
  const result = await raw("impact", { target: "x" }, { signal })
  assert.equal(result.isError, true)
  assert.match(firstText(result), /EIO while reading/)
  assert.equal(seen[0]!.waitMs, 5)
  assert.equal(seen[0]!.signal, signal)
})

test("what a tool writes is in the next answer", async (t) => {
  const { ask, index, root } = await over(t, REPO)
  await index.refresh()
  // As the tool session wires it (src/tools/session.ts).
  const stop = onFileUnlocked((file) => index.reportChanges([file]))
  t.after(stop)
  const file = path.join(root, "src/new.ts")
  await withFileLock(file, () =>
    fsp.writeFile(file, "import { format } from './format'\nexport const shout = () => format('!')")
  )
  const { callers } = await ask("callers", { target: "format", depth: 1 })
  assert.deepEqual(
    callers.map((row) => row.id),
    ["src/run.ts::run", "src/new.ts::shout"]
  )
})
