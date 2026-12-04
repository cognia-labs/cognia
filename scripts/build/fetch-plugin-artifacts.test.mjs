import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  PLUGIN_ARTIFACTS_MIRROR_ENV,
  PLUGIN_RELEASE_CACHE,
  PLUGIN_RELEASE_CURRENT,
  PLUGIN_RELEASE_PIN,
  downloadReleaseArchive,
  extractReleaseArchive,
  fetchPluginArtifacts,
  readPluginReleasePin,
  releaseArchiveUrl,
  validatePluginReleasePin,
} from "./fetch-plugin-artifacts.mjs"
import { archiveOf } from "./plugin-release-fixture.mjs"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const quiet = () => {}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const REVISION = "a".repeat(40)
const KIT = "b".repeat(64)
const PROFILE = "c".repeat(64)
const TREE = "e".repeat(64)

/** A release whose set is a manifest plus one plain and one executable file. */
function release({ manifest: override = {}, extra = [] } = {}) {
  const files = { "builtin-plugins/alpha/index.js": "module.exports = 1", "desktop-plugins/beta/run.sh": "#!/bin/sh\n" }
  const manifest = {
    schema: 2,
    source: { revision: REVISION, sourceTreeSha256: TREE },
    authoring: { kitSha256: KIT },
    profile: { sha256: PROFILE },
    files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(Buffer.from(text))])),
    modes: { "builtin-plugins/alpha/index.js": 0o644, "desktop-plugins/beta/run.sh": 0o755 },
    ...override,
  }
  const manifestText = JSON.stringify(manifest)
  const archive = archiveOf([
    { name: "plugin-artifacts/builtin-plugins/alpha/index.js", content: files["builtin-plugins/alpha/index.js"] },
    { name: "plugin-artifacts/desktop-plugins/beta/run.sh", content: files["desktop-plugins/beta/run.sh"], mode: 0o755 },
    { name: "plugin-artifacts/plugin-artifacts.json", content: manifestText },
    ...extra,
  ])
  const pin = {
    repository: "cognia-labs/cognia-plugins",
    tag: "v0.2.0",
    revision: REVISION,
    sourceTreeSha256: TREE,
    release: { sha256: "d".repeat(64) },
    archive: {
      name: "cognia-plugin-artifacts-v0.2.0.tar.gz",
      sha256: sha256(archive),
      bytes: archive.length,
      unpackedBytes: 64 * 1024,
      files: 16,
    },
    set: { manifestSha256: sha256(Buffer.from(manifestText)) },
    authoring: { kitSha256: KIT },
    profile: { sha256: PROFILE },
  }
  return { archive, pin, files }
}

/** A stand-in for the set reader staging uses: every listed file present with its digest. */
function verifySet(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "plugin-artifacts.json"), "utf8"))
  for (const [name, digest] of Object.entries(manifest.files))
    if (sha256(fs.readFileSync(path.join(dir, name))) !== digest) throw new Error(`digest mismatch ${name}`)
}

/**
 * A release server: `behaviour` decides each request's answer. Records every
 * request's path and Range header.
 */
async function serve(t, body, behaviour = () => "ok") {
  const requests = []
  const server = http.createServer((request, response) => {
    const range = request.headers.range
    requests.push({ url: request.url, range })
    const mode = behaviour(requests.length, request)
    if (mode === "error") return response.writeHead(500).end()
    if (mode === "stall") {
      // Half the body, then nothing until the client gives up.
      response.writeHead(200, { "content-length": body.length })
      response.write(body.subarray(0, Math.floor(body.length / 2)))
      return
    }
    const start = mode !== "no-range" && range ? Number(/^bytes=(\d+)-$/.exec(range)[1]) : 0
    if (start > 0)
      response.writeHead(206, {
        "content-range": `bytes ${start}-${body.length - 1}/${body.length}`,
        "content-length": body.length - start,
      })
    else response.writeHead(200, { "content-length": body.length })
    response.end(body.subarray(start))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))))
  return { requests, base: `http://127.0.0.1:${server.address().port}/releases` }
}

const FAST = { idleMs: 300, attemptMs: 5000, attempts: 3 }

