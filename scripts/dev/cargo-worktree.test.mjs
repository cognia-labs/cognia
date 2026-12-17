import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { verificationPlan } from "./cargo-worktree.mjs"

const checkout = fileURLToPath(new URL("../../", import.meta.url))

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cargo shared "))
  t.after(() => fs.rmSync(base, { force: true, recursive: true }))
  const root = fs.realpathSync(base)
  const child = path.join(root, ".cache", "validation")
  for (const dir of [root, child]) {
    for (const file of [
      ".cargo/config.toml",
      "rust-toolchain.toml",
      "src-tauri/scripts/macos-lld-linker.sh",
      "src-tauri/scripts/dev-codesign.sh",
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.copyFileSync(path.join(checkout, file), path.join(dir, file))
    }
    fs.mkdirSync(path.join(dir, "src"))
    fs.writeFileSync(
      path.join(dir, "Cargo.toml"),
      '[package]\nname="workspace-probe"\nversion="0.1.0"\nedition="2021"\n[workspace]\n'
    )
    fs.writeFileSync(
      path.join(dir, "src/lib.rs"),
      '#[cfg(not(tokio_unstable))] compile_error!("missing cfg");\n' +
        '#[test] fn location() { assert_eq!(env!("CARGO_MANIFEST_DIR"), std::env::var("EXPECTED_DIR").unwrap()); }'
    )
  }
  return { root, child }
}

test("temporary verification uses one flag set and the child sources without disturbing the warm main build", (t) => {
  const { root, child } = fixture(t)
  if (process.platform === "win32" || !fs.existsSync("/usr/bin/env"))
    return t.skip("No Unix wrapper")
  const version = spawnSync("cargo", ["-V"])
  if (version.error?.code === "ENOENT") return t.skip("Cargo is unavailable")
  const script = path.join(root, "scripts/dev/cargo-worktree.mjs")
  fs.mkdirSync(path.dirname(script), { recursive: true })
  const driver = path.join(checkout, "scripts/dev/cargo-worktree.mjs")
  fs.copyFileSync(driver, script)
  const target = path.join(root, "target")
  const sibling = path.join(root, ".cache", "sibling")
  fs.cpSync(child, sibling, { recursive: true, preserveTimestamps: true })
  function run(dir) {
    const nested = dir !== root
    const env = { ...process.env, EXPECTED_DIR: dir, CARGO_TARGET_DIR: target }
    for (const name of [
      "CARGO_INCREMENTAL",
      "CI",
      "CARGO_ENCODED_RUSTFLAGS",
      "RUSTFLAGS",
      "CARGO_BUILD_BUILD_DIR",
      "CARGO_BUILD_INCREMENTAL",
      "CARGO_PROFILE_TEST_INCREMENTAL",
      "RUSTC_WORKSPACE_WRAPPER",
      "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
    ])
      delete env[name]
    const args = ["test", "--lib", "--offline", "--message-format=json"]
    const p = spawnSync(
      nested ? process.execPath : "cargo",
      nested ? [script, dir, ...args] : args,
      {
        cwd: root,
        env,
        encoding: "utf8",
      }
    )
    assert.equal(p.status, 0, p.stderr + p.stdout)
    return p.stdout
      .split("\n")
      .filter((line) => line.startsWith('{"reason":"compiler-artifact"'))
      .map((line) => JSON.parse(line).fresh)
  }
  assert.deepEqual(run(root), [false])
  assert.deepEqual(run(child), [false])
  assert.deepEqual(run(child), [true])
  assert.deepEqual(run(sibling), [false])
  assert.deepEqual(run(child), [true])
  assert.deepEqual(run(root), [true])
  const dir = path.join(target, "debug/.fingerprint")
  const fingerprints = fs.readdirSync(dir).flatMap((hash) =>
    fs
      .readdirSync(path.join(dir, hash))
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, hash, f), "utf8")))
  )
  assert.equal(fingerprints.length, 3)
  for (const fp of fingerprints) assert.deepEqual(fp.rustflags, ["--cfg", "tokio_unstable"])
  assert.equal(new Set(fingerprints.map((fp) => fp.config)).size, 1)
  assert.equal(fs.readdirSync(path.join(target, "debug/incremental")).length, 1)
})

test("keeps explicit build settings and mismatched worktrees out of the shared target", (t) => {
  const { root, child } = fixture(t)
  const args = ["check", "--all-targets", "--", "-D", "warnings"]
  fs.appendFileSync(path.join(child, "src-tauri/scripts/dev-codesign.sh"), "\n# older signer\n")
  const shared = verificationPlan(child, args, root, { CARGO_TARGET_DIR: "scratch" })
  if (process.platform === "win32" || !fs.existsSync("/usr/bin/env")) {
    assert.equal(shared.cwd, child)
    return
  }
  assert.equal(shared.cwd, root)
  assert.equal(shared.env.CARGO_TARGET_DIR, path.join(root, "scratch"))
  assert.deepEqual(shared.args, [
    "check",
    "--manifest-path",
    path.join(child, "Cargo.toml"),
    ...args.slice(1),
  ])
  assert.throws(() => verificationPlan(root, args, root, {}), /directly/)
  assert.throws(() => verificationPlan(child, ["run"], root, {}), /Usage/)
  assert.throws(
    () => verificationPlan(child, ["test", "--manifest-path=other"], root, {}),
    /manifest/
  )
  assert.equal(verificationPlan(child, ["clippy"], root, {}).cwd, child)
  const customBuild = verificationPlan(child, args, root, {
    CARGO_BUILD_BUILD_DIR: path.join(root, "target"),
  })
  assert.equal(customBuild.env.CARGO_BUILD_BUILD_DIR, path.join(child, "target"))
  const override = verificationPlan(child, args, root, { CARGO_INCREMENTAL: "1" })
  assert.equal(override.cwd, child)
  assert.equal(override.env.CARGO_INCREMENTAL, "1")
  fs.appendFileSync(path.join(child, ".cargo/config.toml"), "\n# changed\n")
  const local = verificationPlan(child, args, root, {})
  assert.equal(local.cwd, child)
  assert.deepEqual(local.args, args)
  assert.equal(local.env.CARGO_TARGET_DIR, path.join(child, "target"))
})

test("an isolated build cannot follow a worktree target symlink into the main cache", (t) => {
  const { root, child } = fixture(t)
  fs.mkdirSync(path.join(root, "target"))
  fs.symlinkSync(path.join(root, "target"), path.join(child, "target"), "junction")
  assert.throws(() => verificationPlan(child, ["clippy"], root, {}), /local worktree target/)
})
