import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { NATIVE_AGENT_BRIDGES, stageNativeAgentBridges } from "./stage-native-agent-bridges.mjs"

test("native bridge implementations are owned by integration packages", () => {
  for (const [id, spec] of Object.entries(NATIVE_AGENT_BRIDGES)) {
    assert.match(spec.source, /^packages\/agent-[^/]+\/src\//, `${id} must not point into a Host source tree`)
  }
})

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-agent-stage-test-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [id, spec] of Object.entries(NATIVE_AGENT_BRIDGES)) {
    const file = path.join(root, spec.source)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, id === "codebuff"
      ? `if(process.argv[2]==="${spec.args[0]}"){globalThis.__bridgeReady=true; import("@codebuff/sdk").then(s=>console.log(s.ready))}`
      : `if(process.argv[2]==="${spec.args[0]}")console.log("${id}")`)
  }
  const declaration = path.join(root, "packages/agent-codebuff/package.json")
  fs.writeFileSync(declaration, JSON.stringify({ dependencies: { "@codebuff/sdk": "0.10.7" } }))
  const sdk = path.join(root, "packages/agent-codebuff/node_modules/@codebuff/sdk")
  fs.mkdirSync(path.join(sdk, "dist/wasm"), { recursive: true })
  fs.writeFileSync(path.join(sdk, "package.json"), JSON.stringify({
    name: "@codebuff/sdk", version: "0.10.7", exports: { ".": { import: "./dist/index.mjs" } },
    dependencies: { "web-tree-sitter": "0.25.6" },
  }))
  fs.writeFileSync(path.join(sdk, "dist/index.mjs"), 'import fs from "node:fs"; export const ready=globalThis.__bridgeReady && fs.readFileSync(new URL("./wasm/asset.wasm",import.meta.url),"utf8")')
  fs.writeFileSync(path.join(sdk, "dist/wasm/asset.wasm"), "owned-asset")
  fs.writeFileSync(path.join(sdk, "dist/index.mjs.map"), "dev-only")
  fs.writeFileSync(path.join(sdk, "dist/index.d.ts"), "dev-only")
  const parser = path.resolve(sdk, "../../web-tree-sitter")
  fs.mkdirSync(parser)
  for (const file of ["tree-sitter.js", "tree-sitter.cjs", "tree-sitter.wasm", "LICENSE", "package.json"])
    fs.writeFileSync(path.join(parser, file), "{}")
  for (const platform of ["arm64-darwin", "x64-linux", "arm64-linux", "x64-darwin"]) {
    const dir = path.join(sdk, "dist/vendor/ripgrep", platform)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "rg"), platform)
  }
  const sidecarOutDir = path.join(root, "output/sidecar")
  return { root, sidecarOutDir, sdk, declaration }
}

test("the checked-in pins describe this tree's bridges", (t) => {
  const root = path.resolve(import.meta.dirname, "../../..")
  const sidecarOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "native-agent-pins-test-"))
  t.after(() => fs.rmSync(sidecarOutDir, { recursive: true, force: true }))
  // Every build stops on a mismatch, so an edited bridge source needs its reviewed
  // `node scripts/build/build-native-agent-bridges.mjs --pin` in the same change.
  assert.doesNotThrow(() => stageNativeAgentBridges({ root, sidecarOutDir }))
})

test("the CLI syntax target preserves the pinned native bridge class-field semantics", (t) => {
  const args = fixture(t)
  const configFile = path.join(args.root, "cli/tsconfig.json")
  const source = path.join(args.root, NATIVE_AGENT_BRIDGES["hermes-probe"].source)
  fs.writeFileSync(source, `class ProbeError extends Error {
    constructor(readonly code: string) { super(code) }
  }
  console.log(new ProbeError("owned-error").code)
  `)
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.writeFileSync(configFile, JSON.stringify({ compilerOptions: { target: "ES2018" } }))
  const pinned = stageNativeAgentBridges({ ...args, pin: true })
  const current = ts.readConfigFile(
    fileURLToPath(new URL("../../../cli/tsconfig.json", import.meta.url)),
    ts.sys.readFile
  )
  assert.equal(current.error, undefined)
  const { target, useDefineForClassFields } = current.config.compilerOptions
  fs.writeFileSync(configFile, JSON.stringify({ compilerOptions: { target, useDefineForClassFields } }))
  const ordinary = stageNativeAgentBridges(args)
  assert.deepEqual(ordinary.manifest, pinned.manifest)
  const executed = spawnSync(process.execPath, [path.join(ordinary.dir, "hermes-probe.cjs")], {
    encoding: "utf8",
  })
  assert.equal(executed.status, 0, executed.stderr)
  assert.equal(executed.stdout.trim(), "owned-error")
})

