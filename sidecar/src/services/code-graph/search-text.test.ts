import test from "node:test"
import assert from "node:assert/strict"

import {
  identifierParts,
  indexedParts,
  indexedText,
  queryWords,
  searchExpressions,
} from "./search-text.ts"

test("identifiers are taken apart where their case or digits change", () => {
  for (const [identifier, parts] of [
    ["parseHTMLFile2", ["parse", "HTML", "File", "2"]],
    ["fooBar", ["foo", "Bar"]],
    ["URL", ["URL"]],
    ["plain", ["plain"]],
    ["überGröße", ["über", "Größe"]],
  ] as const)
    assert.deepEqual(identifierParts(identifier), parts, identifier)
  assert.equal(indexedParts("readFile of path"), "read File")
})

test("text without spaces is indexed as overlapping pairs", () => {
  assert.equal(indexedText("代码索引"), " 代码 码索 索引 引 ")
  assert.equal(indexedText("use 索引 here"), "use  索引 引  here")
  assert.equal(indexedText("plain"), "plain")
})

test("a query is as words what the index holds, and nothing the engine would read as syntax", () => {
  assert.deepEqual(searchExpressions("getUser name"), {
    all: '("getUser"* OR "get User") AND "name"*',
    any: '"getUser"* OR "get"* OR "User"* OR "name"*',
  })
  assert.deepEqual(searchExpressions("检索设置"), {
    all: '"检索 索设 设置"',
    any: '"检索" OR "索设" OR "设置"',
  })
  assert.equal(searchExpressions("引")!.all, '"引"*')
  assert.equal(
    searchExpressions('NEAR("a" OR b*) -c')!.all,
    '"NEAR"* AND "a"* AND "OR"* AND "b"* AND "c"*'
  )
  for (const empty of ["", "  ", "*** ()"]) assert.equal(searchExpressions(empty), null)
})

test("the words an excerpt is centred on are the query's own", () => {
  assert.deepEqual(queryWords("readFile 代码索引 readFile"), ["readFile", "代码", "码索", "索引"])
  assert.deepEqual(queryWords("--"), [])
})
