import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  assertNewSdkVersion,
  stripSourceConditions,
  declarationDependencies,
  installKitFiles,
  readAuthoringKit,
  packedFilename,
  packageDistribution,
  stagePythonSdk,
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

test("the UI package emits identical declarations across file loading orders", (t) => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kit-ui-"))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const outputs = [1, 8].map((threads) => {
    const out = path.join(directory, String(threads))
    const build = spawnSync(
      "pnpm",
      ["--dir", "packages/plugin-ui", "run", "build", "--out-dir", out, "--silent"],
      {
        cwd: root,
        env: { ...process.env, UV_THREADPOOL_SIZE: String(threads) },
        encoding: "utf8",
      }
    )
    assert.equal(build.status, 0, build.stdout + build.stderr)
    return out
  })
  const declarations = (dir) => fs.globSync("**/*.d.{ts,cts}", { cwd: dir }).sort()
  const files = declarations(outputs[0])
  for (const name of ["index", "motion-tokens", "badge", "button", "tabs"]) {
    assert.ok(files.includes(`${name}.d.ts`) && files.includes(`${name}.d.cts`), name)
  }
  assert.deepEqual(declarations(outputs[1]), files)
  for (const file of files) {
    const [left, right] = outputs.map((dir) => fs.readFileSync(path.join(dir, file), "utf8"))
    assert.equal(left, right, file)
  }
})

test("the kit builder rejects unverified package outputs before writing a kit", (t) => {
  const script = fileURLToPath(new URL("./authoring-kit.mjs", import.meta.url))
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "kit-reuse-"))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  for (const prefix of [[], ["--"]]) {
    const build = spawnSync(
      process.execPath,
      [script, ...prefix, "--out", out, "--reuse-package-builds"],
      {
        encoding: "utf8",
      }
    )
    assert.notEqual(build.status, 0)
    assert.match(build.stderr, /Unknown option .--reuse-package-builds./)
    assert.deepEqual(fs.readdirSync(out), [])
  }
})

test("a rebuilt kit only inventories this build and preserves its output directory", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "kit-existing-"))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  const staged = fs.mkdtempSync(path.join(out, ".packages-"))
  fs.writeFileSync(path.join(out, "old-sdk.tgz"), "previous")
  fs.writeFileSync(path.join(out, ".gitignore"), "local")
  fs.writeFileSync(path.join(out, "sdk.tgz"), "stale")
  fs.writeFileSync(path.join(staged, "sdk.tgz"), "rebuilt")
  fs.writeFileSync(path.join(staged, ".gitignore"), "*")
  fs.mkdirSync(path.join(staged, "contract"))
  fs.writeFileSync(path.join(staged, "contract/catalog.json"), "{}")

  assert.deepEqual(installKitFiles(staged, out, { schema: 1, packages: [] }).files, {
    "contract/catalog.json": sha256("{}"),
    "sdk.tgz": sha256("rebuilt"),
  })
  assert.equal(fs.readFileSync(path.join(out, "contract/catalog.json"), "utf8"), "{}")
  assert.equal(fs.readFileSync(path.join(out, "sdk.tgz"), "utf8"), "rebuilt")
  assert.equal(fs.readFileSync(path.join(out, ".gitignore"), "utf8"), "local")
  assert.equal(fs.readFileSync(path.join(out, "old-sdk.tgz"), "utf8"), "previous")
})

test("packaging a JSON dependency is independent of the dependency store location", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kit-json-"))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sdk = path.join(tmp, "store", "fixture-data")
  fs.mkdirSync(sdk, { recursive: true })
  fs.writeFileSync(path.join(sdk, "value.json"), '{"value":42}')
  const hashes = []
  for (const [name, linked] of [
    ["local", false],
    ["linked", true],
  ]) {
    const root = path.join(tmp, name)
    const dep = path.join(root, "node_modules", "fixture-data")
    const owner = path.join(root, "packages", "example")
    const stage = path.join(root, ".stage")
    fs.mkdirSync(owner, { recursive: true })
    fs.mkdirSync(path.dirname(dep))
    if (linked) fs.symlinkSync(sdk, dep, "junction")
    else fs.cpSync(sdk, dep, { recursive: true })
    fs.writeFileSync(path.join(owner, "package.json"), '{"name":"example","version":"1.0.0"}')
    const index = path.join(owner, "index.js")
    fs.writeFileSync(index, 'import value from "fixture-data/value.json"; export default value')
    const kit = await packageDistribution({
      root,
      stage,
      outDir: root,
      name: "example",
      entries: { index },
    })
    const imported = await import(pathToFileURL(path.join(stage, "example/dist/index.js")).href)
    assert.equal(imported.default.value, 42)
    hashes.push(sha256(fs.readFileSync(path.join(root, kit.file))))
  }
  assert.equal(hashes[0], hashes[1])
})

