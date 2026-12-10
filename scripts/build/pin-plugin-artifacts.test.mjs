import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { gunzipSync } from "node:zlib"
import { PLUGIN_ARTIFACTS_MIRROR_ENV, PLUGIN_RELEASE_PIN, readPluginReleasePin } from "./fetch-plugin-artifacts.mjs"
import { AUTHORING_KIT_PIN, PRODUCT_PROFILE_FILE, valueSha256 } from "./plugin-artifact-contract.mjs"
import { pinPluginRelease } from "./pin-plugin-artifacts.mjs"
import { archiveOf } from "./plugin-release-fixture.mjs"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const KIT = "b".repeat(64)
const PROFILE = { schema: 1, name: "first-party", browser: [{ directory: "alpha", id: "alpha" }], desktop: {}, companions: [], devOnly: {} }

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A checkout pinning kit KIT and shipping PROFILE. */
function host(t) {
  const root = tempDir(t, "pin-host-")
  const write = (relative, value) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
    fs.writeFileSync(path.join(root, relative), typeof value === "string" ? value : JSON.stringify(value))
  }
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: KIT, authoring: { witSha256: "w".repeat(64), compilerContractSha256: "c".repeat(64), contractVersion: "1.7.0", dependencies: { react: "19.3.1" } } })
  write(PRODUCT_PROFILE_FILE, PROFILE)
  write("lib/plugin/distribution/browser-builtins.json", ["alpha"])
  write("lib/plugin/distribution/distribution.json", { bundled: {}, devOnly: {} })
  return root
}

/** The assets of release `tag` and the API's view of them; `edit` adjusts release.json. */
function release(tag, edit = (value) => value) {
  const manifest = {
    schema: 2,
    source: { repository: "cognia-labs/cognia-plugins", revision: "a".repeat(40), sourceTreeSha256: "e".repeat(64) },
    authoring: { kitSha256: KIT, witSha256: "w".repeat(64), compilerContractSha256: "c".repeat(64), contractVersion: "1.7.0", dependencies: { react: "19.3.1" } },
    profile: { name: "first-party", sha256: valueSha256(PROFILE) },
    files: { "builtin-plugins/alpha/index.js": sha256("module.exports = 1") },
    modes: { "builtin-plugins/alpha/index.js": 0o644 },
  }
  const manifestText = JSON.stringify(manifest)
  const archive = archiveOf([
    { name: "plugin-artifacts/builtin-plugins/alpha/index.js", content: "module.exports = 1" },
    { name: "plugin-artifacts/plugin-artifacts.json", content: manifestText },
  ])
  const archiveName = `cognia-plugin-artifacts-${tag}.tar.gz`
  const descriptor = edit({
    schema: 1,
    tag,
    source: manifest.source,
    authoring: manifest.authoring,
    profile: manifest.profile,
    set: { schema: 2, manifestSha256: sha256(manifestText), files: 1, plugins: 1 },
    archive: { name: archiveName, root: "plugin-artifacts", bytes: archive.length, sha256: sha256(archive) },
  })
  const releaseJson = Buffer.from(JSON.stringify(descriptor, null, 2) + "\n")
  const assets = { "release.json": releaseJson, [archiveName]: archive }
  const api = {
    tag_name: tag,
    draft: false,
    assets: Object.entries(assets).map(([name, bytes]) => ({ name, size: bytes.length, digest: `sha256:${sha256(bytes)}` })),
  }
  return { assets, api, tarBytes: gunzipSync(archive).length }
}

/** One server for the GitHub API and the release downloads. */
async function serve(t, releases) {
  const requests = []
  const server = http.createServer((request, response) => {
    requests.push(request.url)
    const api = /^\/repos\/cognia-labs\/cognia-plugins\/releases\/tags\/(.+)$/.exec(request.url)
    if (api) {
      const found = releases[decodeURIComponent(api[1])]
      return found ? response.writeHead(200).end(JSON.stringify(found.api)) : response.writeHead(404).end()
    }
    const download = /^\/download\/([^/]+)\/(.+)$/.exec(request.url)
    const bytes = download && releases[download[1]]?.assets[decodeURIComponent(download[2])]
    if (!bytes) return response.writeHead(404).end()
    response.writeHead(200, { "content-length": bytes.length }).end(bytes)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))))
  const base = `http://127.0.0.1:${server.address().port}`
  return { requests, apiBase: base, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: `${base}/download` } }
}

const verifySet = () => {}
const quiet = () => {}
/** A stand-in for staging; `pinPluginRelease` stages the release it pinned. */
const stage = async () => ({ changed: [] })

