import test from "node:test"
import assert from "node:assert/strict"

import { createCodeGraphTools, CODE_GRAPH_TOOL_NAMES, MAX_ROWS, MAX_SOURCE_CHARS } from "./tools.ts"
import { findTool, firstText, firstJson } from "../../../../test-support/tool-result.ts"
import type { CallableTool } from "../../../../test-support/tool-result.ts"
import type { CodeGraphIndex } from "../../../services/code-graph/index-service.ts"
import type { Reached } from "../../../services/code-graph/graph.ts"
import type { GraphNode } from "../../../services/code-graph/store.ts"

/** A compact node row as the tools emit it. */
interface Row {
  id: string
  qualified_name: string
  distance?: number
}

/** Every field the code-graph tools answer with; each test reads its own. */
interface GraphOutput {
  files: { symbols: number }[]
  callers: Row[]
  callees: Row[]
  impacted: Row[]
  impactCount: number
  source: string
  warning: string
  is_exported: boolean
  truncated?: boolean
  total?: number
  totalExact?: boolean
  note?: string
}

type FakeResolver = CodeGraphIndex & { _node: GraphNode; readonly syncCount: number }

/** A fake resolver implementing the index-service query surface. */
function fakeResolver(over: Partial<CodeGraphIndex> = {}): FakeResolver {
  const node = {
    id: "a.ts::foo::1",
    kind: "function",
    name: "foo",
    qualified_name: "foo",
    file_path: "a.ts",
    start_line: 1,
    end_line: 3,
    signature: "function foo()",
    docstring: "does foo",
    visibility: null,
    is_exported: 1,
    is_async: 0,
  }
  let synced = 0
  return {
    _node: node,
    get syncCount() {
      return synced
    },
    async syncStale() {
      synced++
    },
    async ensureIndexed() {},
    status: () => ({
      indexed: true,
      fileCount: 1,
      nodeCount: 1,
      edgeCount: 0,
      languages: { typescript: 1 },
      binding: "sqlite",
    }),
    search: () => [{ node, score: 1 }],
    getNode: (t: string) => (t === node.id || t === node.qualified_name ? node : null),
    snippetFor: () => "function foo() { return 1; }",
    callers: () => [{ node, distance: 1 }],
    callees: () => [{ node, distance: 1 }],
    impact: () => [{ node, distance: 1 }],
    getFile: () => null,
    files: () => [{ path: "a.ts", language: "typescript", node_count: 1, errors: null }],
    stalenessBanner: () => "",
    progress: () => ({ files: 1, pending: 0 }),
    ...over,
  } as unknown as FakeResolver
}

/** Tools by name; `get` fails the test for an unknown name. */
function byName(tools: readonly { name: string }[]): { get(name: string): CallableTool } {
  return { get: (name) => findTool(tools, name) }
}
function parse(result: { content: readonly unknown[] }): GraphOutput {
  return firstJson<GraphOutput>(result)
}

test("createCodeGraphTools exposes exactly the named tool set, all callable", () => {
  const tools = createCodeGraphTools(fakeResolver())
  assert.deepEqual(tools.map((t) => t.name).sort(), [...CODE_GRAPH_TOOL_NAMES].sort())
  for (const t of tools) assert.equal(typeof t.handler, "function")
})

test("every tool syncs the index before answering", async () => {
  const resolver = fakeResolver()
  const tools = byName(createCodeGraphTools(resolver))
  await tools.get("codegraph_status").handler({})
  assert.equal(resolver.syncCount, 1)
})

test("codegraph_node returns source + metadata", async () => {
  const tools = byName(createCodeGraphTools(fakeResolver()))
  const out = parse(await tools.get("codegraph_node").handler({ target: "foo" }))
  assert.match(out.source, /return 1/)
  assert.equal(out.is_exported, true)
})

test("codegraph_node errors clearly when the symbol is unknown", async () => {
  const tools = byName(createCodeGraphTools(fakeResolver()))
  const res = await tools.get("codegraph_node").handler({ target: "missing" })
  assert.equal(res.isError, true)
  assert.match(firstText(res), /no indexed symbol matches/)
  assert.match(firstText(res), /retrieval_search/)
})

test("finding code is retrieval_search's job: no search, context or explore tool", () => {
  const names = createCodeGraphTools(fakeResolver()).map((t) => t.name)
  for (const gone of ["codegraph_search", "codegraph_context", "codegraph_explore"]) {
    assert.equal(names.includes(gone), false, gone)
  }
  assert.deepEqual(
    [...CODE_GRAPH_TOOL_NAMES],
    [
      "codegraph_status",
      "codegraph_node",
      "codegraph_callers",
      "codegraph_callees",
      "codegraph_impact",
      "codegraph_files",
    ]
  )
})

test("codegraph_node reads a Markdown section like a symbol", async () => {
  const resolver = fakeResolver()
  const section = {
    ...resolver._node,
    id: "docs/a.md::docs/a.md#Setup::3",
    kind: "section",
    name: "Setup",
    qualified_name: "docs/a.md#Setup",
    file_path: "docs/a.md",
    start_line: 3,
    end_line: 6,
    signature: "## Setup",
    docstring: "Run pnpm install.",
  }
  resolver.getNode = (t: string) => (t === section.id ? section : null)
  resolver.snippetFor = () => "## Setup\n\nRun pnpm install."
  const tools = byName(createCodeGraphTools(resolver))
  const out = parse(await tools.get("codegraph_node").handler({ target: section.id }))
  assert.match(out.source, /Run pnpm install/)
})

