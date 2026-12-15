import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  pruneNodeModulesForTarget,
  resolveTargetPlatformArch,
  stageDshRuntime,
  TAURI_SIDECAR_EXTERNALS,
} from "./stage-tauri-sidecar.mjs"

test("DSH stages only the selected worker, receipt, license and installer inputs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-dsh-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = "packages/agent-dsh/runtime"
  fs.mkdirSync(path.join(root, dir), { recursive: true })
  const rust = fs.readFileSync(new URL("../../crates/cognia-external-agent/src/dsh_runtime.rs", import.meta.url), "utf8")
  const artifacts = [...rust.match(/const RUNTIME_ARTIFACTS: .*?= &\[([\s\S]+?)\];/)[1].matchAll(/"(.+?)"/g)].map(([, file]) => file)
  const needed = artifacts.map((name) => name.replace(/^ops-worker/, "ops-worker-linux-x64"))
  for (const file of [...needed, "ops-worker-darwin-arm64", "mock-deepseek.mjs", "launcher.test.mjs", "README.md"]) {
    fs.writeFileSync(path.join(root, dir, file), file)
  }
  for (const platform of ["linux", "win32"]) {
    const staging = path.join(root, platform)
    stageDshRuntime(root, staging, platform, "x64")
    const expected = needed.filter((name) => platform === "linux" || !name.startsWith("ops-worker"))
    assert.deepEqual(fs.readdirSync(path.join(staging, dir)).sort(), expected.sort())
    for (const file of expected) assert.equal(fs.readFileSync(path.join(staging, dir, file), "utf8"), file)
  }
  assert.throws(() => stageDshRuntime(root, path.join(root, "missing"), "darwin", "arm64"), /ops-worker-darwin-arm64/)
})

test("resolveTargetPlatformArch maps Tauri target triples to Node platform/arch", () => {
  assert.deepEqual(resolveTargetPlatformArch("aarch64-apple-darwin"), {
    platform: "darwin",
    arch: "arm64",
  })
  assert.deepEqual(resolveTargetPlatformArch("x86_64-pc-windows-msvc"), {
    platform: "win32",
    arch: "x64",
  })
  assert.deepEqual(resolveTargetPlatformArch("x86_64-unknown-linux-gnu"), {
    platform: "linux",
    arch: "x64",
  })
})

test("TAURI_SIDECAR_EXTERNALS omits tree-sitter-wasms because grammars are staged directly", () => {
  assert.equal(TAURI_SIDECAR_EXTERNALS.includes("tree-sitter-wasms"), false)
  assert.ok(TAURI_SIDECAR_EXTERNALS.includes("@anthropic-ai/claude-agent-sdk"))
  assert.ok(TAURI_SIDECAR_EXTERNALS.includes("web-tree-sitter"))
})

test("pruneNodeModulesForTarget strips sourcemaps, types, pdbs, C sources, wrong-OS prebuilds, docs, and @napi-rs/canvas while preserving runtime files and licenses", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage-tauri-sidecar-test-"))
  try {
    const nm = path.join(tmp, "node_modules")
    const write = (rel, content = "x") => {
      const full = path.join(nm, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
    }

    // Runtime files that MUST survive
    write("pdfjs-dist/legacy/build/pdf.mjs", "export default {}")
    write("pdfjs-dist/LICENSE", "Apache-2.0")
    write("node-pty/prebuilds/darwin-arm64/pty.node", "macho")
    write("better-sqlite3/prebuilds/darwin-arm64.node", "macho")
    write("better-sqlite3/prebuilds/linux-x64.node", "elf")
    write("better-sqlite3/prebuilds/win32-x64.node", "pe")
    write("pdfjs-dist/build/pdf.mjs", "browser-build")
    write("pdfjs-dist/web/viewer.mjs", "viewer")
    write("node-pty/third_party/conpty/conpty.dll", "conpty")

    // Residue that MUST be removed
    write("pdfjs-dist/legacy/build/pdf.worker.mjs.map", "map".repeat(100))
    write("pdfjs-dist/types/pdf.d.ts", "export type X = 1")
    write("pdfjs-dist/README.md", "# readme")
    write("node-pty/prebuilds/win32-x64/conpty.pdb", "pdb".repeat(100))
    write("node-pty/prebuilds/linux-x64/pty.node", "elf")
    write("better-sqlite3/deps/sqlite3/sqlite3.c", "int main(){}")
    write("undici/docs/guide.md", "doc")
    write("undici/tests/foo.js", "test")
    write("@napi-rs/canvas/index.js", "canvas")
    write("@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node", "skia")

    const stats = pruneNodeModulesForTarget(nm, { platform: "darwin", arch: "arm64" })
    assert.ok(stats.removedBytes > 0)

    // Preserved
    assert.equal(fs.existsSync(path.join(nm, "pdfjs-dist/legacy/build/pdf.mjs")), true)
    assert.equal(fs.existsSync(path.join(nm, "pdfjs-dist/LICENSE")), true)
    assert.equal(fs.existsSync(path.join(nm, "node-pty/prebuilds/darwin-arm64/pty.node")), true)
    assert.equal(fs.existsSync(path.join(nm, "better-sqlite3/prebuilds/darwin-arm64.node")), true)
    assert.equal(fs.existsSync(path.join(nm, "better-sqlite3/prebuilds/linux-x64.node")), false)
    assert.equal(fs.existsSync(path.join(nm, "better-sqlite3/prebuilds/win32-x64.node")), false)
    assert.equal(fs.existsSync(path.join(nm, "pdfjs-dist/build")), false)
    assert.equal(fs.existsSync(path.join(nm, "pdfjs-dist/web")), false)
    assert.equal(fs.existsSync(path.join(nm, "node-pty/third_party/conpty")), false)

    // Pruned
    assert.equal(fs.existsSync(path.join(nm, "pdfjs-dist/legacy/build/pdf.worker.mjs.map")), false)
    assert.equal(fs.existsSync(path.join(nm, "pdfjs-dist/types/pdf.d.ts")), false)
    assert.equal(fs.existsSync(path.join(nm, "pdfjs-dist/README.md")), false)
    assert.equal(fs.existsSync(path.join(nm, "node-pty/prebuilds/win32-x64")), false)
    assert.equal(fs.existsSync(path.join(nm, "node-pty/prebuilds/linux-x64")), false)
    assert.equal(fs.existsSync(path.join(nm, "better-sqlite3/deps/sqlite3/sqlite3.c")), false)
    assert.equal(fs.existsSync(path.join(nm, "undici/docs")), false)
    assert.equal(fs.existsSync(path.join(nm, "undici/tests")), false)
    assert.equal(fs.existsSync(path.join(nm, "@napi-rs")), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