test("downloads the pinned archive once, unpacks and verifies it, and then works offline from the cache", async (t) => {
  const root = tempDir(t, "fetch-root-")
  const { archive, pin } = release()
  const server = await serve(t, archive)
  const env = { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }
  const first = await fetchPluginArtifacts({ root, pin, env, verifySet, log: quiet })
  assert.equal(first.source, "download")
  assert.equal(first.dir, path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "plugin-artifacts"))
  assert.equal(fs.readFileSync(path.join(first.dir, "builtin-plugins/alpha/index.js"), "utf8"), "module.exports = 1")
  assert.equal(fs.statSync(path.join(first.dir, "desktop-plugins/beta/run.sh")).mode & 0o777, 0o755)
  assert.deepEqual(server.requests, [{ url: "/releases/v0.2.0/cognia-plugin-artifacts-v0.2.0.tar.gz", range: undefined }])

  // No server needed any more.
  const second = await fetchPluginArtifacts({ root, pin, env: {}, verifySet, fetchImpl: () => assert.fail("fetched"), log: quiet })
  assert.deepEqual(second, { dir: first.dir, source: "cache" })
})

test("a cached set that no longer verifies is unpacked again from the cached archive, without the network", async (t) => {
  const root = tempDir(t, "fetch-corrupt-")
  const { archive, pin } = release()
  const server = await serve(t, archive)
  const { dir } = await fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, log: quiet })
  fs.writeFileSync(path.join(dir, "builtin-plugins/alpha/index.js"), "tampered")
  const messages = []
  const again = await fetchPluginArtifacts({ root, pin, env: {}, verifySet, fetchImpl: () => assert.fail("fetched"), log: (m) => messages.push(m) })
  assert.equal(again.source, "cached archive")
  assert.equal(fs.readFileSync(path.join(dir, "builtin-plugins/alpha/index.js"), "utf8"), "module.exports = 1")
  assert.match(messages.join("\n"), /failed verification \(digest mismatch builtin-plugins\/alpha\/index\.js\)/)

  // With the archive damaged too, it is downloaded again.
  fs.writeFileSync(path.join(dir, "builtin-plugins/alpha/index.js"), "tampered")
  fs.writeFileSync(path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "archive.tar.gz"), "damaged")
  const fresh = await fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, log: quiet })
  assert.equal(fresh.source, "download")
  assert.equal(server.requests.length, 2)
})

test("offline without a cache fails and leaves nothing behind", async (t) => {
  const root = tempDir(t, "fetch-offline-")
  const { pin } = release()
  const offline = () => Promise.reject(new TypeError("fetch failed"))
  await assert.rejects(
    fetchPluginArtifacts({ root, pin, env: {}, verifySet, fetchImpl: offline, timeouts: FAST, log: quiet }),
    /Could not download https:\/\/github\.com\/cognia-labs\/cognia-plugins\/releases\/download\/v0\.2\.0\/cognia-plugin-artifacts-v0\.2\.0\.tar\.gz: fetch failed/
  )
  assert.equal(fs.existsSync(path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "plugin-artifacts")), false)
})

test("offline uses a cached set or a cached archive, and without either names the fetch command", async (t) => {
  const root = tempDir(t, "fetch-cached-only-")
  const { archive, pin } = release()
  const noNetwork = () => assert.fail("fetched")
  await assert.rejects(
    fetchPluginArtifacts({ root, pin, env: {}, verifySet, fetchImpl: noNetwork, offline: true, log: quiet }),
    /cognia-labs\/cognia-plugins@v0\.2\.0 is not in \.cache\/plugin-artifact-releases\/[a-f0-9]{64}; run `pnpm plugin:artifacts:fetch` to download it first/
  )
  assert.equal(fs.existsSync(path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "plugin-artifacts")), false)

  const server = await serve(t, archive)
  const { dir } = await fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, log: quiet })
  assert.equal((await fetchPluginArtifacts({ root, pin, env: {}, verifySet, fetchImpl: noNetwork, offline: true, log: quiet })).source, "cache")
  fs.rmSync(dir, { recursive: true })
  assert.equal((await fetchPluginArtifacts({ root, pin, env: {}, verifySet, fetchImpl: noNetwork, offline: true, log: quiet })).source, "cached archive")
  assert.equal(server.requests.length, 1)
})

