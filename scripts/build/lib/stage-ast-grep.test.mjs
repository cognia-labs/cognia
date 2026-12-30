import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { stageAstGrep } from "./stage-ast-grep.mjs"
import { programsWithoutRuntime } from "./windows-imports.mjs"

test("stages an executable AST search binary with everything it needs beside it", async () => {
  const sidecarOutDir = await fs.mkdtemp(path.join(os.tmpdir(), "cognia-stage-sg-"))
  try {
    const files = stageAstGrep({ sidecarOutDir })
    const [binary] = files
    assert.deepEqual((await fs.readdir(sidecarOutDir)).sort(), files.map((file) => path.basename(file)).sort())
    assert.deepEqual(programsWithoutRuntime(files), [])
    const result = spawnSync(binary, ["--version"], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /ast-grep/)
    assert.throws(() => stageAstGrep({ sidecarOutDir, platform: "unsupported", arch: "unknown" }), /matching @ast-grep/)
  } finally { await fs.rm(sidecarOutDir, { recursive: true, force: true }) }
})
