import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"

import { candidates } from "./search.ts"
import type { SearchFilter } from "./store.ts"
import { indexed, type Files } from "../../../test-support/code-index.ts"

async function searching(t: TestContext, files: Files) {
  const { store } = await indexed(t, files)
  return (query: string, filter: SearchFilter = {}, page = 10) =>
    [...candidates(store, query, filter, page)].map(({ match, node }) => `${match} ${node.id}`)
}

test("the exact name first, then every word, then any of them; each symbol once", async (t) => {
  const find = await searching(t, {
    "a.ts": "/** Reads the budget file. */\nexport function load() {}",
    "b.ts": "export function budgetFile() {}\nexport function readBudget() {}",
    "c.ts": "export function budget() {}",
  })
  const [first, ...rest] = find("budget")
  assert.equal(first, "name c.ts::budget")
  assert.deepEqual(rest.toSorted(), [
    "all-words a.ts::load",
    "all-words b.ts::budgetFile",
    "all-words b.ts::readBudget",
  ])
  const words = find("budget file")
  assert.deepEqual(words.slice(0, 2).toSorted(), [
    "all-words a.ts::load",
    "all-words b.ts::budgetFile",
  ])
  assert.deepEqual(words.slice(2).toSorted(), [
    "any-word b.ts::readBudget",
    "any-word c.ts::budget",
  ])
  assert.equal(new Set(words).size, words.length)
})

test("an identifier in a question is looked up by its name", async (t) => {
  const find = await searching(t, {
    "a.ts": "export function parseConfig() {}",
    "b.ts":
      "/** where is it: the parse of a config, parseConfig, called */\nexport function other() {}",
  })
  assert.equal(find("where is `parseConfig` called?")[0], "name a.ts::parseConfig")
  assert.deepEqual(find("other")[0], "name b.ts::other")
})

test("one name that exists is not padded with what sounds like it", async (t) => {
  const find = await searching(t, {
    "a.ts": "export function openFile() {}\nexport function openDoor() {}",
  })
  assert.deepEqual(find("openFile"), ["name a.ts::openFile"])
  assert.deepEqual(find("openGate").toSorted(), [
    "any-word a.ts::openDoor",
    "any-word a.ts::openFile",
  ])
})

test("a long section counts once, by the part that matches", async (t) => {
  const filler = Array.from({ length: 400 }, (_, at) => `row ${at} ${"word ".repeat(10)}`)
  const find = await searching(t, {
    "a.md": ["# Table", ...filler, "the zebra row"].join("\n"),
    "b.md": "# Table\n\nshort\n",
  })
  const zebra = find("zebra")
  assert.equal(zebra.length, 1)
  assert.match(zebra[0]!, /^all-words a\.md::a\.md#Table::part-\d+$/)
  assert.equal(find("table").length, 2)
})

test("more is looked up only as it is asked for, and filters hold in every way", async (t) => {
  const { store } = await indexed(t, {
    "a.ts": Array.from({ length: 30 }, (_, at) => `export function item${at}() {}`).join("\n"),
    "a.test.ts": "export function item() {}",
  })
  let searches = 0
  const counting = new Proxy(store, {
    get(target, key: keyof typeof store) {
      if (key === "search") searches += 1
      return target[key]
    },
  })
  const first = candidates(counting, "item", {}, 5)
  assert.equal(first.next().value!.node.id, "a.test.ts::item")
  assert.equal(searches, 0)
  assert.equal([...first].length, 30)
  assert.ok(searches > 1)
  assert.equal([...candidates(store, "item", { tests: false }, 5)].length, 30)
  assert.deepEqual([...candidates(store, "**", {}, 5)], [])
})
