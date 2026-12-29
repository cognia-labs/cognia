import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  barFailures,
  buildIndex,
  compare,
  compilerTruth,
  indexedCalls,
} from "./code-index-accuracy.mjs"

const call = (at, { alias = 0, renamed = 0, file = "a.ts" } = {}) => [
  file,
  at,
  0,
  "run",
  "b.ts",
  "run",
  alias,
  renamed,
]

test("a call is right, wrong or missing, and counted in every group it is in", () => {
  const { groups, examples } = compare(
    [call(1), call(2, { alias: 1 }), call(3, { renamed: 1 }), call(4, { file: "a.test.ts" })],
    new Map([
      ["a.ts!1!0", ["b.ts::run"]],
      ["a.ts!2!0", ["c.ts::run"]],
      ["a.ts!3!0", ["b.ts::other"]],
    ]),
    { samples: 1 }
  )
  assert.deepEqual(groups.all, { total: 4, right: 1, wrongFile: 1, wrongName: 1, missing: 1 })
  assert.equal(groups.production.total, 3)
  assert.equal(groups.alias.wrongFile, 1)
  assert.equal(groups.renamed.wrongName, 1)
  assert.equal(examples.missing[0].call, "a.test.ts:4:1 run")
  assert.deepEqual(examples.wrongFile[0].found, ["c.ts::run"])
})

test("one wrong link is below the bar, and so is more than one missing in a thousand", () => {
  const all = { total: 2_000, right: 1_998, wrongFile: 0, wrongName: 0, missing: 2 }
  assert.deepEqual(barFailures({ all }), [])
  assert.match(
    barFailures({ all: { ...all, missing: 3 } })[0],
    /3 calls have no link, at most 2 may/
  )
  assert.match(barFailures({ all: { ...all, wrongName: 1 } })[0], /1 calls link to a wrong target/)
  const members = { total: 9, right: 1, wrongFile: 1, wrongName: 0, missing: 7 }
  assert.equal(barFailures({ all, members }).length, 1, "a member may stay unlinked, not be wrong")
})

test("the compiler and the index are asked about the same calls", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-index-accuracy-")))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const corpus = path.join(dir, "corpus")
  fs.mkdirSync(corpus)
  const sources = {
    "a.ts": [
      "import { run as go } from './index'",
      "import { Store } from '@/store'",
      "export function main(store: Store) { go(); store.save(); (store as any).close() }",
    ].join("\n"),
    "index.ts": "export * from './b'",
    "b.ts": "export function run() {}",
    "store.ts": "export class Store { save() {} close() {} }",
  }
  for (const [file, text] of Object.entries(sources))
    fs.writeFileSync(path.join(corpus, file), text)
  fs.writeFileSync(
    path.join(corpus, "tsconfig.json"),
    '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }'
  )
  const files = Object.keys(sources)
  const truth = await compilerTruth({ dir, corpus, files })
  assert.deepEqual(truth.calls, [["a.ts", 3, 37, "go", "b.ts", "run", 0, 1]])
  assert.deepEqual(
    truth.members.map((member) => member[5]),
    ["Store.save"]
  )
  const { database } = await buildIndex({ dir, corpus })
  const calls = await indexedCalls(database)
  assert.equal(compare(truth.calls, calls).groups.all.right, 1)
  assert.equal(compare(truth.members, calls).groups.all.right, 1)
})
