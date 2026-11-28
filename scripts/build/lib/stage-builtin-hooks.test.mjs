import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { builtinHookScripts, stageBuiltinHooks } from "./stage-builtin-hooks.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test("stages every lockstep script under hooks/builtin and replaces a stale copy", () => {
  const outDir = tempDir("cognia-stage-hooks-")
  try {
    const stale = path.join(outDir, "hooks", "builtin")
    fs.mkdirSync(stale, { recursive: true })
    fs.writeFileSync(path.join(stale, "removed-hook.mjs"), "")
    const dest = stageBuiltinHooks({ root, outDir })
    assert.equal(dest, stale)
    assert.deepEqual(fs.readdirSync(dest).sort(), builtinHookScripts(root).sort())
    for (const script of builtinHookScripts(root)) {
      assert.deepEqual(
        fs.readFileSync(path.join(dest, script)),
        fs.readFileSync(path.join(root, "hooks", "builtin", script))
      )
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test("fails the build when the repo lacks a script the table names", () => {
  const fakeRoot = tempDir("cognia-stage-hooks-root-")
  const outDir = tempDir("cognia-stage-hooks-out-")
  try {
    fs.mkdirSync(path.join(fakeRoot, "hooks", "builtin"), { recursive: true })
    fs.writeFileSync(
      path.join(fakeRoot, "hooks", "builtin-hooks.lockstep.json"),
      JSON.stringify({ hooks: [{ script: "present.mjs" }, { script: "command-auth-gate.mjs" }] })
    )
    fs.writeFileSync(path.join(fakeRoot, "hooks", "builtin", "present.mjs"), "")
    assert.throws(() => stageBuiltinHooks({ root: fakeRoot, outDir }), /lacks command-auth-gate\.mjs/)
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true })
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})
