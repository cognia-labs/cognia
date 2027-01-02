import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"

import { GRAMMAR_KEYS, grammarFile } from "./languages/index.ts"
import { grammarsDirectory, workerEntry } from "./resources.ts"

test("run from source, the thread and the grammars are found without being told", () => {
  assert.ok(fs.existsSync(workerEntry()))
  for (const file of GRAMMAR_KEYS.map(grammarFile))
    assert.ok(fs.existsSync(path.join(grammarsDirectory(), file)), file)
})

test("where a host says it put them counts first", () => {
  assert.equal(workerEntry({ worker: "./thread.mjs" }), "./thread.mjs")
  assert.equal(grammarsDirectory({ grammars: "/opt/app/grammars" }), "/opt/app/grammars")
})
