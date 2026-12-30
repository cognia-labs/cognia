// Stage the generated browser built-in plugin chunks into a CLI/brain layout.
//
// `stage-plugin-artifacts.mjs` stages every browser built-in's chunk out of the
// plugin artifact set into `public/_cognia/builtin-plugins/`, with each chunk's
// URL + SHA-256 recorded in
// `lib/plugin/core/browser-builtin-assets.generated.json`. The web and Tauri
// shells serve that tree; the CLI/brain layouts had no equivalent step, so the
// loader's `fetch("/_cognia/…")` had nothing to hit even before Node rejected
// the root-relative URL outright.
//
// The tree keeps its URL shape (`_cognia/builtin-plugins/<id>/<sha>.cjs`)
// because `resolveBuiltinAssetRoot` in `cli/src/plugin/builtin-asset-fetcher.ts`
// resolves a chunk by joining the catalog URL onto the staged root.

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

/** Relative directory the chunks live under, in `public/` and in a layout alike. */
export const BUILTIN_PLUGIN_ASSET_DIR = path.join("_cognia", "builtin-plugins")

const CATALOG_RELATIVE = path.join("lib", "plugin", "core", "browser-builtin-assets.generated.json")
const RECEIPT_RELATIVE = path.join(".cache", "plugin-artifact-access", "receipt.json")
/** Files several built-ins load, such as the PDF worker. Not a plugin id. */
const SHARED_DIR = "_shared"

/**
 * Whether a layout without a page leaves this built-in's files out: its manifest
 * says it needs a screen, so the plugin manager refuses it on such a host
 * (`collectRuntimeProfileDiagnostics`) and never asks for its chunk.
 */
function needsScreen(entry) {
  return entry?.manifest?.runtimeCompatibility?.headless?.availability === "blocked"
}

function filesUnder(directory, fsImpl) {
  return fsImpl
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => path.join(item.parentPath, item.name))
}

/**
 * Copy `public/_cognia/builtin-plugins/` into `<outDir>/_cognia/builtin-plugins/`
 * and verify every catalog entry against the digest the app bundle pins. The
 * built-ins that need a screen stay behind: no host of this layout has one.
 *
 * It only copies: `prepareBuiltinPluginAssets` selected, verified and staged
 * the set before the compiler imported its catalog, and `artifactSha256` is
 * that set. The staging receipt must still name it, so a set staged by
 * another build in between is refused rather than copied.
 *
 * The digest is checked HERE, not only at runtime, because the two failures are
 * not equally recoverable: a stale chunk caught at build time is a build that
 * needs preparing again, while the same chunk shipped is a host on which those
 * built-ins refuse with an integrity mismatch for the life of the release.
 * Throws on a missing tree, a missing chunk, or a mismatch.
 *
 * Returns the staged directory, the ids staged and the ids left out, so the
 * caller can log what shipped.
 */
