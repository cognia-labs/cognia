// Which symbol a relation leads to, asked of real indexes over small repositories.

import test from "node:test"
import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import path from "node:path"

import { indexed, type Files } from "../../../test-support/code-index.ts"
import { GRAPH_TRAVERSAL_MAX } from "./graph.ts"

/** [what it shows, the files, the symbol that uses, what it uses]. */
const LEADS: [string, Files, string, string[]][] = [
  [
    "a renamed import",
    {
      "a.ts": "export function target() {}",
      "b.ts": "import { target as other } from './a'\nexport const run = () => other()",
    },
    "b.ts::run",
    ["calls a.ts::target"],
  ],
  [
    "the imported one of several with the name",
    {
      "a.ts": "export function save() {}",
      "b.ts": "export function save() {}",
      "c.ts": "import { save } from './b'\nexport function run() { save() }",
    },
    "c.ts::run",
    ["calls b.ts::save"],
  ],
  [
    "a name declared nearer than the import",
    {
      "a.ts": "export function save() {}",
      "b.ts": "import { save } from './a'\nexport function run(save: () => void) { save() }",
    },
    "b.ts::run",
    [],
  ],
  [
    "a chain of re-exports",
    {
      "a.ts": "export function target() {}",
      "b.ts": "export { target as renamed } from './a'",
      "index.ts": "export * from './b'",
      "c.ts": "import { renamed } from '.'\nexport function run() { renamed() }",
    },
    "c.ts::run",
    ["calls a.ts::target"],
  ],
  [
    "an import that is exported again",
    {
      "a.ts": "export function target() {}",
      "b.ts": "import { target } from './a'\nexport { target }",
      "c.ts": "import { target } from './b'\nexport function run() { target() }",
    },
    "c.ts::run",
    ["calls a.ts::target"],
  ],
  [
    "a namespace import",
    {
      "a.ts": "export function target() {}",
      "b.ts": "import * as all from './a'\nexport function run() { all.target() }",
    },
    "b.ts::run",
    ["calls a.ts::target"],
  ],
  [
    "a namespace exported by name",
    {
      "a.ts": "export function target() {}",
      "b.ts": "export * as grouped from './a'",
      "c.ts": "import { grouped } from './b'\nexport function run() { grouped.target() }",
    },
    "c.ts::run",
    ["calls a.ts::target"],
  ],
  [
    "default exports, named and not",
    {
      "a.ts": "export default function target() {}",
      "b.ts": "const value = () => 1\nexport default value",
      "c.ts":
        "import one from './a'\nimport { default as two } from './b'\nexport function run() { one(); two() }",
    },
    "c.ts::run",
    ["calls a.ts::target", "calls b.ts::value"],
  ],
  [
    "a dynamic import",
    {
      "a.ts": "export function target() {}",
      "b.ts": "export async function run() { const { target } = await import('./a'); target() }",
    },
    "b.ts::run",
    ["calls a.ts::target"],
  ],
  [
    "CommonJS",
    {
      "a.cjs": "function target() {}\nmodule.exports = { target }",
      "b.cjs": "const { target } = require('./a.cjs')\nfunction run() { target() }",
    },
    "b.cjs::run",
    ["calls a.cjs::target"],
  ],
  [
    "a JSX element",
    {
      "a.tsx": "export function View() { return null }",
      "b.tsx":
        "import { View } from './a'\nexport function Page() { return <main><View /></main> }",
    },
    "b.tsx::Page",
    ["renders a.tsx::View"],
  ],
  [
    "a function passed on as a value",
    {
      "a.ts": "export function handler() {}",
      "b.ts":
        "import { handler } from './a'\nexport function run(on: (f: unknown) => void) { on(handler) }",
    },
    "b.ts::run",
    ["references a.ts::handler"],
  ],
  [
    "a call in a local variable's value, which is the function's",
    {
      "a.ts": "export function make() { return 1 }",
      "b.ts":
        "import { make } from './a'\nexport function run() { const made = make(); return made }",
    },
    "b.ts::run",
    ["calls a.ts::make"],
  ],
  [
    "methods of a class, by this, instance, base and static name",
    {
      "a.ts":
        "export class Base { shared() {} }\nexport class Store extends Base { open() { this.read() } read() {} static of() { return new Store() } }",
      "b.ts":
        "import { Store } from './a'\nexport function run() { const store = new Store(); store.open(); store.shared(); Store.of().read() }",
    },
    "b.ts::run",
    [
      "calls a.ts::Base.shared",
      "calls a.ts::Store",
      "calls a.ts::Store.of",
      "calls a.ts::Store.open",
      "calls a.ts::Store.read",
    ],
  ],
  [
    "the declared type of a parameter",
    {
      "a.ts": "export interface Port { send(): void }",
      "b.ts": "import type { Port } from './a'\nexport function run(port: Port) { port.send() }",
    },
    "b.ts::run",
    ["calls a.ts::Port.send"],
  ],
  [
    "the object a function builds",
    {
      "a.ts": "export function createStore() { return { save() {}, load: () => 1 } }",
      "b.ts":
        "import { createStore } from './a'\nexport function run() { const store = createStore(); store.save() }",
    },
    "b.ts::run",
    ["calls a.ts::createStore", "calls a.ts::createStore.save"],
  ],
  [
    "a generic call that is awaited",
    {
      "a.ts": "export async function fetchAll<T>(): Promise<T[]> { return [] }",
      "b.ts":
        "import { fetchAll } from './a'\nexport async function run() { return await fetchAll<string>() }",
    },
    "b.ts::run",
    ["calls a.ts::fetchAll"],
  ],
  [
    "an alias of the project's configuration",
    {
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }',
      "src/a.ts": "export function target() {}",
      "src/deep/b.ts": "import { target } from '@/a'\nexport function run() { target() }",
    },
    "src/deep/b.ts::run",
    ["calls src/a.ts::target"],
  ],
]

