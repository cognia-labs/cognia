import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { contractFacades } from "./knip.config.mjs"

test("only matching, behavior-free contract re-exports are host entry points", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cognia-knip-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const types = join(root, "types")
  const owner = join(root, "packages/plugin-contract/src/types")
  mkdirSync(types)
  mkdirSync(owner, { recursive: true })
  for (const name of ["api", "unrelated", "runtime"]) {
    writeFileSync(join(owner, name + ".ts"), "export type Item = string")
  }
  const facade = (name) => `export * from "@cognia/plugin-contract/types/${name}"`
  writeFileSync(join(types, "api.ts"), "/** Public facade. */\n" + facade("api"))
  writeFileSync(join(types, "unrelated.ts"), facade("api"))
  writeFileSync(join(types, "missing.ts"), facade("missing"))
  writeFileSync(join(types, "runtime.ts"), facade("runtime") + "\nexport const unused = true")
  assert.deepEqual(contractFacades(root), ["types/api.ts"])
})
