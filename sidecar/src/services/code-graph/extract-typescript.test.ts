import test from "node:test"
import assert from "node:assert/strict"

import { readableTypeScript } from "./extract-typescript.ts"
import { described } from "../../../test-support/code-index.ts"

/** Lines, whatever their order. */
const same = (actual: readonly string[], expected: string) =>
  assert.deepEqual(
    [...actual].sort(),
    expected
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .sort()
  )

test("a name means what the innermost scope says, hoisted or not", async () => {
  const { symbols, relations } = await described(
    "a.ts",
    `import { format as f, type T } from "./fmt"
import def, * as ns from "./all"
export const outer = () => inner()
function inner() { const f = 1; return f }
export function run(cb: () => void, it: T) {
  cb(); f("x"); ns.go(); def(); notDeclared()
  const { a: renamed } = it
  renamed()
  return it.close()
}
`
  )
  same(symbols, "function outer\nfunction inner\nfunction run")
  // `cb` is a value the code was handed; `notDeclared` can only be a global.
  same(
    relations,
    `file imports format of "./fmt"
     file imports T of "./fmt"
     file imports default of "./all"
     outer calls inner
     run types T of "./fmt"
     run calls ?value cb
     run calls format of "./fmt"
     run calls go of "./all"
     run calls default of "./all"
     run calls T.a of "./fmt"
     run calls T.close of "./fmt"`
  )
})

test("members are followed through written types, this, super and returned values", async () => {
  const { relations, links } = await described(
    "a.ts",
    `import type { Port } from "./port"
import { open } from "./open"
export interface Store extends Port { get(id: string): Item; readonly items: Item[] }
export interface Item { name(): string }
class Base { protected log() {} }
export class Impl extends Base implements Store {
  #port: Port
  get(id: string): Item { super.log(); return this.#port.read(id) }
  all() { return this.get("a").name() }
  static make() { return new Impl() }
}
export function use(store: Store) {
  store.get("x").name(); store.items[0].name(); Impl.make().all(); open().close()
}
`
  )
  const calls = relations.filter((line) => line.includes(" calls "))
  same(
    calls,
    `Impl.get calls Base.log
     Impl.get calls Port.read of "./port"
     Impl.all calls Item.name
     Impl.all calls Impl.get
     Impl.make calls Impl
     use calls Item.name
     use calls Store.get
     use calls Impl.all
     use calls Impl.make
     use calls open().close of "./open"
     use calls open of "./open"`
  )
  assert.ok(relations.includes("Impl implements Store"))
  assert.ok(relations.includes("Impl extends Base"))
  assert.ok(relations.includes('Store extends Port of "./port"'))
  // What another file needs to go on from here.
  for (const link of ["Store.get returns a Item", "Impl.make returns a Impl", "Impl base Base"])
    assert.ok(links.includes(link), link)
})

test("a receiver nobody typed keeps the member's name, and only that", async () => {
  const { relations } = await described(
    "a.ts",
    "export function run(a: any, b: unknown, c) { a.save(); (b as any).load(); c.stop() }"
  )
  same(relations, "run calls ?.save\nrun calls ?.load\nrun calls ?.stop")
})

test("exports are what other files ask for, under the name they ask for", async () => {
  const { links, relations } = await described(
    "a.ts",
    `export * from "./a"
export * as b from "./b"
export { c as d, default as e } from "./c"
export { local as shared }
const local = 1
export default function () { return local }
`
  )
  same(
    links,
    `file star undefined of "./a"
     file export b * of "./b"
     file export d c of "./c"
     file export e default of "./c"
     file export shared local
     file export default default
     default returns local`
  )
  assert.ok(relations.includes('file exports c of "./c"'))
})

test("CommonJS imports and exports are imports and exports", async () => {
  const { symbols, relations, links } = await described(
    "a.js",
    `const { one } = require("./one")
const two = require("./two")
exports.go = () => { one(); two.three(); two() }
module.exports.also = go2
function go2() {}
`
  )
  same(symbols, "function go\nfunction go2")
  same(
    relations,
    `go calls one of "./one"
     go calls three of "./two"
     go calls * of "./two"
     file references go2`
  )
  same(links, "file export go go\nfile export also go2")
})

test("JSX renders components, not elements, and passes values on", async () => {
  const { relations } = await described(
    "a.tsx",
    `import { Card } from "./card"
import * as Menu from "./menu"
export function View({ onPick }: { onPick: () => void }) {
  return <Card onClick={onPick}><Menu.Item /><div /></Card>
}
export const Memo = memo(() => <View onPick={noop} />)
const noop = () => {}
`
  )
  same(
    relations,
    `file imports Card of "./card"
     View renders Card of "./card"
     View renders Item of "./menu"
     Memo renders View
     Memo references noop`
  )
})

test("import() is followed as a value and as a type", async () => {
  const { relations, links } = await described(
    "a.ts",
    `export async function load() {
  const { x } = await import("./x")
  x()
  return (await import("./y")).z()
}
export const it: import("./t").Thing = make()
`
  )
  same(
    relations,
    `load calls x of "./x"
     load calls z of "./y"
     it types Thing of "./t"`
  )
  assert.ok(links.includes('it is a Thing of "./t"'))
})

test("the type imports the grammar cannot read are put so that it can, place for place", () => {
  const source = `const a = vi.importActual<typeof import("./x")>("./x")\nlet b: import('./y').B\n`
  const readable = readableTypeScript(source)!
  assert.equal(readable.text.length, source.length)
  assert.equal(readable.text.split("\n").length, source.split("\n").length)
  assert.deepEqual([...readable.typeImports.values()], ["./y"])
  assert.equal(readableTypeScript("export const plain = 1"), null)
})

test("overloads are one symbol; a declaration knows its modifiers and documentation", async () => {
  const { file, symbols } = await described(
    "a.ts",
    `export function pick(a: string): string
export function pick(a: number): number
/** Picks one. */
export function pick(a: any) { return a }
// Not about the class: a line is between them.

export abstract class Box {
  private static async open(): Promise<Box> { return null! }
}
export enum Color { Red }
export namespace N { export function deep() { return Color.Red } }
`
  )
  same(
    symbols,
    "function pick\nclass Box\nmethod Box.open\nenum Color\nnamespace N\nfunction N.deep"
  )
  const [, pick, box, open] = file.nodes
  assert.equal(pick!.docstring, "Picks one.")
  assert.equal(pick!.start_line, 4, "the implementation is what the symbol is")
  assert.equal(box!.docstring, null)
  assert.equal(open!.visibility, "private")
  assert.equal(open!.is_static, 1)
  assert.equal(open!.is_async, 1)
  assert.match(open!.return_type!, /Promise<Box>/)
})

test("a second definition of a name has an id of its own", async () => {
  const { file } = await described("a.ts", "{ function same() {} }\n{ function same() {} }\n")
  assert.deepEqual(
    file.nodes.map((node) => node.id),
    ["a.ts", "a.ts::same", "a.ts::same#2"]
  )
})
