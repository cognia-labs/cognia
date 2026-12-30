import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { archiveLayout, extractArchive } from "./archive-layout.mjs"

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-layout-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, "cognia-agent-x")
  fs.mkdirSync(path.join(source, "sidecar"), { recursive: true })
  fs.writeFileSync(path.join(source, "cognia-agent"), "host", { mode: 0o644 })
  fs.writeFileSync(path.join(source, "sidecar", "index.mjs"), "export {}\n")
  return { root, source }
}

test("an unpacked archive holds the layout, with its programs executable", async (t) => {
  const { root, source } = scratch(t)
  const { file, bytes } = await archiveLayout({
    source,
    outFile: path.join(root, "x.tar.gz"),
    executables: ["cognia-agent"],
  })
  assert.ok(bytes > 0)
  const unpacked = path.join(root, "unpacked")
  fs.mkdirSync(unpacked)
  extractArchive(file, unpacked)
  assert.deepEqual(fs.readdirSync(path.join(unpacked, "cognia-agent-x")).sort(), ["cognia-agent", "sidecar"])
  assert.equal(fs.readFileSync(path.join(unpacked, "cognia-agent-x/sidecar/index.mjs"), "utf8"), "export {}\n")
  if (process.platform !== "win32")
    assert.equal(fs.statSync(path.join(unpacked, "cognia-agent-x/cognia-agent")).mode & 0o111, 0o111)
})

test("a file that vanishes while it is archived fails the build", async (t) => {
  const { root, source } = scratch(t)
  // What a build step still cleaning up looks like: listed, then gone.
  const vanishing = path.join(source, "sidecar", "index.mjs")
  const lstat = fs.lstat
  t.after(() => {
    fs.lstat = lstat
    syncBuiltinESMExports()
  })
  fs.lstat = (file, ...rest) => {
    if (path.resolve(String(file)) !== vanishing) return lstat(file, ...rest)
    const error = Object.assign(new Error(`ENOENT: no such file, lstat '${file}'`), { code: "ENOENT" })
    return rest.at(-1)(error)
  }
  syncBuiltinESMExports()
  for (const name of ["x.zip", "x.tar.gz"]) {
    const outFile = path.join(root, name)
    await assert.rejects(archiveLayout({ source, outFile }), { code: "ENOENT" })
    assert.equal(fs.existsSync(outFile), false)
  }
})

test("unpacking a broken archive names it", (t) => {
  const { root } = scratch(t)
  const archive = path.join(root, "broken.tar.gz")
  fs.writeFileSync(archive, "not an archive")
  assert.throws(() => extractArchive(archive, root), /could not unpack broken\.tar\.gz/)
})