for (const [what, files, from, expected] of LEADS)
  test(`leads to ${what}`, async (t) => {
    const index = await indexed(t, files)
    assert.deepEqual(index.from("callees", from), expected)
    assert.deepEqual(
      index.uncertain("callees", from).filter((it) => !it.startsWith("value")),
      [],
      "nothing else is in doubt"
    )
    // The same relation, found from its other end.
    for (const relation of expected) {
      const [kind, to] = relation.split(" ") as [string, string]
      assert.ok(
        index.from("callers", to).includes(`${kind} ${from}`),
        `${to} is not known to be used by ${from}: ${index.from("callers", to).join(", ")}`
      )
    }
  })

test("leads into a package of the workspace, by its real path", async (t) => {
  const index = await indexed(t, {
    "packages/kit/package.json": '{ "name": "@acme/kit", "exports": { ".": "./src/index.ts" } }',
    "packages/kit/src/index.ts": "export function target() {}",
    "packages/app/node_modules/@acme/other/package.json": '{ "name": "@acme/other" }',
    "packages/app/src/b.ts":
      "import { target } from '@acme/kit'\nexport function run() { target() }",
  })
  assert.deepEqual(index.uncertain("callees", "packages/app/src/b.ts::run"), [])
  // As a package manager links it; what an import means is looked up again.
  await fsp.symlink(
    path.join(index.root, "packages/kit"),
    path.join(index.root, "packages/app/node_modules/@acme/kit"),
    "dir"
  )
  await index.change({ "packages/app/package.json": '{ "name": "@acme/app" }' })
  assert.deepEqual(index.from("callees", "packages/app/src/b.ts::run"), [
    "calls packages/kit/src/index.ts::target",
  ])
})

test("a call on a receiver of unknown type is counted, not guessed", async (t) => {
  const index = await indexed(t, {
    "a.ts": "export class Store { save() {} }",
    "b.ts": "export function run(it: any) { it.save() }",
  })
  assert.deepEqual(index.from("callees", "b.ts::run"), [])
  assert.deepEqual(index.uncertain("callees", "b.ts::run"), ["receiver save"])
  assert.deepEqual(index.from("callers", "a.ts::Store.save"), [])
  assert.deepEqual(index.uncertain("callers", "a.ts::Store.save"), ["receiver save"])
  const { uncertain } = index.graph.callees(index.node("b.ts::run").key)
  assert.deepEqual(
    uncertain.samples[0]!.candidates.map((it) => it.id),
    ["a.ts::Store.save"]
  )
})