test("stages an isolated lazy SDK closure including assets and reproducible pins", (t) => {
  const args = fixture(t)
  const staged = stageNativeAgentBridges({ ...args, pin: true })
  assert.equal(staged.manifest.sdk.version, "0.10.7")
  assert.ok(staged.manifest.dependencyFiles["node_modules/@codebuff/sdk/dist/wasm/asset.wasm"])
  assert.ok(staged.manifest.sources[NATIVE_AGENT_BRIDGES.codebuff.source])
  const executed = spawnSync(process.execPath, [path.join(staged.dir, "codebuff.cjs"), "--cognia-codebuff-bridge"], { cwd: os.tmpdir(), encoding: "utf8", env: {} })
  assert.equal(executed.status, 0, executed.stderr)
  assert.equal(executed.stdout.trim(), "owned-asset")
  const ordinary = stageNativeAgentBridges(args)
  assert.deepEqual(ordinary.manifest, staged.manifest)
})
test("ships only the selected search helper and runtime files with portable pins", (t) => {
  const args = fixture(t)
  const linux = stageNativeAgentBridges({ ...args, pin: true, platform: "linux", arch: "x64" })
  assert.deepEqual(linux.files.filter((f) => f.includes("ripgrep")), ["node_modules/@codebuff/sdk/dist/vendor/ripgrep/x64-linux/rg"])
  assert.ok(!linux.files.some((file) => /\.(map|d\.ts)$/.test(file)))
  const darwin = stageNativeAgentBridges({ ...args, platform: "darwin", arch: "arm64" })
  assert.deepEqual(darwin.manifest, linux.manifest)
  assert.deepEqual(darwin.files.filter((f) => f.includes("ripgrep")), ["node_modules/@codebuff/sdk/dist/vendor/ripgrep/arm64-darwin/rg"])
  fs.writeFileSync(path.join(args.sdk, "dist/vendor/ripgrep/arm64-darwin/rg"), "tampered")
  assert.throws(() => stageNativeAgentBridges({ ...args, platform: "darwin", arch: "arm64" }), /dependency inventory/)
})
test("signs verified release helpers before embedding their final digest, leaving portable pins unchanged", (t) => {
  const args = { ...fixture(t), platform: "darwin", arch: "arm64" }
  const pinned = stageNativeAgentBridges({ ...args, pin: true })
  const signed = stageNativeAgentBridges({ ...args, signHelper: (file) => fs.appendFileSync(file, "signed") })
  assert.notDeepEqual(signed.manifest.platformFiles["arm64-darwin"], pinned.manifest.platformFiles["arm64-darwin"])
  assert.deepEqual(signed.manifest.platformFiles["x64-darwin"], pinned.manifest.platformFiles["x64-darwin"])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(args.root, "sidecar/native-agents/pins.json"))), pinned.manifest)
  for (const file of ["pins.json", "integrity.json"])
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(signed.dir, file))), signed.manifest)
  fs.writeFileSync(path.join(args.sdk, "dist/vendor/ripgrep/arm64-darwin/rg"), "changed")
  assert.throws(() => stageNativeAgentBridges({ ...args, signHelper: () => assert.fail("signed unverified bytes") }), /dependency inventory/)
})
test("leaves the SDK out of a host whose platform cannot run Codebuff", (t) => {
  const args = fixture(t)
  stageNativeAgentBridges({ ...args, pin: true, platform: "darwin", arch: "arm64" })
  const pins = () => fs.readFileSync(path.join(args.root, "sidecar/native-agents/pins.json"), "utf8")
  const portable = pins()
  const windows = stageNativeAgentBridges({ ...args, platform: "win32", arch: "x64", omitUnusable: true })
  assert.deepEqual(windows.manifest.dependencyFiles, {})
  assert.deepEqual(windows.files, Object.values(windows.manifest.bridges).map(({ file }) => file).sort())
  assert.equal(fs.existsSync(path.join(windows.dir, "node_modules")), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(windows.dir, "pins.json"), "utf8")), windows.manifest)
  assert.equal(pins(), portable)
  // Any other host embeds the checked-in pins and must match them.
  assert.ok(Object.keys(stageNativeAgentBridges({ ...args, platform: "win32", arch: "x64" }).manifest.dependencyFiles).length)
  assert.ok(Object.keys(stageNativeAgentBridges({ ...args, platform: "darwin", arch: "arm64", omitUnusable: true }).manifest.dependencyFiles).length)
})
test("does not let another bridge reach SDK files outside its verification scope", (t) => {
  const args = fixture(t)
  fs.appendFileSync(path.join(args.root, NATIVE_AGENT_BRIDGES["hermes-probe"].source), '\nimport("@codebuff/sdk")')
  assert.throws(() => stageNativeAgentBridges({ ...args, pin: true }), /unverified external dependency/)
})
test("ordinary staging refuses absent pins and source drift without replacing output", (t) => {
  const args = fixture(t)
  assert.throws(() => stageNativeAgentBridges(args), /pins missing/)
  const staged = stageNativeAgentBridges({ ...args, pin: true })
  const prior = fs.readFileSync(path.join(staged.dir, "codebuff.cjs"), "utf8")
  fs.appendFileSync(path.join(args.root, NATIVE_AGENT_BRIDGES.codebuff.source), '\nconsole.log("changed")')
  assert.throws(() => stageNativeAgentBridges(args), /differs from embedded pins/)
  assert.equal(fs.readFileSync(path.join(staged.dir, "codebuff.cjs"), "utf8"), prior)
})