test("Python wheel inputs exclude setuptools leftovers and uninventoried sources", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kit-python-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const output = path.join(root, ".stage")
  const sources = {}
  for (const file of [
    "pyproject.toml",
    "README.md",
    "src/cognia/sdk.py",
    "build/lib/cognia/deleted.py",
  ]) {
    const name = `plugin-sdk/python/${file}`
    const target = path.join(root, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, file)
    sources[name] = sha256(file)
  }
  fs.writeFileSync(path.join(root, "plugin-sdk/python/src/cognia/ignored.py"), "")
  const prepared = stagePythonSdk(root, output, sources)
  assert.deepEqual(fs.readdirSync(prepared).sort(), ["README.md", "pyproject.toml", "src"])
  assert.deepEqual(fs.readdirSync(path.join(prepared, "src/cognia")), ["sdk.py"])
  assert.equal(
    fs.readFileSync(path.join(prepared, "src/cognia/sdk.py"), "utf8"),
    "src/cognia/sdk.py"
  )
})

function stageKitUpdate(t) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "kit-update-"))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  const staged = fs.mkdtempSync(path.join(out, ".packages-"))
  fs.writeFileSync(path.join(out, "authoring-kit.json"), "previous manifest")
  fs.writeFileSync(path.join(out, "cognia-plugin.tgz"), "previous SDK")
  fs.writeFileSync(path.join(staged, "cognia-plugin.tgz"), "new SDK")
  fs.writeFileSync(path.join(staged, "cognia_plugin.whl"), "new wheel")
  fs.mkdirSync(path.join(staged, "contract"))
  fs.writeFileSync(path.join(staged, "contract/catalog.json"), "{}")
  return { staged, out }
}

test("kit digests use the same filename order regardless of the build locale", (t) => {
  const { staged, out } = stageKitUpdate(t)
  installKitFiles(staged, out, { schema: 1, packages: [] })
  const files = JSON.parse(fs.readFileSync(path.join(out, "authoring-kit.json"), "utf8")).files
  assert.deepEqual(Object.keys(files), [
    "cognia-plugin.tgz",
    "cognia_plugin.whl",
    "contract/catalog.json",
  ])
})

test("kit updates reject a linked output folder before replacing a package", (t) => {
  const { staged, out } = stageKitUpdate(t)
  const other = fs.mkdtempSync(path.join(out, "other-"))
  fs.symlinkSync(other, path.join(out, "contract"), "junction")
  assert.throws(() => installKitFiles(staged, out, { schema: 1, packages: [] }), /contract/)
  assert.deepEqual(fs.readdirSync(other), [])
  assert.equal(fs.readFileSync(path.join(out, "cognia-plugin.tgz"), "utf8"), "previous SDK")
})

test("a failed manifest replacement restores the previous kit and removes new files", (t) => {
  const { staged, out } = stageKitUpdate(t)
  const rename = fs.renameSync
  const manifest = path.join(out, "authoring-kit.json")
  t.mock.method(fs, "renameSync", (source, target) => {
    if (target === manifest && source === path.join(staged, "authoring-kit.json")) {
      throw new Error("manifest replacement failed")
    }
    rename(source, target)
  })
  assert.throws(
    () => installKitFiles(staged, out, { schema: 1, packages: [] }),
    /replacement failed/
  )
  assert.equal(fs.readFileSync(manifest, "utf8"), "previous manifest")
  assert.equal(fs.readFileSync(path.join(out, "cognia-plugin.tgz"), "utf8"), "previous SDK")
  assert.equal(fs.existsSync(path.join(out, "cognia_plugin.whl")), false)
  assert.equal(fs.existsSync(path.join(out, "contract/catalog.json")), false)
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
