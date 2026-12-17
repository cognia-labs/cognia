import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { buildFootprint } from "./build-footprint.mjs"

function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "build-footprint-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (name, data) => {
    const file = path.join(root, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data))
    return file
  }
  return { root, write }
}

test("accounts for Cargo hard links within and across profiles and reports incremental components", (t) => {
  const { root, write } = fixture(t)
  const executable = write("target/debug/deps/app-hash", "1234")
  fs.linkSync(executable, path.join(root, "target/debug/app"))
  write("target/debug/incremental/core/session/dep-graph.bin", "123")
  write("target/debug/incremental/core/session/query-cache.bin", "12")
  write("target/dev-full/incremental/core/session/work-products.bin", "x")
  fs.linkSync(executable, path.join(root, "target/dev-full/app"))
  write("target/x86_64-pc-windows-msvc/release/app.exe", "zz")
  const { cargo, total } = buildFootprint(root)
  assert.equal(total.bytes, 20)
  assert.equal(total.uniqueBytes, 12)
  assert.equal(cargo.profiles.debug.total.uniqueBytes, 9)
  assert.equal(cargo.profiles.debug.incremental.depGraph.bytes, 3)
  assert.equal(cargo.profiles.debug.incremental.queryCache.bytes, 2)
  assert.equal(cargo.profiles["dev-full"].total.uniqueBytes, 5)
  assert.equal(cargo.profiles["dev-full"].incremental.workProducts.bytes, 1)
  assert.equal(cargo.profiles["x86_64-pc-windows-msvc/release"].total.bytes, 2)
})

test("attributes repeated Cargo flags to distinct artifacts and linked sessions without exposing paths", (t) => {
  const { root, write } = fixture(t)
  const plain = "0123456789abcdef"
  const nested = "1123456789abcdef"
  const profile = "target/debug"
  const flags = ["--cfg", "tokio_unstable"]
  const json = (hash) => `.fingerprint/toy-${hash}/lib-toy.json`
  const session = (name) => `${profile}/incremental/toy-unit/s-${name}`
  const rootDep = write(
    `${profile}/deps/toy-${plain}.d`,
    `# env-dep:CARGO_MANIFEST_DIR=${root}/crates/toy\n`
  )
  write(`${profile}/${json(plain)}`, { rustflags: [...flags, "--cfg", "other"] })
  const files = [
    write(`${profile}/${json(nested)}`, {
      rustflags: [...flags, "--cfg=tokio_unstable", "PRIVATE"],
    }),
    write(
      `${profile}/deps/toy-${nested}.d`,
      `# env-dep:CARGO_MANIFEST_DIR=${root}/.cache/PRIVATE/crates/toy\n`
    ),
    write(`${profile}/deps/libtoy-${nested}.rmeta`, "ab"),
    write(`${profile}/build/toy-${nested}/out/file`, "xyz"),
  ]
  const graph = write(`${session("new")}/dep-graph.bin`, "12345")
  fs.linkSync(files[2], path.join(root, session("new"), "metadata.rmeta"))
  write(`${session("old")}/dep-graph.bin`, "ignore")
  fs.linkSync(rootDep, path.join(root, session("old"), "metadata.rmeta"))
  write(`target/aarch64-apple-darwin/debug/${json(nested)}`, { rustflags: flags })
  write(`target/aarch64-apple-darwin/debug/deps/libtoy-${nested}.rmeta`, "ignored")
  write(`${profile}/.fingerprint/torn-2222222222222222/lib-torn.json`, "{")
  const normal = buildFootprint(root)
  assert.equal(normal.cargo.profiles.debug.variants, undefined)
  const report = buildFootprint(root, { cargoVariants: true })
  assert.deepEqual(report.total, normal.total)
  assert.ok(!JSON.stringify(report).includes("PRIVATE"))
  const { variants } = report.cargo.profiles.debug
  assert.equal(variants.fingerprints, 2)
  assert.equal(variants.distinctRustflagSets, 2)
  assert.equal(variants.unreadableMetadata, 1)
  assert.equal(variants.repeatedTokioUnstable, 1)
  assert.deepEqual(variants.manifestOrigins, { checkout: 1, nested: 1, external: 0 })
  const allocated = (name) => fs.statSync(name).blocks * 512
  assert.equal(
    variants.directAllocatedBytes,
    files.reduce((sum, f) => sum + allocated(f), 0)
  )
  assert.equal(variants.incrementalAllocatedBytes, allocated(graph))
  assert.equal(variants.linkedSessions, 1)
  assert.equal(report.cargo.profiles["aarch64-apple-darwin/debug"].variants.directAllocatedBytes, 0)
})