export function stageBuiltinPluginAssets({ root, outDir, fsImpl = fs, artifactSha256 } = {}) {
  if (!root) throw new Error("stageBuiltinPluginAssets: `root` is required")
  if (!outDir) throw new Error("stageBuiltinPluginAssets: `outDir` is required")
  if (!artifactSha256)
    throw new Error("stageBuiltinPluginAssets: `artifactSha256` is required; prepare the set with prepareBuiltinPluginAssets first")

  const receiptPath = path.join(root, RECEIPT_RELATIVE)
  if (!fsImpl.existsSync(receiptPath))
    throw new Error(`stageBuiltinPluginAssets: no staging receipt at ${RECEIPT_RELATIVE}; prepare the set with prepareBuiltinPluginAssets first`)
  const receipt = JSON.parse(fsImpl.readFileSync(receiptPath, "utf8"))
  if (receipt.artifactSha256 !== artifactSha256) throw new Error("Plugin artifact receipt changed between compilation and resource copy")
  if (receipt.mobile === true)
    throw new Error(
      "stageBuiltinPluginAssets: the staged set was prepared for mobile and omits desktop/CLI built-ins; run `pnpm plugin:builtin:build`"
    )
  const sourceDir = path.join(root, "public", BUILTIN_PLUGIN_ASSET_DIR)
  if (!receipt.sections?.includes("builtinChunks") || !fsImpl.existsSync(sourceDir)) {
    throw new Error(
      `stageBuiltinPluginAssets: the staged set has no ${path.join("public", BUILTIN_PLUGIN_ASSET_DIR)}. Without it the generated built-in plugins cannot be enabled on a CLI or brain host.`
    )
  }

  const catalogPath = path.join(root, CATALOG_RELATIVE)
  let entries
  try {
    entries = JSON.parse(fsImpl.readFileSync(catalogPath, "utf8"))?.entries
  } catch (error) {
    throw new Error(`stageBuiltinPluginAssets: ${CATALOG_RELATIVE} is not readable JSON: ${String(error)}`)
  }
  if (!entries || typeof entries !== "object") {
    throw new Error(`stageBuiltinPluginAssets: ${CATALOG_RELATIVE} has no \`entries\` map`)
  }

  const stagedDir = path.join(outDir, BUILTIN_PLUGIN_ASSET_DIR)
  fsImpl.rmSync(stagedDir, { recursive: true, force: true })
  fsImpl.mkdirSync(path.dirname(stagedDir), { recursive: true })
  const omittedPluginIds = Object.keys(entries).filter((pluginId) => needsScreen(entries[pluginId]))
  const omittedDirs = new Set(omittedPluginIds.map((pluginId) => path.join(sourceDir, pluginId)))
  fsImpl.cpSync(sourceDir, stagedDir, {
    recursive: true,
    dereference: true,
    filter: (source) => !omittedDirs.has(source),
  })
  dropUnusedSharedFiles(stagedDir, fsImpl)

  const pluginIds = []
  for (const [pluginId, entry] of Object.entries(entries)) {
    if (needsScreen(entry)) continue
    const asset = entry?.asset
    // A built-in registered without an asset is bundled statically; nothing to
    // stage for it, and its absence here is not an error.
    if (!asset?.url) continue
    const staged = path.join(outDir, ...asset.url.slice(1).split("/"))
    if (!fsImpl.existsSync(staged)) {
      throw new Error(
        `stageBuiltinPluginAssets: ${pluginId} chunk ${asset.url} is absent from ${path.join("public", BUILTIN_PLUGIN_ASSET_DIR)} — the catalog and the staged tree disagree; run \`pnpm plugin:builtin:build\`.`
      )
    }
    const actual = createHash("sha256").update(fsImpl.readFileSync(staged)).digest("hex")
    if (actual !== asset.sha256) {
      throw new Error(
        `stageBuiltinPluginAssets: ${pluginId} chunk does not match the digest the bundle pins\n  expected ${asset.sha256}\n  found    ${actual}\n  run: pnpm plugin:builtin:build`
      )
    }
    pluginIds.push(pluginId)
  }

  return { dir: stagedDir, pluginIds, omittedPluginIds }
}

/** Remove a shared file that no staged plugin names: only one left out used it. */
function dropUnusedSharedFiles(stagedDir, fsImpl) {
  const sharedDir = path.join(stagedDir, SHARED_DIR)
  if (!fsImpl.existsSync(sharedDir)) return
  const unused = new Set(filesUnder(sharedDir, fsImpl))
  for (const file of filesUnder(stagedDir, fsImpl)) {
    if (unused.size === 0) return
    if (file.startsWith(sharedDir + path.sep)) continue
    const bytes = fsImpl.readFileSync(file)
    for (const shared of unused) if (bytes.includes(path.basename(shared))) unused.delete(shared)
  }
  for (const file of unused) fsImpl.rmSync(file)
  if (fsImpl.readdirSync(sharedDir).length === 0) fsImpl.rmSync(sharedDir, { recursive: true })
}

/**
 * Select, verify and stage the set, and hold it, before any compiler imports
 * its generated catalog. `cachedOnly` (a JavaScript-only build) downloads and
 * builds nothing: the pinned release must already be in the cache.
 */
export async function prepareBuiltinPluginAssets({ root, cachedOnly = false, env = process.env, ...options } = {}) {
  const { stagePluginArtifacts } = await import("../stage-plugin-artifacts.mjs")
  return stagePluginArtifacts({ root, env, ...options, cachedOnly, hold: true })
}
