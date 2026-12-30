import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"

import { importTsModule } from "./import-ts-module.mjs"

test("follows the extensionless imports of a TypeScript source and leaves nothing behind", async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "ts-source-"))
  // Its own temporary directory: other test files bundle at the same time.
  const scratch = path.join(directory, "tmp")
  mkdirSync(scratch)
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP }
  Object.assign(process.env, { TMPDIR: scratch, TEMP: scratch })
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(directory, { recursive: true, force: true })
  })
  writeFileSync(path.join(directory, "value.ts"), "export const value: number = 41\n")
  writeFileSync(
    path.join(directory, "entry.ts"),
    'import { value } from "./value"\nexport const next: number = value + 1\n'
  )
  writeFileSync(
    path.join(directory, "broken.ts"),
    'import { gone } from "./missing"\nexport { gone }\n'
  )

  assert.equal((await importTsModule(path.join(directory, "entry.ts"))).next, 42)
  await assert.rejects(importTsModule(path.join(directory, "broken.ts")), /Could not resolve/)
  assert.deepEqual(readdirSync(scratch), [])
})
