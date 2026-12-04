#!/usr/bin/env node
// Prove the pinned plugin release is what plugin sources produce: the
// source-proof lane of docs/plans/2026-12-04-plugins-p4-host-adoption.md §3.6.
//
//   pnpm plugin:artifacts:source-proof [--plugins <directory>]
//
// Produces a set from the plugin sources (this checkout's plugins/ by default)
// into a temporary directory, never the staged outputs, fetches the pinned
// release (fetch-plugin-artifacts.mjs) and compares them: every file's path,
// bytes and mode, the inventory, the authoring and profile identity and the
// source tree must be equal. Where the set was built from (repository and
// revision), the Node.js version and the producer's own code digest are
// reported but may differ: the produced files are the proof.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { canonicalJson } from "./plugin-artifact-contract.mjs"
import { PLUGIN_ARTIFACT_MANIFEST } from "./plugin-artifact-format.mjs"
import { withPluginArtifactLock } from "./plugin-artifact-lease.mjs"
import { fetchPluginArtifacts, readPluginReleasePin } from "./fetch-plugin-artifacts.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const readManifest = (dir) => JSON.parse(fs.readFileSync(path.join(dir, PLUGIN_ARTIFACT_MANIFEST), "utf8"))

/**
 * How the set produced from sources differs from the released one:
 * `differences` disprove it, `notes` record provenance that may differ.
 */
export function comparePluginSets(released, produced) {
  const differences = []
  const notes = []
  for (const file of [...new Set([...Object.keys(released.files ?? {}), ...Object.keys(produced.files ?? {})])].sort()) {
    const [inRelease, inSources] = [released.files?.[file], produced.files?.[file]]
    if (!inSources) differences.push(`${file}: only in the release`)
    else if (!inRelease) differences.push(`${file}: only in the set the sources produce`)
    else if (inRelease !== inSources) differences.push(`${file}: different bytes`)
    else if (released.modes?.[file] !== produced.modes?.[file])
      differences.push(`${file}: mode ${released.modes?.[file]?.toString(8)} in the release, ${produced.modes?.[file]?.toString(8)} from the sources`)
  }
  for (const field of ["schema", "inventory", "authoring", "profile"])
    if (canonicalJson(released[field]) !== canonicalJson(produced[field])) differences.push(`${field} differs`)
  if (released.source?.sourceTreeSha256 !== produced.source?.sourceTreeSha256)
    differences.push("the source tree differs: the release was built from other plugin sources")
  if (released.source?.repository !== produced.source?.repository || released.source?.revision !== produced.source?.revision)
    notes.push(
      `built from ${produced.source?.repository}@${String(produced.source?.revision).slice(0, 10)}, released from ${released.source?.repository}@${String(released.source?.revision).slice(0, 10)}`
    )
  if (released.toolchain?.nodeVersion !== produced.toolchain?.nodeVersion)
    notes.push(`Node.js ${produced.toolchain?.nodeVersion} here, ${released.toolchain?.nodeVersion} for the release`)
  if (released.toolchain?.producerSha256 !== produced.toolchain?.producerSha256)
    notes.push("the producer's code differs from the release's, but produces the same files")
  return { differences, notes }
}

/**
 * Produce from `pluginsRoot` and compare with the pinned release. Returns the
 * differences and both manifests.
 */
export async function provePluginSources({
  root = repoRoot,
  pluginsRoot = path.join(root, "plugins"),
  pin = readPluginReleasePin(root),
  fetchRelease = (options) => fetchPluginArtifacts(options),
  produce,
  log = (message) => console.log(`[plugin-artifacts] ${message}`),
} = {}) {
  if (!fs.existsSync(pluginsRoot)) throw new Error(`No plugin sources at ${pluginsRoot}`)
  const { dir: releasedDir } = await fetchRelease({ root, pin, log })
  produce ??= (await import("../plugin/artifacts/produce.mjs")).producePluginArtifacts
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-plugin-source-proof-"))
  try {
    log(`producing the set from ${path.relative(root, pluginsRoot) || pluginsRoot}`)
    // The producer shares build caches with staging; take the same lock.
    await withPluginArtifactLock(path.join(root, ".cache/plugin-artifact-production"), () =>
      produce({ root, pluginsRoot, outDir })
    )
    const released = readManifest(releasedDir)
    const produced = readManifest(outDir)
    return { ...comparePluginSets(released, produced), released, produced }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf("--plugins")
  try {
    const pin = readPluginReleasePin(repoRoot)
    const { differences, notes, released } = await provePluginSources({
      root: repoRoot,
      pin,
      ...(index > 0 ? { pluginsRoot: path.resolve(process.argv[index + 1]) } : {}),
    })
    if (differences.length) {
      console.error(`[plugin-artifacts] the sources do not produce ${pin.repository}@${pin.tag} (${differences.length} differences):`)
      for (const difference of differences.slice(0, 40)) console.error(`  - ${difference}`)
      if (differences.length > 40) console.error(`  … and ${differences.length - 40} more`)
      process.exit(1)
    }
    console.log(
      `[plugin-artifacts] the sources produce ${pin.repository}@${pin.tag}: ${Object.keys(released.files).length} files identical`
    )
    for (const note of notes) console.log(`  note: ${note}`)
  } catch (error) {
    console.error(`[plugin-artifacts] ${error.message}`)
    process.exit(1)
  }
}
