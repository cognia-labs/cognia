import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { FAULT_MODES, faultSource, writeFaultPlugin } from "./make-fault-plugin.mjs"

/** Evaluate the generated entry the way the plugin loader does (CJS wrapper). */
function load(source) {
  const pluginModule = { exports: {} }
  new Function("module", "exports", "require", source)(pluginModule, pluginModule.exports, () => {
    throw new Error("the fixture must not require anything")
  })
  return pluginModule.exports
}

function context() {
  const lines = []
  return {
    lines,
    fs: {
      appendText: async (path, text) => {
        assert.equal(path, "activations.log")
        lines.push(text)
      },
    },
  }
}

test("writes a manifest the loader accepts and an entry exporting activate", () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-fault-"))
  try {
    writeFaultPlugin({ out: dir, mode: "ok", id: "fault-a", version: "2.0.0" })
    const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"))
    assert.equal(manifest.id, "fault-a")
    assert.equal(manifest.version, "2.0.0")
    assert.equal(manifest.type, "frontend")
    assert.deepEqual(manifest.activationEvents, ["startup"])
    assert.deepEqual(manifest.capabilities, [])
    assert.ok(manifest.permissionJustifications["filesystem:write"])
    const entry = load(readFileSync(join(dir, "index.js"), "utf8"))
    assert.equal(typeof entry.activate, "function")
    assert.equal(typeof entry.deactivate, "function")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("leaves its marker before it fails", async () => {
  const ctx = context()
  const entry = load(faultSource({ mode: "throw" }))
  await assert.rejects(entry.activate(ctx), /on purpose/)
  assert.equal(ctx.lines.length, 1)
  assert.equal(JSON.parse(ctx.lines[0]).mode, "throw")
})

test("ok mode activates cleanly and exit mode throws without a Node process exit", async () => {
  const ok = context()
  await load(faultSource({ mode: "ok" })).activate(ok)
  assert.equal(ok.lines.length, 1)

  const realExit = process.exit
  let code
  process.exit = (value) => {
    code = value
    throw new Error("stubbed exit")
  }
  try {
    await assert.rejects(load(faultSource({ mode: "exit" })).activate(context()), /stubbed exit/)
    assert.equal(code, 70)
  } finally {
    process.exit = realExit
  }
})

test("hang mode is a synchronous loop and unknown modes are refused", () => {
  assert.match(faultSource({ mode: "hang" }), /for \(;;\) \{\}/)
  assert.deepEqual(FAULT_MODES, ["hang", "exit", "throw", "ok"])
  assert.throws(() => faultSource({ mode: "sleep" }), /unknown mode/)
})
