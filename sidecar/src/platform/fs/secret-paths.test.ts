// Workspace confinement (ADR-0028 "lite"): the protected credential paths.

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { isSecretPath, secretPathPatterns } from "./secret-paths.ts"

test("isSecretPath flags credential directories and files", () => {
  assert.equal(isSecretPath(path.join(os.homedir(), ".ssh", "id_rsa")), true)
  assert.equal(isSecretPath(path.join(os.homedir(), ".aws", "credentials")), true)
  assert.equal(isSecretPath(path.join(os.homedir(), ".git-credentials")), true)
  assert.equal(isSecretPath(path.join(os.homedir(), ".npmrc")), true)
  assert.equal(isSecretPath(path.join(os.homedir(), ".config", "gh", "hosts.yml")), true)
  // Rust-protected Cognia app-data dirs (parity with protected.rs).
  assert.equal(isSecretPath(path.join(os.homedir(), ".config", "cognia", "x")), true)
  assert.equal(isSecretPath(path.join(os.homedir(), ".local", "share", "cognia", "x")), true)
  assert.equal(isSecretPath(path.join(os.homedir(), ".cargo", "credentials.toml")), true)
  if (process.platform === "darwin")
    assert.equal(
      isSecretPath(path.join(os.homedir(), "Library", "Application Support", "cognia", "x")),
      true
    )
  if (process.platform === "win32")
    assert.equal(isSecretPath(path.join(os.homedir(), "AppData", "Roaming", "cognia", "x")), true)
  if (process.platform === "win32")
    assert.equal(isSecretPath(path.join(os.homedir(), "AppData", "Local", "cognia", "x")), true)
})

test("isSecretPath does NOT flag .env or ordinary project files", () => {
  assert.equal(isSecretPath(path.join(os.tmpdir(), "proj", ".env")), false)
  assert.equal(isSecretPath(path.join(os.tmpdir(), "proj", "src", "index.ts")), false)
  assert.equal(isSecretPath(""), false)
})

test("as ignore rules the protected paths are the same ones, as git reads them", (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "secret-rules-")))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const files = [
    "a/id_rsa",
    "a/credentials",
    "credentials/a.ts",
    "known_hosts/a.ts",
    ".ssh/config",
    "a/.aws/config",
    ".npmrc",
    "a/.npmrc/x",
    ".config/gcloud/x",
    "a/.config/gcloud/x",
    ".config/other/x",
    "a/share/cognia/x",
    "a/share/other/x",
    "a/application support/cognia/x",
    "cognia/x",
    ".cargo/credentials.toml",
    ".cargo/config.toml",
    "src/index.ts",
    ".env",
  ]
  // The second root is the first half of a protected pair.
  for (const name of ["repo", "share"]) {
    const root = path.join(base, name)
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), "")
    }
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
    git("init", "--quiet")
    fs.writeFileSync(path.join(base, "rules"), secretPathPatterns(root).join("\n"))
    const allowed = git("ls-files", "-z", "--others", `--exclude-from=${path.join(base, "rules")}`)
    assert.deepEqual(
      allowed.split("\0").filter(Boolean).sort(),
      files.filter((file) => !isSecretPath(path.join(root, file))).sort(),
      name
    )
  }
})