test("callers / callees / impact carry distance", async () => {
  const tools = byName(createCodeGraphTools(fakeResolver()))
  const callers = parse(await tools.get("codegraph_callers").handler({ target: "foo", depth: 3 }))
  assert.equal(callers.callers[0]!.distance, 1)
  const impact = parse(await tools.get("codegraph_impact").handler({ target: "foo", depth: 4 }))
  assert.equal(impact.impactCount, 1)
})

test("the staleness banner is prepended as a warning field", async () => {
  const resolver = fakeResolver({ stalenessBanner: () => "⚠️ 2 file(s) pending" })
  const tools = byName(createCodeGraphTools(resolver))
  const out = parse(await tools.get("codegraph_status").handler({}))
  assert.match(out.warning, /pending/)
})

test("codegraph_files surfaces per-file symbol counts", async () => {
  const tools = byName(createCodeGraphTools(fakeResolver()))
  const out = parse(await tools.get("codegraph_files").handler({}))
  assert.equal(out.files[0]!.symbols, 1)
})

/** Build N distinct fake nodes for cap tests. */
function manyNodes(n: number, base: GraphNode): Reached[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `a.ts::foo::${i}`,
    node: { ...base, id: `a.ts::foo::${i}`, qualified_name: `foo${i}` },
    distance: 1,
  }))
}

test("codegraph_impact row-caps the impacted array but keeps the true impactCount", async () => {
  const resolver = fakeResolver()
  const big = manyNodes(MAX_ROWS + 25, resolver._node)
  resolver.impact = () => big
  const tools = byName(createCodeGraphTools(resolver))
  const out = parse(await tools.get("codegraph_impact").handler({ target: "foo", depth: 4 }))
  assert.equal(out.impactCount, MAX_ROWS + 25) // true total, uncapped
  assert.equal(out.impacted.length, MAX_ROWS) // array clipped
  assert.equal(out.truncated, true)
  assert.match(out.note ?? "", /more not shown/)
})

test("codegraph_callers / callees clip to MAX_ROWS with total + note", async () => {
  const resolver = fakeResolver()
  resolver.callers = () => manyNodes(MAX_ROWS + 5, resolver._node)
  resolver.callees = () => manyNodes(MAX_ROWS + 5, resolver._node)
  const tools = byName(createCodeGraphTools(resolver))
  const callers = parse(await tools.get("codegraph_callers").handler({ target: "foo", depth: 3 }))
  assert.equal(callers.callers.length, MAX_ROWS)
  assert.equal(callers.total, MAX_ROWS + 5)
  const callees = parse(await tools.get("codegraph_callees").handler({ target: "foo", depth: 3 }))
  assert.equal(callees.callees.length, MAX_ROWS)
  assert.equal(callees.truncated, true)
})

test("an uncapped list emits no truncation fields", async () => {
  const tools = byName(createCodeGraphTools(fakeResolver()))
  const callers = parse(await tools.get("codegraph_callers").handler({ target: "foo", depth: 3 }))
  assert.equal(callers.callers.length, 1)
  assert.equal(callers.truncated, undefined)
  assert.equal(callers.note, undefined)
})

test("codegraph_node byte-caps a huge source body", async () => {
  const resolver = fakeResolver()
  resolver.snippetFor = () => "x".repeat(MAX_SOURCE_CHARS + 5_000)
  const tools = byName(createCodeGraphTools(resolver))
  const out = parse(await tools.get("codegraph_node").handler({ target: "foo" }))
  assert.ok(out.source.length < MAX_SOURCE_CHARS + 200)
  assert.match(out.source, /source truncated/)
})

test("a tool answers that the index is still being built once the wait is up, and the build carries on", async () => {
  let finish!: () => void
  let syncs = 0
  const building = new Promise<void>((resolve) => {
    finish = resolve
  })
  const resolver = fakeResolver({
    syncStale: async () => {
      syncs++
      await building
      return 0
    },
    progress: () => ({ files: 4321, pending: 0 }),
  })
  const tools = byName(createCodeGraphTools(resolver, { waitMs: 5 }))
  const result = await tools.get("codegraph_callers").handler({ target: "foo" })
  assert.match(firstText(result), /still being built \(4,321 files indexed so far\)/)
  assert.equal(syncs, 1)
  finish()
  const fast = createCodeGraphTools(fakeResolver(), { waitMs: 5 })
  const out = parse(await byName(fast).get("codegraph_callers").handler({ target: "foo" }))
  assert.equal(out.callers.length, 1)
})

test("a build that fails after the wait is reported to the next call, never unhandled", async () => {
  let fail!: (error: Error) => void
  let calls = 0
  const resolver = fakeResolver({
    syncStale: () => {
      calls++
      if (calls === 1)
        return new Promise<number>((_, reject) => {
          fail = reject
        })
      return Promise.reject(new Error("EIO while indexing"))
    },
  })
  const tools = byName(createCodeGraphTools(resolver, { waitMs: 5 }))
  assert.match(firstText(await tools.get("codegraph_status").handler({})), /still being built/)
  fail(new Error("late failure"))
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(firstText(await tools.get("codegraph_status").handler({})), /EIO while indexing/)
})

test("traversal limits mark all counts as lower bounds", async () => {
  const resolver = fakeResolver()
  resolver.callers =
    resolver.callees =
    resolver.impact =
      () => Object.assign(manyNodes(500, resolver._node), { incomplete: true })
  const tools = byName(createCodeGraphTools(resolver))
  for (const name of ["callers", "callees", "impact"]) {
    const output = parse(await tools.get("codegraph_" + name).handler({ target: "foo", depth: 1 }))
    assert.equal(output.totalExact, false)
    assert.match(output.note ?? "", /at least 500/)
  }
})