test("pins a published release with its digests and the exact unpacked size and file count", async (t) => {
  const root = host(t)
  const v020 = release("v0.2.0")
  const { apiBase, env } = await serve(t, { "v0.2.0": v020 })
  const staged = []
  const { pin, catalogs } = await pinPluginRelease({
    root,
    tag: "v0.2.0",
    apiBase,
    env,
    verifySet,
    log: quiet,
    stage: async (options) => {
      staged.push(options.root)
      // Staging reads the pin just written.
      assert.equal(readPluginReleasePin(options.root).tag, "v0.2.0")
      return { changed: ["builtinChunks", "builtinIndex", "desktopCatalog"] }
    },
  })
  assert.deepEqual(staged, [root])
  assert.deepEqual(catalogs, [
    "lib/plugin/core/browser-builtin-assets.generated.json",
    "lib/plugin/distribution/bundled-plugins.generated.json",
  ])
  const archive = v020.assets["cognia-plugin-artifacts-v0.2.0.tar.gz"]
  assert.deepEqual(pin, {
    repository: "cognia-labs/cognia-plugins",
    tag: "v0.2.0",
    revision: "a".repeat(40),
    sourceTreeSha256: "e".repeat(64),
    release: { sha256: sha256(v020.assets["release.json"]) },
    archive: {
      name: "cognia-plugin-artifacts-v0.2.0.tar.gz",
      sha256: sha256(archive),
      bytes: archive.length,
      unpackedBytes: v020.tarBytes,
      files: 2,
    },
    set: { manifestSha256: JSON.parse(v020.assets["release.json"]).set.manifestSha256 },
    authoring: { kitSha256: KIT },
    profile: { sha256: valueSha256(PROFILE) },
  })
  assert.deepEqual(readPluginReleasePin(root), pin)
  assert.ok(fs.readFileSync(path.join(root, PLUGIN_RELEASE_PIN), "utf8").endsWith("}\n"))
})

test("refuses drafts and releases with incompatible ABI or profile, before writing a pin", async (t) => {
  const cases = {
    "v1.0.0": { ...release("v1.0.0"), api: { ...release("v1.0.0").api, draft: true } },
    "v1.0.1": release("v1.0.1", (value) => ({ ...value, authoring: { ...value.authoring, witSha256: "0".repeat(64) } })),
    "v1.0.2": release("v1.0.2", (value) => ({ ...value, profile: { name: "first-party", sha256: "0".repeat(64) } })),
  }
  const { apiBase, env } = await serve(t, cases)
  for (const [tag, expected] of [
    ["v1.0.0", /v1\.0\.0 is a draft/],
    ["v1.0.1", /authoring ABI mismatch \(witSha256\)/],
    ["v1.0.2", /v1\.0\.2 was produced for product profile 000000000000/],
  ]) {
    const root = host(t)
    await assert.rejects(pinPluginRelease({ root, tag, apiBase, env, verifySet, stage, log: quiet }), expected, tag)
    assert.equal(fs.existsSync(path.join(root, PLUGIN_RELEASE_PIN)), false, tag)
  }
})

test("refuses a release.json that does not match its digest, its tag or the archive asset", async (t) => {
  const tampered = release("v2.0.0")
  tampered.assets["release.json"] = Buffer.from(tampered.assets["release.json"].toString().replace("v2.0.0", "v2.0.0 "))
  const wrongTag = release("v2.0.1", (value) => ({ ...value, tag: "v9.9.9" }))
  const wrongArchive = release("v2.0.2", (value) => ({ ...value, archive: { ...value.archive, sha256: "0".repeat(64) } }))
  const noDigest = release("v2.0.3")
  noDigest.api.assets = noDigest.api.assets.map(({ digest: _, ...entry }) => entry)
  const { apiBase, env } = await serve(t, { "v2.0.0": tampered, "v2.0.1": wrongTag, "v2.0.2": wrongArchive, "v2.0.3": noDigest })
  for (const [tag, expected] of [
    ["v2.0.0", /release\.json of v2\.0\.0 does not match the release's SHA-256/],
    ["v2.0.1", /release\.json of v2\.0\.1 describes v9\.9\.9/],
    ["v2.0.2", /does not describe the archive the release carries/],
    ["v2.0.3", /does not state the SHA-256 of release\.json/],
  ])
    await assert.rejects(pinPluginRelease({ root: host(t), tag, apiBase, env, verifySet, stage, log: quiet }), expected, tag)
  await assert.rejects(pinPluginRelease({ root: host(t), tag: "latest", apiBase, env, verifySet }), /Release tags look like v1\.2\.3/)
  await assert.rejects(pinPluginRelease({ root: host(t), tag: "v3.0.0", apiBase, env, verifySet }), /answered HTTP 404/)
})

test("a staging failure leaves the verified pin written and says what to run", async (t) => {
  const root = host(t)
  const { apiBase, env } = await serve(t, { "v0.2.0": release("v0.2.0") })
  await assert.rejects(
    pinPluginRelease({
      root,
      tag: "v0.2.0",
      apiBase,
      env,
      verifySet,
      log: quiet,
      stage: async () => {
        throw new Error("artifact_in_use: active compilation")
      },
    }),
    /Pinned cognia-labs\/cognia-plugins@v0\.2\.0 in integrations\/cognia-plugins\.json, but staging it failed: artifact_in_use: active compilation\. Fix that, then run `pnpm plugin:builtin:build`/
  )
  assert.equal(readPluginReleasePin(root).tag, "v0.2.0")
})

test("an anonymous request the API refuses suggests a token", async (t) => {
  const limited = http.createServer((request, response) => response.writeHead(403).end())
  await new Promise((resolve) => limited.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => limited.close(resolve)))
  const apiBase = `http://127.0.0.1:${limited.address().port}`
  await assert.rejects(
    pinPluginRelease({ root: host(t), tag: "v0.2.0", apiBase, env: {}, verifySet }),
    /answered HTTP 403; the GitHub API limits anonymous requests, so set GITHUB_TOKEN or GH_TOKEN/
  )
  await assert.rejects(pinPluginRelease({ root: host(t), tag: "v0.2.0", apiBase, env: { GH_TOKEN: "x" }, verifySet }), /answered HTTP 403$/)
})