test("skips oversized metadata and never attributes a mixed Cargo session to repeated flags", (t) => {
  const { root, write } = fixture(t)
  const cfg = ["--cfg", "tokio_unstable"]
  const dir = "target/debug"
  const session = `${dir}/incremental/toy-a/s-1`
  write(`${session}/dep-graph.bin`, "mixed")
  write(`${dir}/deps/toy-abcdeffe12345678.d`, "x".repeat(1048577))
  for (const id of ["a", "b"]) {
    const hash = id.repeat(16)
    write(`${dir}/.fingerprint/toy-${hash}/lib-toy.json`, {
      rustflags: id === "a" ? cfg : [...cfg, ...cfg],
    })
    const file = write(`${dir}/deps/toy-${hash}.o`, id)
    fs.linkSync(file, path.join(root, session, `${id}.o`))
  }
  const { variants } = buildFootprint(root, { cargoVariants: true }).cargo.profiles.debug
  assert.equal(variants.fingerprints, 2)
  assert.equal(variants.distinctRustflagSets, 2)
  assert.equal(variants.unreadableMetadata, 1)
  assert.equal(variants.repeatedTokioUnstable, 1)
  assert.equal(variants.linkedSessions, 0)
  assert.equal(variants.incrementalAllocatedBytes, 0)
})

test("CLI enforces an explicit Cargo allocation budget only and always emits the census on excess", (t) => {
  const { root, write } = fixture(t)
  const script = fileURLToPath(new URL("./build-footprint.mjs", import.meta.url))
  const run = (...args) =>
    spawnSync(process.execPath, [script, "--root", root, ...args], { encoding: "utf8" })
  write(".next/dev/server/index.js", "outside cargo")
  assert.equal(run("--cargo-max-mib", "0").status, 0)
  const contents = "x".repeat(768 * 1024)
  const file = write("target/debug/deps/output", contents)
  fs.linkSync(file, path.join(root, "target/debug/output"))
  assert.equal(run().status, 0)
  const excess = run("--cargo-max-mib", "0", "--cargo-variants")
  assert.equal(excess.status, 1)
  assert.equal(JSON.parse(excess.stdout).cargo.budget.exceeded, true)
  assert.equal(JSON.parse(excess.stdout).cargo.profiles.debug.variants.fingerprints, 0)
  assert.equal(run("--cargo-max-mib", "1").status, 0)
  for (const value of ["no", "1.2", "9007199254740991"]) {
    assert.notEqual(run("--cargo-max-mib", value).status, 0)
  }
  assert.equal(fs.readFileSync(file, "utf8"), contents)
})

test("separates dev assets, caches, interrupted packs and mobile lock evidence", (t) => {
  const { root, write } = fixture(t)
  write(".next/dev/server/app.js", "body")
  write(".next/dev/static/client.js.map", "123456")
  write(".next/dev/cache/turbopack/db", "abc")
  write(".next/cache/webpack/client-production/index.pack.gz", "x")
  write(".next-mobile-dev/dev/cache/webpack/client-development/0.pack.gz_", "abcd")
  write(".next-mobile-dev/dev/cache/webpack/client-development/index.pack.gz", "x")
  write(".next-mobile-dev/dev/cache/webpack/server-development/index.pack.gz_", "abc")
  write(".next-mobile-dev/dev/lock", "no owner implied")
  const { next } = buildFootprint(root)
  assert.equal(next.web.javaScript.bytes, 4)
  assert.equal(next.web.sourceMaps.bytes, 6)
  assert.equal(next.web.server.bytes, 4)
  assert.equal(next.web.static.bytes, 6)
  assert.equal(next.web.turbopack.bytes, 3)
  assert.equal(next.web.webpackIndexes, 1)
  assert.equal(next.web.temporaryPacks.files, 0)
  assert.equal(next.mobile.devLockFile, true)
  const mobile = next.mobile.webpackDirectories
  assert.equal(mobile["dev/cache/webpack/client-development"].hasIndex, true)
  assert.equal(mobile["dev/cache/webpack/server-development"].hasIndex, false)
  assert.equal(mobile["dev/cache/webpack/server-development"].temporaryPacks.bytes, 3)
  assert.equal(next.mobile.temporaryPacks.bytes, 7)
  assert.equal(next.mobile.temporaryPacks.files, 2)
})

