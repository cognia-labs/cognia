import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { CODE_INDEX_PACKAGE, bundleSidecarEntries, stageCodeIndex } from "./bundle-sidecar.mjs"

const root = path.resolve(import.meta.dirname, "../../..")
const HOST_PACKAGES = ["@anthropic-ai/claude-agent-sdk", "node-pty", "pdfjs-dist"]
const GRAMMARS = ["python", "rust", "tsx", "typescript"].map((key) => `tree-sitter-${key}.wasm`)

/** The two ways a package carries the index: what stays an import, and what is staged. */
const LAYOUTS = [
  {
    name: "compiled into the host",
    external: [...HOST_PACKAGES, "web-tree-sitter"],
    staged: ["grammars", "index.mjs", "worker.mjs"],
  },
  {
    name: "installed beside the host",
    external: [...HOST_PACKAGES, CODE_INDEX_PACKAGE],
    staged: ["index.mjs"],
  },
]

/** A packaged sidecar with the packages it imports, and no others, beside it. */
async function stagedHost(t, external) {
  // Not under the repository: a module that still looks for the source must fail.
  const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bundle-sidecar-")))
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }))
  await Promise.all([
    bundleSidecarEntries({ root, outDir, external }),
    stageCodeIndex({ root, outDir, external }),
  ])
  for (const name of external) {
    const link = path.join(outDir, "node_modules", name)
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(path.join(root, "sidecar/node_modules", name), link, "junction")
  }
  const repo = path.join(outDir, "repo")
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true })
  fs.writeFileSync(path.join(repo, "signal.ts"), "export function localCliSignal() { return 1 }\n")
  return { outDir, repo }
}

for (const { name, external, staged } of LAYOUTS) {
  test(`the index ${name} answers a search, on a thread of its own`, async (t) => {
    const { outDir, repo } = await stagedHost(t, external)
    const files = fs.readdirSync(path.join(outDir, "code-index"))
    assert.deepEqual(files.filter((file) => !file.startsWith("chunk-")).sort(), staged)
    if (staged.includes("grammars")) {
      assert.deepEqual(fs.readdirSync(path.join(outDir, "code-index/grammars")).sort(), GRAMMARS)
    }
    const program = `
      const { holdIndex, searchCode, closeCodeSearchIndexes } = await import(process.argv[1])
      const result = await searchCode({ cwd: process.argv[2], query: "localCliSignal" })
      const hold = holdIndex(process.argv[2])
      const { sharesThread } = await hold.service.status()
      console.log(JSON.stringify({ hits: result.hits?.map((hit) => hit.file), reason: result.reason, sharesThread }))
      hold.release()
      closeCodeSearchIndexes()
    `
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", program, path.join(outDir, "code-index/index.mjs"), repo],
      { encoding: "utf8", env: { PATH: process.env.PATH }, timeout: 30_000 }
    )
    assert.equal(child.stderr, "")
    assert.deepEqual(JSON.parse(child.stdout), { hits: ["signal.ts"] })
  })

  test(`the host searches code with the index ${name}, on a thread of its own`, async (t) => {
    const { outDir, repo } = await stagedHost(t, external)
    // Reports the index thread's own handshake: a worker that loaded the wrong
    // file starts and exits too, and the index then runs in the host's own thread.
    const preload = path.join(outDir, "observe.mjs")
    fs.writeFileSync(
      preload,
      `process.on("worker", (worker) => worker.on("message", (reply) => {
        if (reply?.type === "ready") process.stderr.write("index ready\\n")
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
    assert.match(stderr, /index ready/)
  })
}
