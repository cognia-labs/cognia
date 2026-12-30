import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { assertDirectoryBudget, measureDirectory } from "./directory-budget.mjs"

test("a staged tree is held to both its file count and its size", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "directory-budget-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, "chunks/nested"), { recursive: true })
  fs.writeFileSync(path.join(dir, "entry.mjs"), "12345")
  fs.writeFileSync(path.join(dir, "chunks/nested/a.mjs"), "123")

  assert.deepEqual(measureDirectory(dir), { files: 2, bytes: 8 })
  assert.deepEqual(assertDirectoryBudget(dir, { files: 2, bytes: 8 }), { files: 2, bytes: 8 })
  assert.throws(() => assertDirectoryBudget(dir, { files: 1, bytes: 8 }), /2 files, limit 1$/)
  assert.throws(() => assertDirectoryBudget(dir, { files: 1, bytes: 7 }), /2 files, limit 1; 8 bytes, limit 7$/)
})
