import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"

test("a skipped online run cannot be counted as successful execution", () => {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/eval/plugin-eval.ts", "plugins/web-tools", "--online"],
    { encoding: "utf8" }
  )
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stdout, /skipped.*executed=0/)
})

import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("execution requires a harness, validation does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "plugin-eval-"))
  const run = (...args) =>
    spawnSync(process.execPath, ["--import", "tsx", "scripts/eval/plugin-eval.ts", dir, ...args], {
      encoding: "utf8",
    })
  try {
    writeFileSync(
      join(dir, "evals.yaml"),
      JSON.stringify({ evals: [{ name: "echo", prompt: "hi", expect: { callsTool: "echo" } }] })
    )
    assert.equal(run().status, 2)
    assert.match(run().stdout, /skipped.*executed=0/)
    assert.equal(run("--validate").status, 0)
    writeFileSync(join(dir, "evals.yaml"), "evals: []")
    assert.equal(run().status, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
