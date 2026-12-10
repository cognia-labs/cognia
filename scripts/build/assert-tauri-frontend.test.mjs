import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { rejectTauriFrontend } from "./assert-tauri-frontend.mjs"

const script = path.resolve("scripts/build/assert-tauri-frontend.mjs")

/** The `<meta>` Next renders for `metadata.other` (React escapes the quotes). */
function page(identity) {
  const content = JSON.stringify(identity).replace(/"/g, "&quot;")
  return `<!DOCTYPE html><html><head><meta name="cognia-build" content="${content}"/></head></html>`
}

const WEB = { version: "0.1.0", commit: "a2ee28e43d", builtAt: null, variant: "web", e2e: false }

async function scratch(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "cognia-tauri-frontend-"))
  try {
    return await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("accepts the shared web export", async () => {
  await scratch(async (directory) => {
    await writeFile(path.join(directory, "index.html"), page(WEB))
    assert.equal(await rejectTauriFrontend(directory), null)
    const accepted = spawnSync(process.execPath, [script, directory], { encoding: "utf8" })
    assert.equal(accepted.status, 0, accepted.stderr)
    assert.match(accepted.stdout, /Tauri frontend accepted/)
  })
})

test("rejects a directory that does not exist", async () => {
  // The audit's case: a missing path printed "accepted".
  const missing = path.join(tmpdir(), "cognia-tauri-frontend-does-not-exist")
  assert.match(await rejectTauriFrontend(missing), /is not a directory/)
  const rejected = spawnSync(process.execPath, [script, missing], { encoding: "utf8" })
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /rejected the frontend/)
})

test("rejects anything that is not this build's shared web export", async () => {
  await scratch(async (directory) => {
    assert.match(await rejectTauriFrontend(directory), /no index\.html/)

    await writeFile(path.join(directory, "index.html"), "<html></html>")
    assert.match(await rejectTauriFrontend(directory), /names no build/)

    await writeFile(path.join(directory, "index.html"), page({ ...WEB, variant: "mobile" }))
    assert.match(await rejectTauriFrontend(directory), /"mobile" export/)

    await writeFile(path.join(directory, "index.html"), page({ ...WEB, e2e: true }))
    assert.match(await rejectTauriFrontend(directory), /E2E export/)

    await writeFile(path.join(directory, "index.html"), page({ ...WEB, sameOriginHost: true }))
    assert.match(await rejectTauriFrontend(directory), /Compose same-origin web export/)
  })
})

test("still rejects a profiling-marked export", async () => {
  await scratch(async (directory) => {
    await writeFile(path.join(directory, "index.html"), page(WEB))
    await writeFile(path.join(directory, ".cognia-profile.json"), '{"profile":"profiling"}\n')
    const rejected = spawnSync(process.execPath, [script, directory], { encoding: "utf8" })
    assert.notEqual(rejected.status, 0)
    assert.match(rejected.stderr, /profiling frontend/)
  })
})