test("a call through a parameter, and one through a missing import, say why", async (t) => {
  const index = await indexed(t, {
    "a.ts":
      "import { gone } from './nowhere'\nimport { lodash } from 'lodash'\nexport function run(done: () => void) { done(); gone(); lodash() }",
  })
  assert.deepEqual(index.from("callees", "a.ts::run"), [])
  // What a package does is not in question here.
  assert.deepEqual(index.uncertain("callees", "a.ts::run"), ["import gone", "value done"])
})

test("a heading or a symbol of another language is no target of a call", async (t) => {
  const index = await indexed(t, {
    "README.md": "# deploy\n\nHow to.\n",
    "deploy.py": "def deploy():\n    return 1\n",
    "a.ts": "export function run(it: any) { it.deploy() }",
  })
  assert.deepEqual(index.from("callees", "a.ts::run"), [])
  const { uncertain } = index.graph.callees(index.node("a.ts::run").key)
  assert.deepEqual(uncertain.samples[0]!.candidates, [])
  assert.equal(index.graph.callers(index.node("deploy.py::deploy").key).uncertain.total, 0)
})

test("impact follows types, bases, imports and re-exports; callers does not", async (t) => {
  const index = await indexed(t, {
    "a.ts": "export interface Shape { area(): number }\nexport class Box {}",
    "b.ts":
      "import { Box, type Shape } from './a'\nexport class Square extends Box implements Shape { area() { return 1 } }\nexport function sum(all: Shape[]) { return all.length }",
    "c.ts": "export { Shape } from './a'",
  })
  assert.deepEqual(index.from("callers", "a.ts::Shape"), [])
  const impact = index.from("impact", "a.ts::Shape")
  assert.ok(impact.includes("implements b.ts::Square"), impact.join())
  assert.ok(impact.includes("types b.ts::sum"), impact.join())
  assert.ok(
    impact.some((it) => it.endsWith(" c.ts")),
    impact.join()
  )
  assert.ok(index.from("impact", "a.ts::Box").includes("extends b.ts::Square"))
})

test("a file leads to the files that import it", async (t) => {
  const index = await indexed(t, {
    "a.ts": "export const one = 1",
    "b.ts": "import './a'",
    "c.ts": "import './b'",
  })
  assert.deepEqual(index.from("impact", "a.ts", 1), ["imports b.ts"])
  assert.deepEqual(index.from("impact", "a.ts", 2), ["imports b.ts", "imports c.ts"])
})

test("a cycle ends, and depth limits how far a traversal goes", async (t) => {
  const index = await indexed(t, {
    "a.ts":
      "export function a() { b() }\nexport function b() { c() }\nexport function c() { a() }\nexport function d() { b() }",
  })
  assert.deepEqual(index.from("callees", "a.ts::a", 10), ["calls a.ts::b", "calls a.ts::c"])
  assert.deepEqual(index.from("callees", "a.ts::a", 1), ["calls a.ts::b"])
  const { reached } = index.graph.callers(index.node("a.ts::b").key)
  assert.deepEqual(
    reached.map((it) => [it.node.name, it.distance, it.through.name, it.by.line]).sort(),
    [
      ["a", 1, "b", 1],
      ["c", 2, "a", 3],
      ["d", 1, "b", 4],
    ]
  )
})

test("a traversal says when there is more than it returns, and only then", async (t) => {
  const callers = (count: number) =>
    Array.from({ length: count }, (_, at) => `export function f${at}() { target() }`).join("\n")
  for (const count of [GRAPH_TRAVERSAL_MAX, GRAPH_TRAVERSAL_MAX + 1]) {
    const index = await indexed(t, { "a.ts": `export function target() {}\n${callers(count)}` })
    const found = index.graph.callers(index.node("a.ts::target").key, { depth: 1 })
    assert.equal(found.reached.length, GRAPH_TRAVERSAL_MAX)
    assert.equal(found.incomplete, count > GRAPH_TRAVERSAL_MAX)
  }
})

test("re-exports in a circle end", async (t) => {
  const index = await indexed(t, {
    "a.ts": "export * from './b'",
    "b.ts": "export * from './a'",
    "c.ts": "import { nothing } from './a'\nexport function run() { nothing() }",
  })
  assert.deepEqual(index.from("callees", "c.ts::run"), [])
  assert.deepEqual(index.uncertain("callees", "c.ts::run"), ["import nothing"])
})