test("the current link names the set fetched last, and a failed fetch leaves it as it was", async (t) => {
  const root = tempDir(t, "fetch-current-")
  const current = path.join(root, PLUGIN_RELEASE_CURRENT)
  const first = release()
  const second = release({ manifest: { toolchain: { nodeVersion: "26.12.1" } } })
  const firstServer = await serve(t, first.archive)
  const secondServer = await serve(t, second.archive)
  const a = await fetchPluginArtifacts({ root, pin: first.pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: firstServer.base }, verifySet, log: quiet })
  assert.equal(fs.realpathSync(current), fs.realpathSync(a.dir))
  assert.equal(fs.readlinkSync(current), path.join(first.pin.archive.sha256, "plugin-artifacts"), "relative, so the checkout can move")
  const b = await fetchPluginArtifacts({ root, pin: second.pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: secondServer.base }, verifySet, log: quiet })
  assert.notEqual(b.dir, a.dir)
  assert.equal(fs.realpathSync(current), fs.realpathSync(b.dir))
  // Back to the first from the cache, then a release that cannot be had.
  await fetchPluginArtifacts({ root, pin: first.pin, env: {}, verifySet, fetchImpl: () => assert.fail("fetched"), log: quiet })
  assert.equal(fs.realpathSync(current), fs.realpathSync(a.dir))
  const third = release({ manifest: { toolchain: { nodeVersion: "27.0.0" } } })
  await assert.rejects(
    fetchPluginArtifacts({ root, pin: third.pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: firstServer.base }, verifySet, timeouts: FAST, log: quiet }),
    /the download ended after \d+ of \d+ bytes/
  )
  assert.equal(fs.realpathSync(current), fs.realpathSync(a.dir))
  assert.deepEqual(fs.readdirSync(path.join(root, PLUGIN_RELEASE_CACHE)).filter((name) => name.startsWith("current")), ["current"])
})

test("a stalled download is abandoned after the idle timeout and resumed with a Range request", async (t) => {
  const root = tempDir(t, "fetch-stall-")
  const { archive, pin } = release()
  const server = await serve(t, archive, (count) => (count === 1 ? "stall" : "ok"))
  const messages = []
  const result = await fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, timeouts: FAST, log: (m) => messages.push(m) })
  assert.equal(result.source, "download")
  assert.equal(server.requests[1].range, `bytes=${Math.floor(archive.length / 2)}-`)
  assert.match(messages.join("\n"), /download attempt 1 failed \(no data for 0\.3 s\); resuming/)
})

test("a server that ignores Range is read again from the start, and errors are retried", async (t) => {
  const root = tempDir(t, "fetch-norange-")
  const { archive, pin } = release()
  const server = await serve(t, archive, (count) => ["stall", "error", "no-range"][count - 1])
  const result = await fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, timeouts: FAST, log: quiet })
  assert.equal(result.source, "download")
  assert.equal(server.requests.length, 3)
  assert.equal(sha256(fs.readFileSync(path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "archive.tar.gz"))), pin.archive.sha256)
})

test("an archive with other bytes or more bytes than pinned is refused, and an earlier release's cache is untouched", async (t) => {
  const root = tempDir(t, "fetch-mismatch-")
  const older = release()
  const olderServer = await serve(t, older.archive)
  const kept = await fetchPluginArtifacts({ root, pin: older.pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: olderServer.base }, verifySet, log: quiet })

  const { archive, pin } = release({ extra: [{ name: "plugin-artifacts/desktop-plugins/beta/extra.txt", content: "x" }] })
  const other = Buffer.from(archive)
  other[other.length - 1] ^= 0xff
  const server = await serve(t, other)
  await assert.rejects(
    fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, log: quiet }),
    /does not match the pinned SHA-256/
  )
  const larger = await serve(t, Buffer.concat([archive, Buffer.from("more")]))
  await assert.rejects(
    fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: larger.base }, verifySet, timeouts: FAST, log: quiet }),
    /larger than the pinned \d+ bytes/
  )
  assert.equal(larger.requests.length, 1, "an oversized archive is not retried")
  const cache = path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256)
  assert.deepEqual(fs.readdirSync(cache).filter((name) => !name.startsWith("fetch.sqlite")), [])
  assert.equal(fs.readFileSync(path.join(kept.dir, "builtin-plugins/alpha/index.js"), "utf8"), "module.exports = 1")
})