test("unrelated workspace lockfile changes preserve verified bridge integrity", (t) => {
  const args = fixture(t)
  const lockfile = path.join(args.root, "pnpm-lock.yaml")
  const unrelatedDependency = (version) =>
    `lockfileVersion: '9.0'\nimporters:\n  docs:\n    dependencies:\n      unrelated-package:\n        specifier: ${version}\n        version: ${version}\n`
  fs.writeFileSync(lockfile, unrelatedDependency("1.0.0"))
  const staged = stageNativeAgentBridges({ ...args, pin: true })
  fs.writeFileSync(lockfile, unrelatedDependency("2.0.0"))
  const ordinary = stageNativeAgentBridges(args)
  assert.deepEqual(ordinary.manifest, staged.manifest)
  assert.equal(ordinary.manifest.sdk.version, "0.10.7")
  assert.ok(ordinary.manifest.dependencyFiles["node_modules/@codebuff/sdk/package.json"])
})
test("ordinary staging refuses changed SDK files and a non-pinned installed version", (t) => {
  const args = fixture(t)
  stageNativeAgentBridges({ ...args, pin: true })
  fs.writeFileSync(path.join(args.sdk, "dist/wasm/asset.wasm"), "changed")
  assert.throws(() => stageNativeAgentBridges(args), /dependency inventory/)
  fs.writeFileSync(path.join(args.sdk, "package.json"), JSON.stringify({ name: "@codebuff/sdk", version: "0.10.8" }))
  assert.throws(() => stageNativeAgentBridges({ ...args, pin: true }), /expected installed @codebuff\/sdk@0.10.7/)
})
test("the installed SDK must be the one the integration package declares", (t) => {
  const { declaration, ...args } = fixture(t)
  fs.writeFileSync(declaration, JSON.stringify({ dependencies: { "@codebuff/sdk": "0.11.0" } }))
  assert.throws(() => stageNativeAgentBridges({ ...args, pin: true }), /expected installed @codebuff\/sdk@0.11.0, found 0.10.7/)
  const installed = JSON.parse(fs.readFileSync(path.join(args.sdk, "package.json"), "utf8"))
  fs.writeFileSync(path.join(args.sdk, "package.json"), JSON.stringify({ ...installed, version: "0.11.0" }))
  assert.equal(stageNativeAgentBridges({ ...args, pin: true }).manifest.sdk.version, "0.11.0")
  fs.rmSync(args.sdk, { recursive: true })
  assert.throws(() => stageNativeAgentBridges(args), /missing installed @codebuff\/sdk@0.11.0/)
})
test("refuses redirected entry sources and destination folders", (t) => {
  const args = fixture(t)
  const source = path.join(args.root, NATIVE_AGENT_BRIDGES.codebuff.source)
  fs.renameSync(source, source + ".original")
  fs.symlinkSync(source + ".original", source)
  assert.throws(() => stageNativeAgentBridges({ ...args, pin: true }), /source path escapes/)
  fs.unlinkSync(source)
  fs.renameSync(source + ".original", source)
  fs.mkdirSync(args.sidecarOutDir, { recursive: true })
  fs.symlinkSync(args.sdk, path.join(args.sidecarOutDir, "native-agents"), "dir")
  assert.throws(() => stageNativeAgentBridges({ ...args, pin: true }), /destination is a symlink/)
})


test("unchanged staging preserves watched files but repairs extra or tampered output", (t) => {
  const args = fixture(t)
  const staged = stageNativeAgentBridges({ ...args, pin: true })
  const entry = path.join(staged.dir, "codebuff.cjs")
  const before = fs.statSync(entry)
  const pins = path.join(args.root, "sidecar/native-agents/pins.json")
  const pinsBefore = fs.statSync(pins)
  stageNativeAgentBridges(args)
  assert.equal(fs.statSync(entry).ino, before.ino)
  assert.equal(fs.statSync(entry).mtimeMs, before.mtimeMs)
  assert.equal(fs.statSync(pins).mtimeMs, pinsBefore.mtimeMs)
  fs.writeFileSync(path.join(staged.dir, "unexpected.js"), "untrusted")
  fs.writeFileSync(entry, "tampered")
  stageNativeAgentBridges(args)
  assert.equal(fs.existsSync(path.join(staged.dir, "unexpected.js")), false)
  assert.match(fs.readFileSync(entry, "utf8"), /__bridgeReady/)
})
