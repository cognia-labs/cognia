import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import {
  BUILTIN_PLUGIN_ASSET_DIR,
  stageBuiltinPluginAssets,
} from "./stage-builtin-plugin-assets.mjs"

const CHUNK = "module.exports = { activate() {} }\n"
const DIGEST = createHash("sha256").update(CHUNK).digest("hex")
const URL_PATH = `/_cognia/builtin-plugins/cognia-visualize/${DIGEST}.cjs`
const ARTIFACT = "a".repeat(64)

function writeReceipt(root, receipt) {
  const dir = join(root, ".cache", "plugin-artifact-access")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "receipt.json"), JSON.stringify(receipt))
}

/**
 * A throwaway repo root as staging leaves it: one generated chunk, a matching
 * catalog and the receipt naming set ARTIFACT.
 */
function makeRoot({ chunk = CHUNK, sha256 = DIGEST, writeChunk = true, receipt = { schema: 1, artifactSha256: ARTIFACT, sections: ["builtinChunks", "builtinIndex"] } } = {}) {
  const root = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-"))
  if (receipt) writeReceipt(root, receipt)
  if (writeChunk) {
    const dir = join(root, "public", BUILTIN_PLUGIN_ASSET_DIR, "cognia-visualize")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${DIGEST}.cjs`), chunk)
  }
  const catalogDir = join(root, "lib", "plugin", "core")
  mkdirSync(catalogDir, { recursive: true })
  writeFileSync(
    join(catalogDir, "browser-builtin-assets.generated.json"),
    JSON.stringify({
      entries: {
        "cognia-visualize": { asset: { url: URL_PATH, sha256, sharedModules: [] } },
      },
    })
  )
  return root
}

test("stages the chunk tree under the URL path the loader resolves", () => {
  const root = makeRoot()
  const outDir = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-out-"))

  const result = stageBuiltinPluginAssets({ root, outDir, artifactSha256: ARTIFACT })

  assert.deepEqual(result.pluginIds, ["cognia-visualize"])
  assert.equal(result.dir, join(outDir, BUILTIN_PLUGIN_ASSET_DIR))
  assert.equal(readFileSync(join(outDir, URL_PATH.slice(1)), "utf8"), CHUNK)
})

test("only copies a prepared set: it never builds one and refuses another staging's", () => {
  const outDir = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-out-"))
  assert.throws(
    () => stageBuiltinPluginAssets({ root: makeRoot(), outDir }),
    /`artifactSha256` is required; prepare the set with prepareBuiltinPluginAssets first/
  )
  assert.throws(
    () => stageBuiltinPluginAssets({ root: makeRoot({ receipt: null }), outDir, artifactSha256: ARTIFACT }),
    /no staging receipt/
  )
  assert.throws(
    () => stageBuiltinPluginAssets({ root: makeRoot(), outDir, artifactSha256: "b".repeat(64) }),
    /receipt changed between compilation and resource copy/
  )
  // A clean checkout whose staging wrote no chunk tree has nothing to copy.
  for (const root of [
    makeRoot({ writeChunk: false }),
    makeRoot({ receipt: { schema: 1, artifactSha256: ARTIFACT, sections: ["builtinIndex"] } }),
  ])
    assert.throws(
      () => stageBuiltinPluginAssets({ root, outDir, artifactSha256: ARTIFACT }),
      /the staged set has no public[\\/]_cognia[\\/]builtin-plugins/
    )
  assert.equal(existsSync(join(outDir, BUILTIN_PLUGIN_ASSET_DIR)), false)
})

test("refuses a chunk that does not match the digest the bundle pins", () => {
  const root = makeRoot({ sha256: "0".repeat(64) })
  const outDir = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-out-"))

  assert.throws(
    () => stageBuiltinPluginAssets({ root, outDir, artifactSha256: ARTIFACT }),
    /does not match the digest/
  )
})

test("refuses a catalog entry with no chunk in the built tree", () => {
  const root = makeRoot()
  const catalog = join(root, "lib", "plugin", "core", "browser-builtin-assets.generated.json")
  writeFileSync(
    catalog,
    JSON.stringify({
      entries: {
        "cognia-visualize": { asset: { url: URL_PATH, sha256: DIGEST, sharedModules: [] } },
        "cognia-pdf": {
          asset: { url: "/_cognia/builtin-plugins/cognia-pdf/missing.cjs", sha256: DIGEST },
        },
      },
    })
  )
  const outDir = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-out-"))

  assert.throws(() => stageBuiltinPluginAssets({ root, outDir, artifactSha256: ARTIFACT }), /is absent from/)
})

test("skips statically-bundled built-ins that carry no asset", () => {
  const root = makeRoot()
  const catalog = join(root, "lib", "plugin", "core", "browser-builtin-assets.generated.json")
  writeFileSync(
    catalog,
    JSON.stringify({
      entries: {
        "cognia-visualize": { asset: { url: URL_PATH, sha256: DIGEST, sharedModules: [] } },
        "clipboard-tools": { path: "builtin://clipboard-tools" },
      },
    })
  )
  const outDir = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-out-"))

  assert.deepEqual(stageBuiltinPluginAssets({ root, outDir, artifactSha256: ARTIFACT }).pluginIds, ["cognia-visualize"])
})

/** Add a built-in whose manifest says how it runs without a page, plus a shared file it loads. */
function addPlugin(root, id, { headless, shared }) {
  const chunk = `module.exports = { url: "/_cognia/builtin-plugins/_shared/${shared}" }\n`
  const sha256 = createHash("sha256").update(chunk).digest("hex")
  const chunks = join(root, "public", BUILTIN_PLUGIN_ASSET_DIR)
  mkdirSync(join(chunks, id, "resources"), { recursive: true })
  mkdirSync(join(chunks, "_shared"), { recursive: true })
  writeFileSync(join(chunks, id, `${sha256}.cjs`), chunk)
  writeFileSync(join(chunks, id, "resources", "art.webp"), "art")
  writeFileSync(join(chunks, "_shared", shared), "shared")
  const catalog = join(root, "lib", "plugin", "core", "browser-builtin-assets.generated.json")
  const { entries } = JSON.parse(readFileSync(catalog, "utf8"))
  entries[id] = {
    manifest: { runtimeCompatibility: { headless: { availability: headless } } },
    asset: { url: `/_cognia/builtin-plugins/${id}/${sha256}.cjs`, sha256, sharedModules: [] },
  }
  writeFileSync(catalog, JSON.stringify({ entries }))
}

test("leaves out the built-ins that need a screen, and what only they load", () => {
  const root = makeRoot()
  addPlugin(root, "cognia-genshin-theme", { headless: "blocked", shared: "screen-only.mjs" })
  addPlugin(root, "cognia-documents", { headless: "degraded", shared: "worker.mjs" })
  const outDir = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-out-"))

  const result = stageBuiltinPluginAssets({ root, outDir, artifactSha256: ARTIFACT })

  assert.deepEqual(result.pluginIds, ["cognia-visualize", "cognia-documents"])
  assert.deepEqual(result.omittedPluginIds, ["cognia-genshin-theme"])
  const staged = (relative) => existsSync(join(outDir, BUILTIN_PLUGIN_ASSET_DIR, relative))
  assert.equal(staged("cognia-genshin-theme"), false)
  assert.equal(staged(join("cognia-documents", "resources", "art.webp")), true)
  assert.equal(staged(join("_shared", "worker.mjs")), true)
  assert.equal(staged(join("_shared", "screen-only.mjs")), false)
})

test("requires both a root and an out directory", () => {
  assert.throws(() => stageBuiltinPluginAssets({ outDir: "/tmp/x" }), /`root` is required/)
  assert.throws(() => stageBuiltinPluginAssets({ root: "/tmp/x" }), /`outDir` is required/)
})

test("refuses a mobile-staged receipt when assembling a desktop/CLI host", () => {
  const root = makeRoot({
    receipt: { schema: 1, artifactSha256: ARTIFACT, mobile: true, sections: ["builtinChunks", "builtinIndex"] },
  })
  const outDir = mkdtempSync(join(tmpdir(), "stage-builtin-plugins-out-"))
  assert.throws(
    () => stageBuiltinPluginAssets({ root, outDir, artifactSha256: ARTIFACT }),
    /prepared for mobile/
  )
})