test("unpacking refuses links, unsafe or outside paths, other modes, duplicates and archives over the pinned limits", (t) => {
  const scratch = tempDir(t, "fetch-unpack-")
  const file = (name, extra = {}) => ({ name: `plugin-artifacts/${name}`, content: "x", ...extra })
  const limits = { unpackedBytes: 64 * 1024, files: 4 }
  for (const [label, archive, expected, overrides = {}] of [
    ["symlink", archiveOf([file("a"), { name: "plugin-artifacts/link", type: "2" }]), /link is not a regular file/],
    ["directory", archiveOf([{ name: "plugin-artifacts/dir/", type: "5" }]), /is not a regular file/],
    ["parent path", archiveOf([file("a/../../escape")]), /Unsafe plugin artifact path/],
    ["outside the root", archiveOf([{ name: "elsewhere/a", content: "x" }]), /is outside plugin-artifacts\//],
    ["mode", archiveOf([file("a", { mode: 0o777 })]), /has mode 777/],
    ["duplicate", archiveOf([file("a"), file("a")]), /lists a twice/],
    ["file count", archiveOf([file("a"), file("b"), file("c")]), /more than the pinned 2 files/, { files: 2 }],
    ["unpacked size", archiveOf([file("a", { content: "x".repeat(8192) })]), /more than the pinned 4096 bytes/, { unpackedBytes: 4096 }],
    ["trailing data", archiveOf([file("a")], { trailer: Buffer.from("tail".padEnd(512, "!")) }), /data after its end marker/],
    ["no end marker", archiveOf([file("a")], { end: false }), /truncated/],
    ["magic", archiveOf([file("a", { magic: "notar\0" })]), /not a ustar archive/],
    ["not gzip", Buffer.from("plain"), /not a valid gzip stream/],
  ]) {
    const outDir = path.join(scratch, label.replaceAll(" ", "-"))
    assert.throws(() => extractReleaseArchive(archive, { outDir, ...limits, ...overrides }), expected, label)
  }
  const good = extractReleaseArchive(archiveOf([file("a"), file("b/c", { mode: 0o755 })]), { outDir: path.join(scratch, "good"), ...limits })
  assert.deepEqual([...good], [["a", 0o644], ["b/c", 0o755]])
})

test("an unpacked set must be the pinned one: manifest digest, revision, kit, profile and modes", async (t) => {
  const base = release()
  for (const [label, edit, expected] of [
    ["manifest", (pin) => (pin.set.manifestSha256 = "0".repeat(64)), /plugin-artifacts\.json is not the pinned one/],
    ["revision", (pin) => (pin.revision = "f".repeat(40)), /its source revision a{40} is not the pinned f{40}/],
    ["tree", (pin) => (pin.sourceTreeSha256 = "0".repeat(64)), /its source tree e{64} is not the pinned 0{64}/],
    ["kit", (pin) => (pin.authoring.kitSha256 = "0".repeat(64)), /its authoring kit b{64} is not the pinned 0{64}/],
    ["profile", (pin) => (pin.profile.sha256 = "0".repeat(64)), /its product profile c{64} is not the pinned 0{64}/],
  ]) {
    const root = tempDir(t, `fetch-identity-${label}-`)
    const pin = structuredClone(base.pin)
    edit(pin)
    const server = await serve(t, base.archive)
    await assert.rejects(
      fetchPluginArtifacts({ root, pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, log: quiet }),
      expected,
      label
    )
    assert.equal(fs.existsSync(path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "plugin-artifacts")), false, label)
  }
  const modes = release({ manifest: { modes: { "builtin-plugins/alpha/index.js": 0o644, "desktop-plugins/beta/run.sh": 0o644 } } })
  const server = await serve(t, modes.archive)
  await assert.rejects(
    fetchPluginArtifacts({ root: tempDir(t, "fetch-modes-"), pin: modes.pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, verifySet, log: quiet }),
    /desktop-plugins\/beta\/run\.sh has mode 755, not the manifest's/
  )
})

