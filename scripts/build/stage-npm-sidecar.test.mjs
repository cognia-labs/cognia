import assert from "node:assert/strict"
import { fork, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  bundleSidecarEntries,
  stageSandboxChild,
  stageWebcloneRunner,
} from "./lib/bundle-sidecar.mjs"
import { pruneSidecarResidue } from "./lib/prune-sidecar-residue.mjs"
import {
  NPM_SIDECAR_EXTERNALS,
  NPM_SIDECAR_PACKAGES,
  stageNpmSidecar,
  undeclaredSidecarPackages,
} from "./stage-npm-sidecar.mjs"

const root = path.resolve(import.meta.dirname, "../..")
const manifest = JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8"))
const sidecar = JSON.parse(fs.readFileSync(path.join(root, "sidecar/package.json"), "utf8"))

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-npm-sidecar-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("the package installs what its sidecar imports, in the sidecar's own versions", () => {
  assert.deepEqual(undeclaredSidecarPackages(manifest), [])
  assert.deepEqual(undeclaredSidecarPackages({ dependencies: {} }), NPM_SIDECAR_PACKAGES)
  for (const name of [
    "@anthropic-ai/claude-agent-sdk",
    "@anthropic-ai/sdk",
    "@ast-grep/cli",
    "@cognia/code-index",
  ]) {
    const range = (pkg) => pkg.dependencies?.[name] ?? pkg.optionalDependencies?.[name]
    assert.equal(range(manifest), range(sidecar), name)
  }
})

test("packing puts the host in and takes it out again", () => {
  assert.equal(manifest.scripts.prepack, "node ../scripts/build/stage-npm-sidecar.mjs")
  assert.equal(manifest.scripts.postpack, "node ../scripts/build/stage-npm-sidecar.mjs --clean")
})

test("refuses a manifest or an output that cannot make a working package", async (t) => {
  const outDir = scratch(t)
  await assert.rejects(
    stageNpmSidecar({ root, outDir, manifest: { dependencies: {} } }),
    /does not declare @anthropic-ai\/claude-agent-sdk/
  )
  await assert.rejects(stageNpmSidecar({ root, outDir, manifest }), /has no CLI bundle, run pnpm cli:build/)
})

test("the bundled host starts with the packages it declares and without the repository's sources", async (t) => {
  const outDir = scratch(t)
  await bundleSidecarEntries({ root, outDir, external: NPM_SIDECAR_EXTERNALS })
  for (const name of NPM_SIDECAR_PACKAGES) {
    const link = path.join(outDir, "node_modules", name)
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(path.join(root, "sidecar/node_modules", name), link, "junction")
  }
  const bridge = spawnSync(process.execPath, [path.join(outDir, "cognia-tool-bridge.mjs")], {
    encoding: "utf8",
    input: "",
    env: { PATH: process.env.PATH },
    timeout: 30_000,
  })
  // It got as far as asking for its session, so every import resolved.
  assert.match(bridge.stderr, /missing COGNIA_TOOLHOST_SOCKET/)
})

test("the programs the host starts as children run on their own", async (t) => {
  const outDir = scratch(t)
  await stageSandboxChild({ root, outDir })
  await stageWebcloneRunner({ root, outDir })

  const child = fork(path.join(outDir, "sandbox-child.mjs"), [], {
    env: { PATH: process.env.PATH, COGNIA_CODE_SANDBOX_CHILD: "1" },
    timeout: 30_000,
  })
  t.after(() => child.kill())
  const message = await new Promise((resolve, reject) => {
    child.once("message", resolve)
    child.once("exit", (code) => reject(new Error(`the run_code child ended with ${code}`)))
  })
  assert.deepEqual(message, { kind: "ready" })

  const runner = spawnSync(process.execPath, [path.join(outDir, "webclone/dist/runner.js"), "-"], {
    encoding: "utf8",
    input: JSON.stringify({ mode: "none" }),
    env: { PATH: process.env.PATH },
    timeout: 30_000,
  })
  assert.deepEqual(JSON.parse(runner.stdout), {
    ok: false,
    error: { name: "Error", message: "Invalid job.mode: none" },
  })
})

test("cleaning removes the packed host but keeps what every build stages", (t) => {
  const outDir = scratch(t)
  for (const file of ["claude-host.mjs", "sandbox-child.mjs", "webclone/dist/runner.js", "pi-extension/x.ts"]) {
    fs.mkdirSync(path.dirname(path.join(outDir, "sidecar", file)), { recursive: true })
    fs.writeFileSync(path.join(outDir, "sidecar", file), "x")
  }
  pruneSidecarResidue({ outDir })
  assert.deepEqual(fs.readdirSync(path.join(outDir, "sidecar")), ["pi-extension"])
})
