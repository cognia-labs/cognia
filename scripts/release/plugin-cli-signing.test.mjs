import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, generateKeyPairSync, verify } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"

const sentinel = Buffer.alloc(32).toString("base64")
const canonical = "crates/cognia-cli/src/engine/release_key.rs"
const desktop = "src-tauri/src/cli_bridge/release_key.rs"
const renderer = "lib/cli-bridge/embedded-pubkey.ts"
const sync = "scripts/sync/release-sync-keys.mjs"
const signing = "scripts/release/plugin-cli-signing.mjs"
const names = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "x86_64-pc-windows-msvc",
].map((target) => `cognia-${target}.tar.gz`)

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  return {
    publicKey,
    pin: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64"),
    pem: privateKey.export({ format: "pem", type: "pkcs8" }),
  }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "plugin-cli-release-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = (name) => join(root, name)
  for (const file of [canonical, desktop, renderer, sync, signing]) {
    const source = new URL(`../../${file}`, import.meta.url)
    mkdirSync(dirname(path(file)), { recursive: true })
    copyFileSync(source, path(file))
  }
  const setPin = (pin) => {
    const source = readFileSync(path(canonical), "utf8")
    writeFileSync(
      path(canonical),
      source.replace(
        /pub const RELEASE_PUBLIC_KEY_BASE64: &str = "[^"]+"/,
        `pub const RELEASE_PUBLIC_KEY_BASE64: &str = "${pin}"`
      )
    )
  }
  const run = (args, { pin = "", pem = "" } = {}, success = true) => {
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      env: { COGNIA_PLUGIN_CLI_PUBLIC_KEY: pin, COGNIA_PLUGIN_CLI_SIGNING_KEY: pem },
      encoding: "utf8",
    })
    if (pem) assert.ok(!`${result.stdout}${result.stderr}`.includes(pem))
    assert.equal(result.status, success ? 0 : 1, result.stderr)
    return result.stdout + result.stderr
  }
  setPin(sentinel)
  run([sync])
  for (const name of names) writeFileSync(path(name), `archive ${name}`)
  const checksums = names
    .slice()
    .sort()
    .map(
      (name) =>
        createHash("sha256")
          .update(readFileSync(path(name)))
          .digest("hex") +
        "  " +
        name +
        "\n"
    )
    .join("")
  writeFileSync(path("checksums.txt"), checksums)
  return { path, run, setPin }
}

test("sync reads the canonical declaration even when the placeholder is declared first", (t) => {
  const { path, run, setPin } = fixture(t)
  const { pin } = keys()
  setPin(pin)
  run([sync, "--check"], {}, false)
  run([sync])
  run([sync, "--check"])
  const mirror = readFileSync(path(desktop), "utf8")
  assert.ok(mirror.includes(`pub const RELEASE_PUBLIC_KEY_BASE64: &str = "${pin}"`))
  assert.ok(mirror.includes(`const PLACEHOLDER_RELEASE_PUBLIC_KEY_BASE64: &str = "${sentinel}"`))
  const ts = readFileSync(path(renderer), "utf8")
  assert.ok(ts.includes(pin))
  assert.ok(ts.includes(createHash("sha256").update(Buffer.from(pin, "base64")).digest("hex")))
  setPin("wrong")
  run([sync], {}, false)
})

test("unconfigured releases retain explicit checksum-only mode and reject stale signatures", (t) => {
  const { path, run } = fixture(t)
  assert.match(run([signing, "sign", "."]), /checksum-only/)
  run([signing, "verify", "."])
  assert.ok(!names.some((name) => existsSync(path(name + ".sig"))))
  writeFileSync(path(names[0] + ".sig"), "stale")
  run([signing, "verify", "."], {}, false)
  run([signing, "sign", "."], {}, false)
})

test("signed archives work across staged and active verification, without exposing the private key", (t) => {
  const { path, run, setPin } = fixture(t)
  const { pem, pin, publicKey } = keys()
  run([signing, "sign", "."], { pin }, false)
  run([signing, "sign", "."], { pem }, false)
  run([signing, "sign", "."], { pem, pin: sentinel }, false)
  run([signing, "sign", "."], { pem, pin: keys().pin }, false)
  run([signing, "sign", "."], { pem: "invalid key", pin }, false)
  assert.match(run([signing, "sign", "."], { pem, pin }), /staged/)
  for (const name of names) {
    const bytes = readFileSync(path(name))
    const signature = readFileSync(path(name + ".sig"))
    assert.equal(signature.length, 64)
    assert.ok(verify(null, bytes, publicKey, signature))
  }
  run([signing, "verify", "."], { pin })
  setPin(pin)
  run([signing, "verify", "."], { pin }, false)
  run([sync])
  assert.match(run([signing, "verify", "."]), /active/)
  run([signing, "sign", "."], {}, false)
  run([signing, "verify", "."], { pin: keys().pin }, false)
  run([signing, "sign", "."], { pem })
  rmSync(path(names[1] + ".sig"))
  run([signing, "verify", "."], {}, false)
  copyFileSync(path(names[0] + ".sig"), path(names[1] + ".sig"))
  run([signing, "verify", "."], {}, false)
})

test("rejects missing, corrupt or duplicate checksum entries and modified archives", (t) => {
  const { path, run } = fixture(t)
  const file = path("checksums.txt")
  const sums = readFileSync(file, "utf8")
  for (const bad of ["", sums + sums, "bad row\n" + sums, sums.slice(1)]) {
    writeFileSync(file, bad)
    run([signing, "sign", "."], {}, false)
  }
  writeFileSync(file, sums)
  const extra = path("cognia-unknown.tar.gz")
  writeFileSync(extra, "unlisted")
  assert.match(run([signing, "sign", "."], {}, false), /unexpected archive/i)
  rmSync(extra)
  writeFileSync(path(names.at(-1)), "changed")
  run([signing, "verify", "."], {}, false)
  rmSync(path(names.at(-1)))
  run([signing, "sign", "."], {}, false)
})
