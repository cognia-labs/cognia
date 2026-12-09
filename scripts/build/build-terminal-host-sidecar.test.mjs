import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import {
  cargoBuildEnvironment,
  parseRustHost,
  sidecarPaths,
} from "./build-terminal-host-sidecar.mjs"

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
