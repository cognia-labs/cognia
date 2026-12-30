import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import {
  cargoBuildEnvironment,
  parseRustHost,
  prepareTerminalHostSidecar,
  sidecarPaths,
} from "./build-terminal-host-sidecar.mjs"

for (const target of [null, "x86_64-unknown-linux-gnu"]) {
  for (const targetDir of [null, "custom-out"]) {
    test(`stages the fresh terminal host for ${target ?? "host"} in ${targetDir ?? "target"}`, (t) => {
      const root = mkdtempSync(join(tmpdir(), "terminal-host-"))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const base = join(root, targetDir ?? "target")
      const host = "aarch64-apple-darwin"
      const result = prepareTerminalHostSidecar({
        root,
        target,
        targetDir,
        run(command, args, { env }) {
          if (command === "rustc") return { status: 0, stdout: `host: ${host}\n` }
          assert.equal(command, "cargo")
          assert.equal(args.includes("--target"), Boolean(target))
          if (target) {
            assert.equal(args[args.indexOf("--target") + 1], target)
            mkdirSync(join(base, "release"), { recursive: true })
            writeFileSync(join(base, "release/cognia-terminal-host"), "stale host build")
          }
          const output = join(env.CARGO_TARGET_DIR ?? join(root, "target"), target ?? "", "release")
          mkdirSync(output, { recursive: true })
          writeFileSync(join(output, "cognia-terminal-host"), "fresh")
          return { status: 0 }
        },
      })
      assert.equal(result.target, target ?? host)
      assert.equal(result.source, join(base, target ?? "", "release/cognia-terminal-host"))
      assert.equal(readFileSync(result.destination, "utf8"), "fresh")
    })
  }
}

test("parseRustHost extracts the canonical rust target", () => {
  assert.equal(
    parseRustHost("rustc 1.93.0\nbinary: rustc\nhost: aarch64-apple-darwin\n"),
    "aarch64-apple-darwin"
  )
  assert.throws(() => parseRustHost("rustc 1.93.0"), /host target triple/)
})

test("sidecarPaths builds the slim cognia-terminal-host binary and stages it under Tauri's cognia-server externalBin contract", () => {
  assert.deepEqual(sidecarPaths("/repo", "aarch64-apple-darwin"), {
    source: join("/repo", "target", "release", "cognia-terminal-host"),
    destination: join("/repo", "src-tauri", "binaries", "cognia-server-aarch64-apple-darwin"),
  })
  assert.deepEqual(sidecarPaths("C:/repo", "x86_64-pc-windows-msvc", "C:/target"), {
    source: join("C:/target", "release", "cognia-terminal-host.exe"),
    destination: join("C:/repo", "src-tauri", "binaries", "cognia-server-x86_64-pc-windows-msvc.exe"),
  })
})

test("desktop bundles the slim cognia-terminal-host sidecar once across platforms without src-tauri Cargo bin collisions", () => {
  const base = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"))
  const windows = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.windows.conf.json", import.meta.url), "utf8"))
  const terminalManifest = readFileSync(new URL("../../crates/cognia-terminal/Cargo.toml", import.meta.url), "utf8")
  const desktopManifest = readFileSync(new URL("../../src-tauri/Cargo.toml", import.meta.url), "utf8")
  assert.match(terminalManifest, /\[\[bin\]\]\s+name = "cognia-terminal-host"/)
  assert.doesNotMatch(desktopManifest, /\[\[bin\]\]\s+name = "cognia-server"/)
  assert.doesNotMatch(desktopManifest, /\[\[bin\]\]\s+name = "cognia-terminal-host"/)
  assert.ok(base.bundle.externalBin.includes("binaries/cognia-server"))
  assert.equal(windows.bundle?.externalBin, undefined)
  // A console program would open a terminal window each time the app starts it.
  const main = readFileSync(new URL("../../crates/cognia-terminal/src/bin/cognia-terminal-host.rs", import.meta.url), "utf8")
  assert.match(main, /#!\[cfg_attr\([^\]]*windows_subsystem = "windows"\)\]/)
})

test("cargoBuildEnvironment breaks the sidecar externalBin build cycle", () => {
  const env = cargoBuildEnvironment({
    KEEP_ME: "yes",
    TAURI_CONFIG: JSON.stringify({ productName: "Cognia", bundle: { active: true } }),
  })
  assert.equal(env.KEEP_ME, "yes")
  assert.deepEqual(JSON.parse(env.TAURI_CONFIG), {
    productName: "Cognia",
    bundle: { active: true, externalBin: [] },
  })
})
