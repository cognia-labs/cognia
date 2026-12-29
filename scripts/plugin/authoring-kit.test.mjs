import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  assertNewSdkVersion,
  stripSourceConditions,
  declarationDependencies,
  readAuthoringKit,
  packedFilename,
} from "./authoring-kit.mjs"
import { sha256 } from "../build/plugin-artifact-contract.mjs"

test("reads the package archive from both list and package-keyed npm pack output", () => {
  const name = "@cognia/plugin-sdk"
  const entry = { name, filename: "cognia-plugin-sdk-0.3.0.tgz" }
  assert.equal(packedFilename([entry], name), entry.filename)
  assert.equal(packedFilename({ [name]: entry }, name), entry.filename)
  assert.throws(() => packedFilename({}, name), /@cognia\/plugin-sdk/)
})

test("a pinned SDK version is not used again for other sources", () => {
  const pinned = { sdkVersion: "0.3.0", sdkSourceSha256: "a" }
  assert.throws(
    () => assertNewSdkVersion(pinned, { sdkVersion: "0.3.0", sdkSourceSha256: "b" }),
    /already has SDK 0\.3\.0 with other sources/
  )
  // The same kit again, a new version, and a Host that has pinned nothing yet.
  assertNewSdkVersion(pinned, pinned)
  assertNewSdkVersion(pinned, { sdkVersion: "0.4.0", sdkSourceSha256: "b" })
  assertNewSdkVersion(undefined, pinned)
})

test("the distributed export map cannot select Host source", () => {
  assert.deepEqual(
    stripSourceConditions({
      ".": { "cognia-source": "./src/index.ts", import: "./dist/index.js" },
    }),
    { ".": { import: "./dist/index.js" } }
  )
})

test("declaration closure requires real local files and detects undeclared package roots", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kit-types-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(directory, "index.d.ts"),
    'export * from "./missing.js"; import type { Node } from "react"'
  )
  assert.throws(() => declarationDependencies(directory), /Unclosed declaration/)
  fs.writeFileSync(path.join(directory, "missing.d.ts"), "export type Value = string")
  assert.deepEqual([...declarationDependencies(directory)], ["react"])
})

test("kit files and manifest pin are verified before contracts are used", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kit-digests-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  fs.mkdirSync(path.join(directory, "contract"))
  const files = {}
  for (const name of ["catalog", "style", "product-profile", "compiler"]) {
    fs.writeFileSync(path.join(directory, `contract/${name}.json`), "{}")
    files[`contract/${name}.json`] = sha256("{}")
  }
  const manifest = JSON.stringify({ schema: 1, authoring: {}, packages: [], files })
  fs.writeFileSync(path.join(directory, "authoring-kit.json"), manifest)
  assert.equal(readAuthoringKit(directory, sha256(manifest)).authoring.kitSha256, sha256(manifest))
  assert.throws(() => readAuthoringKit(directory, "0".repeat(64)), /manifest digest/)
  fs.writeFileSync(path.join(directory, "contract/style.json"), '{"tampered":true}')
  assert.throws(() => readAuthoringKit(directory, sha256(manifest)), /file digest/)
})

test("a pre-release proof rejects a missing or mismatched candidate digest before installation", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kit-candidate-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  fs.writeFileSync(path.join(directory, "authoring-kit.json"), "{}")
  const script = fileURLToPath(new URL("./test-authoring-kit.mjs", import.meta.url))
  for (const [args, expected] of [
    [[], /requires a SHA-256 digest/],
    [["0".repeat(64)], /Authoring kit manifest digest mismatch/],
  ]) {
    const result = spawnSync(
      process.execPath,
      [script, "--kit", directory, "--candidate-sha256", ...args],
      {
        encoding: "utf8",
      }
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, expected)
  }
})