test("by default the set must pass the reader staging uses", async (t) => {
  const { archive, pin } = release()
  const server = await serve(t, archive)
  // The fixture set is schema 2 but has none of the sections a real set needs.
  await assert.rejects(
    fetchPluginArtifacts({ root: tempDir(t, "fetch-reader-"), pin, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }, log: quiet }),
    /The cognia-labs\/cognia-plugins@v0\.2\.0 set is not the pinned one: (?:Plugin artifact|Invalid|invalid)/
  )
})

test("two processes fetching the same release download it once", async (t) => {
  const root = tempDir(t, "fetch-concurrent-")
  const { archive, pin } = release()
  const server = await serve(t, archive)
  const env = { [PLUGIN_ARTIFACTS_MIRROR_ENV]: server.base }
  const results = await Promise.all([1, 2].map(() => fetchPluginArtifacts({ root, pin, env, verifySet, log: quiet })))
  assert.deepEqual(results.map((result) => result.source).sort(), ["cache", "download"])
  assert.equal(server.requests.length, 1)
})

test("the pin is validated before anything is fetched, and a mirror must be https or on this machine", (t) => {
  const { pin } = release()
  for (const [field, edit] of [
    ["repository", (p) => (p.repository = "not a repo")],
    ["tag", (p) => (p.tag = "latest")],
    ["revision", (p) => (p.revision = "main")],
    ["sourceTreeSha256", (p) => (p.sourceTreeSha256 = undefined)],
    ["archive.sha256", (p) => (p.archive.sha256 = "short")],
    ["archive.name", (p) => (p.archive.name = "cognia-plugin-artifacts-v9.9.9.tar.gz")],
    ["archive.bytes", (p) => (p.archive.bytes = 0)],
    ["archive.unpackedBytes", (p) => (p.archive.unpackedBytes = 3 * 1024 ** 3)],
    ["archive.files", (p) => (p.archive.files = 1.5)],
    ["profile.sha256", (p) => delete p.profile],
  ]) {
    const copy = structuredClone(pin)
    edit(copy)
    assert.throws(() => validatePluginReleasePin(copy), new RegExp(`Invalid integrations/cognia-plugins\\.json: ${field.replace(".", "\\.")}`), field)
  }
  assert.equal(releaseArchiveUrl(pin, {}).href, "https://github.com/cognia-labs/cognia-plugins/releases/download/v0.2.0/cognia-plugin-artifacts-v0.2.0.tar.gz")
  assert.equal(releaseArchiveUrl(pin, { [PLUGIN_ARTIFACTS_MIRROR_ENV]: "https://mirror.example/plugins/" }).href, "https://mirror.example/plugins/v0.2.0/cognia-plugin-artifacts-v0.2.0.tar.gz")
  assert.throws(() => releaseArchiveUrl(pin, { [PLUGIN_ARTIFACTS_MIRROR_ENV]: "http://mirror.example" }), /must be an https URL/)

  const root = tempDir(t, "fetch-pin-")
  assert.throws(() => readPluginReleasePin(root), /No plugin release pin: integrations\/cognia-plugins\.json does not exist/)
  fs.mkdirSync(path.join(root, "integrations"))
  fs.writeFileSync(path.join(root, PLUGIN_RELEASE_PIN), JSON.stringify(pin))
  assert.deepEqual(readPluginReleasePin(root), pin)
})

test("a partial download left by an earlier run is resumed, and an oversized one is discarded", async (t) => {
  const scratch = tempDir(t, "fetch-partial-")
  const body = Buffer.from("0123456789".repeat(100))
  const server = await serve(t, body)
  const url = new URL(`${server.base}/file`)
  const file = path.join(scratch, "archive.part")
  fs.writeFileSync(file, body.subarray(0, 400))
  await downloadReleaseArchive({ url, file, bytes: body.length, timeouts: FAST })
  assert.deepEqual(fs.readFileSync(file), body)
  assert.equal(server.requests.at(-1).range, "bytes=400-")
  fs.writeFileSync(file, Buffer.concat([body, Buffer.from("!")]))
  await downloadReleaseArchive({ url, file, bytes: body.length, timeouts: FAST })
  assert.deepEqual(fs.readFileSync(file), body)
  assert.equal(server.requests.at(-1).range, undefined)
})