test("protects pins, current symlink, receipt and readers without pruning or leaking private records", (t) => {
  const { root, write } = fixture(t)
  const [pinned, current, receipt, leased, old] = ["a", "b", "c", "d", "e"].map((letter) =>
    letter.repeat(64)
  )
  const releases = ".cache/plugin-artifact-releases"
  const sets = ".cache/plugin-artifact-sets"
  const access = ".cache/plugin-artifact-access"
  write("integrations/cognia-plugins.json", {
    archive: { sha256: pinned },
    set: { manifestSha256: pinned },
  })
  for (const id of [pinned, current, old]) write(`${releases}/${id}/plugin-artifacts/file`, "xx")
  fs.symlinkSync(
    path.join(root, releases, current, "plugin-artifacts"),
    path.join(root, releases, "current"),
    "junction"
  )
  for (const id of [pinned, receipt, leased, old]) write(`${sets}/${id}/file`, "x")
  write(`${access}/receipt.json`, { artifactSha256: receipt })
  write(`${access}/reader-test.json`, {
    artifactSha256: leased,
    pid: process.pid,
    token: "PRIVATE",
  })
  const debug = ".cache/tauri-agent-debug"
  write(`${debug}/session.json`, "PRIVATE")
  write(`${debug}/2026-12-10T06-10-06-000Z/tauri-dev.log`, "PRIVATE")
  write(`${debug}/2026-12-10T06-10-06-000Z/home/PRIVATE`, "abc")
  const report = buildFootprint(root)
  assert.equal(report.plugins.total.uniqueBytes, 10)
  assert.equal(report.plugins.current, current)
  assert.deepEqual(report.plugins.releases[pinned].references, ["pin"])
  assert.deepEqual(report.plugins.releases[current].references, ["current"])
  assert.deepEqual(report.plugins.sets[receipt].references, ["receipt"])
  assert.deepEqual(report.plugins.sets[leased].references, ["reader"])
  assert.equal(report.plugins.readers[0].status, "observed")
  assert.equal(report.plugins.reviewBytes, 3)
  assert.equal(report.debug.logs.bytes, 7)
  assert.equal(report.debug.sandboxes.bytes, 3)
  assert.equal(report.debug.sessionFile, true)
  assert.ok(!JSON.stringify(report).includes("PRIVATE"))
  fs.linkSync(path.join(root, sets, pinned, "file"), path.join(root, sets, old, "shared"))
  assert.equal(buildFootprint(root).plugins.reviewBytes, 3)
  const broken = write(`${access}/reader-broken.json`, "{")
  const partial = buildFootprint(root)
  assert.equal(partial.plugins.reviewBytes, null)
  assert.equal(fs.readFileSync(broken, "utf8"), "{")
})

test("CLI emits a read-only JSON snapshot and never follows a linked cache root", (t) => {
  const { root, write } = fixture(t)
  const outside = write("personal/dev/server/secret.js", "PRIVATE")
  fs.symlinkSync(path.join(root, "personal"), path.join(root, ".next"), "junction")
  const script = fileURLToPath(new URL("./build-footprint.mjs", import.meta.url))
  const run = (...args) =>
    spawnSync(process.execPath, [script, "--root", root, ...args], { encoding: "utf8" })
  const result = run("--json")
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.total.bytes, 0)
  assert.ok(report.skippedLinks > 0)
  assert.notEqual(run("--delete").status, 0)
  assert.equal(fs.readFileSync(outside, "utf8"), "PRIVATE")
  assert.deepEqual(fs.readdirSync(root).sort(), [".next", "personal"])
})
