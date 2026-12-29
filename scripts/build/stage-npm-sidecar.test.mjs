import assert from "node:assert/strict"
import { fork, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  bundleSidecarEntries,
  stageCodeIndex,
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
  for (const name of ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/sdk", "better-sqlite3", "@ast-grep/cli"]) {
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

test("the bundled host starts without the repository's sources or node_modules", async (t) => {
  const outDir = scratch(t)
  await bundleSidecarEntries({ root, outDir, external: NPM_SIDECAR_EXTERNALS })
  const bridge = spawnSync(process.execPath, [path.join(outDir, "cognia-tool-bridge.mjs")], {
    encoding: "utf8",
    input: "",
    env: { PATH: process.env.PATH },
    timeout: 30_000,
  })
  // It got as far as asking for its session, so every import resolved.
  assert.match(bridge.stderr, /missing COGNIA_TOOLHOST_SOCKET/)
})

/** A packaged sidecar with the external packages npm would install beside it. */
async function stagedHost(t) {
  // Not under the repository: a module that still looks for the source must fail.
  const outDir = fs.realpathSync(scratch(t))
  await bundleSidecarEntries({ root, outDir, external: NPM_SIDECAR_EXTERNALS })
  await stageCodeIndex({ root, outDir, external: NPM_SIDECAR_EXTERNALS })
  fs.symlinkSync(path.join(root, "sidecar/node_modules"), path.join(outDir, "node_modules"), "junction")
  const repo = path.join(outDir, "repo")
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true })
  fs.writeFileSync(path.join(repo, "signal.ts"), "export function localCliSignal() { return 1 }\n")
  return { outDir, repo }
}

test("the staged index answers a search, written on a thread of its own", async (t) => {
  const { outDir, repo } = await stagedHost(t)
  const program = `
    const { holdIndex, searchCode, closeCodeSearchIndexes } = await import(process.argv[1])
    const result = await searchCode({ cwd: process.argv[2], query: "localCliSignal" })
    const hold = holdIndex(process.argv[2])
    const { writer, writerFallback } = hold.service.status()
    console.log(JSON.stringify({ hits: result.hits?.map((hit) => hit.file), reason: result.reason, writer, writerFallback }))
    hold.release()
    closeCodeSearchIndexes()
  `
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", program, path.join(outDir, "code-index/index.mjs"), repo],
    { encoding: "utf8", env: { PATH: process.env.PATH }, timeout: 30_000 }
  )
  assert.equal(child.stderr, "")
  assert.deepEqual(JSON.parse(child.stdout), { hits: ["signal.ts"], writer: "worker" })
})

test("the bundled host searches code, with its writer on a thread of its own", async (t) => {
  const { outDir, repo } = await stagedHost(t)
  // Reports the writer thread's own handshake: a worker that loaded the wrong
  // file starts and exits too, and the host then quietly writes by itself.
  const preload = path.join(outDir, "observe.mjs")
  fs.writeFileSync(
    preload,
    `process.on("worker", (worker) => worker.on("message", (reply) => {
      if (reply?.type === "ready") process.stderr.write("writer ready\\n")
    }))`
  )
  const host = spawn(process.execPath, ["--import", preload, path.join(outDir, "agent-host.mjs")], {
    env: { PATH: process.env.PATH, HOME: outDir },
    stdio: ["pipe", "pipe", "pipe"],
  })
  t.after(() => host.kill())
  let stdout = ""
  let stderr = ""
  host.stderr.on("data", (chunk) => (stderr += chunk))
  const frame = (match) =>
    new Promise((resolve, reject) => {
      const look = () => {
        for (const line of stdout.split("\n")) {
          if (!line.startsWith("{")) continue
          let parsed
          try {
            parsed = JSON.parse(line)
          } catch {
            continue
          }
          if (match(parsed)) return resolve(parsed)
        }
      }
      host.stdout.on("data", (chunk) => {
        stdout += chunk
        look()
      })
      host.once("exit", (code) => reject(new Error(`the host ended with ${code}: ${stderr}`)))
      look()
    })
  await frame((event) => event.type === "ready")
  host.stdin.write(
    `${JSON.stringify({
      type: "feature_call",
      requestId: "search",
      operation: "code-graph-search",
      credentials: {},
      codeGraphSearch: { cwd: repo, query: "localCliSignal" },
    })}\n`
  )
  const answer = await frame((event) => event.requestId === "search")
  assert.deepEqual(answer.result?.hits?.map((hit) => hit.file), ["signal.ts"], JSON.stringify(answer))
  assert.match(stderr, /writer ready/)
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
