#!/usr/bin/env node
// Stage a plugin artifact set (`plugin-artifact-format.mjs`) into the host
// tree: the browser built-in chunks and icons under `public/_cognia/`, the
// installer-staged plugins under `src-tauri/resources/plugins/`, and the three
// generated catalogs the app imports. This is the only plugin step of
// `predev` / `prebuild` / `mobile:prepare`; the build reads first-party
// plugins through it, never through plugin source.
//
// `--web-only` skips the installer section (Capacitor builds).
//
// Where the set comes from, in order:
//   1. `--from <dir>` or `COGNIA_PLUGIN_ARTIFACTS=<dir>`: a set produced
//      elsewhere (another checkout, a CI artifact). `plugins/` is not read.
//   2. A `plugins/` directory in this checkout: the set is produced from it
//      into `.cache/plugin-artifacts/` first (incremental), then staged.
//   3. Neither: the build stops and says how to provide one.
//
// Every file is verified against the set's manifest before anything is
// written, so a truncated or tampered set changes nothing in the host tree.

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  PLUGIN_ARTIFACT_MANIFEST,
  PLUGIN_ARTIFACT_SCHEMA,
  PLUGIN_ARTIFACT_SECTIONS,
  assertSetRelativePath,
} from "./plugin-artifact-format.mjs"
import { writeIfChanged } from "./esbuild-input-cache.mjs"
import { assertArtifactIdentity, readProductProfile, readHostAuthoringIdentity, verifyPluginArtifactContract } from "./plugin-artifact-contract.mjs"
import { activePluginArtifactLeases, createPluginArtifactLease, withPluginArtifactLock } from "./plugin-artifact-lease.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

/** Environment variable naming a prebuilt set directory. */
export const PLUGIN_ARTIFACTS_ENV = "COGNIA_PLUGIN_ARTIFACTS"

/** Where an in-repo production writes its set. */
export const LOCAL_ARTIFACT_DIR = path.join(".cache", "plugin-artifacts")

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Decide where the set comes from. `produce` is only called for an in-repo
 * production and is imported lazily, so a checkout without the producer (or
 * without `plugins/`) never loads it.
 */
export async function resolvePluginArtifactSet({
  root = repoRoot,
  from,
  env = process.env,
  produce,
} = {}) {
  const explicit = from ?? env[PLUGIN_ARTIFACTS_ENV]
  if (explicit) return { dir: path.resolve(root, explicit), source: "external" }
  const pluginsRoot = path.join(root, "plugins")
  if (fs.existsSync(pluginsRoot)) {
    const outDir = path.join(root, LOCAL_ARTIFACT_DIR)
    const run =
      produce ??
      (await import("../plugin/artifacts/produce.mjs")).producePluginArtifacts
    await withPluginArtifactLock(path.join(root, ".cache/plugin-artifact-production"), () => run({ root, pluginsRoot, outDir }))
    return { dir: outDir, source: "produced" }
  }
  throw new Error(
    `No plugin artifact set. Point ${PLUGIN_ARTIFACTS_ENV} (or --from) at a set produced by ` +
      "`node scripts/plugin/artifacts/produce.mjs --out <dir>`, or check out the plugin sources under plugins/."
  )
}

/** Which section a set-relative path belongs to, or `undefined`. */
function sectionOf(relative) {
  for (const [name, section] of Object.entries(PLUGIN_ARTIFACT_SECTIONS)) {
    if (section.kind === "file" ? relative === section.set : relative.startsWith(`${section.set}/`))
      return { name, section }
  }
  return undefined
}

/**
 * Read and verify a set. Returns the bytes of every file, grouped by section.
 * Throws on a wrong schema, a path outside every section, a missing file, an
 * unlisted file, or a digest mismatch.
 */
export function readPluginArtifactSet(dir) {
  const manifestPath = path.join(dir, PLUGIN_ARTIFACT_MANIFEST)
  if (!fs.existsSync(manifestPath))
    throw new Error(`Plugin artifact set ${dir} has no ${PLUGIN_ARTIFACT_MANIFEST}`)
  if (fs.lstatSync(dir).isSymbolicLink() || fs.lstatSync(manifestPath).isSymbolicLink()) throw new Error("Symlink in plugin artifact set root/manifest")
  const manifestBytes = fs.readFileSync(manifestPath)
  const manifest = JSON.parse(manifestBytes.toString())
  if (manifest?.schema !== PLUGIN_ARTIFACT_SCHEMA)
    throw new Error(
      `Plugin artifact set ${dir} has schema ${JSON.stringify(manifest?.schema)}; this host reads schema ${PLUGIN_ARTIFACT_SCHEMA}`
    )
  const listed = manifest.files ?? {}
  if (!manifest.modes || JSON.stringify(Object.keys(manifest.modes).sort()) !== JSON.stringify(Object.keys(listed).sort()) || Object.values(manifest.modes).some((mode) => ![0o644, 0o755].includes(mode))) throw new Error("Plugin artifact set has an invalid shipping mode inventory")
  assertArtifactIdentity(manifest)
  const sections = Object.fromEntries(
    Object.keys(PLUGIN_ARTIFACT_SECTIONS).map((name) => [name, new Map()])
  )
  Object.defineProperties(sections, { manifest: { value: manifest }, manifestBytes: { value: manifestBytes } })
  for (const [relative, digest] of Object.entries(listed)) {
    assertSetRelativePath(relative)
    let contained = dir
    for (const segment of relative.split("/")) {
      contained = path.join(contained, segment)
      if (fs.existsSync(contained) && fs.lstatSync(contained).isSymbolicLink()) throw new Error(`Symlink in plugin artifact set: ${relative}`)
    }
    const owner = sectionOf(relative)
    if (!owner) throw new Error(`Plugin artifact set lists ${relative}, which belongs to no section`)
    const file = path.join(dir, ...relative.split("/"))
    let bytes
    try {
      bytes = fs.readFileSync(file)
    } catch (error) {
      if (error.code === "ENOENT") throw new Error(`Plugin artifact set is missing ${relative}`)
      throw error
    }
    if (sha256(bytes) !== digest)
      throw new Error(`Plugin artifact set file ${relative} does not match its manifest digest`)
    const key =
      owner.section.kind === "file" ? "" : relative.slice(owner.section.set.length + 1)
    sections[owner.name].set(key, bytes)
  }
  for (const [name, section] of Object.entries(PLUGIN_ARTIFACT_SECTIONS)) {
    if (section.kind === "file" && !sections[name].has(""))
      throw new Error(`Plugin artifact set has no ${section.set}`)
  }
  for (const relative of listFiles(dir)) {
    if (relative !== PLUGIN_ARTIFACT_MANIFEST && !(relative in listed))
      throw new Error(`Plugin artifact set contains ${relative}, which its manifest does not list`)
  }
  return sections
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) return []
  const files = []
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(current, entry.name), relative)
      else files.push(relative)
    }
  }
  walk(directory, "")
  return files
}

function treeMatches(target, files, modes) {
  const present = listFiles(target)
  if (present.length !== files.size) return false
  return present.every((relative) => {
    const expected = files.get(relative)
    return (
      expected !== undefined &&
      (!modes || process.platform === "win32" || (fs.statSync(path.join(target, relative)).mode & 0o777) === modes.get(relative)) &&
      fs.readFileSync(path.join(target, ...relative.split("/"))).equals(expected)
    )
  })
}

function pruneEmptyDirectories(directory) {
  if (!fs.existsSync(directory)) return
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const child = path.join(directory, entry.name)
    pruneEmptyDirectories(child)
    if (fs.readdirSync(child).length === 0) fs.rmdirSync(child)
  }
}

/** Mirror `files` into `target`: write what differs, remove what the set lacks. */
function mirrorTree(target, files, { replaceWhole = false, modes } = {}) {
  if (treeMatches(target, files, modes)) return false
  if (replaceWhole) fs.rmSync(target, { recursive: true, force: true })
  for (const [relative, bytes] of files) {
    const file = path.join(target, ...relative.split("/"))
    writeIfChanged(file, bytes)
    fs.chmodSync(file, modes?.get(relative) ?? 0o644)
  }
  for (const relative of listFiles(target)) {
    if (!files.has(relative)) fs.rmSync(path.join(target, ...relative.split("/")), { force: true })
  }
  pruneEmptyDirectories(target)
  return true
}

/** Sections a Capacitor build stages: everything but the installer-staged plugins. */
export const WEB_SECTIONS = Object.freeze(
  Object.keys(PLUGIN_ARTIFACT_SECTIONS).filter((name) => name !== "desktopPlugins")
)

/**
 * Derive the host-staged `public/_cognia/builtin-plugins/` file map from a
 * verified `builtinChunks` section.
 *
 * 1. Deduplicates `<id>/resources/<manifest.main>` whenever it is byte-identical
 *    to `<id>/<sha256>.cjs`: `PluginLoader.loadFrontendModule` and
 *    `loadPluginEntry` already route `manifest.main` through `asset.url`
 *    (`/_cognia/builtin-plugins/<id>/<sha256>.cjs`), so staging both copies
 *    wastes ~6.18 MiB across Web, Tauri, and Mobile.
 * 2. When `mobile: true`, omits chunks and resources for built-ins whose
 *    effective mobile compatibility (`mobile ?? browser`) is `"blocked"`,
 *    keeping desktop-only built-in bundles out of Capacitor packages while
 *    leaving the catalog index intact for discovery/compatibility badges.
 */
export function filterHostBuiltinChunks(builtinChunks, builtinIndexBytes, { mobile = false } = {}) {
  const index = builtinIndexBytes ? JSON.parse(builtinIndexBytes.toString("utf8")) : null
  const entries = index?.entries ?? {}
  const blockedIds = new Set()
  const duplicateMainPaths = new Set()

  for (const [id, entry] of Object.entries(entries)) {
    const compat = entry?.manifest?.runtimeCompatibility
    const effectiveMobile = compat?.mobile ?? compat?.browser
    if (mobile && effectiveMobile?.availability === "blocked") {
      blockedIds.add(id)
      continue
    }
    const rawMain = entry?.manifest?.main
    const sha = entry?.asset?.sha256
    if (typeof rawMain === "string" && typeof sha === "string") {
      const normalizedMain = rawMain.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
      const chunkKey = `${id}/${sha}.cjs`
      const mainResourceKey = `${id}/resources/${normalizedMain}`
      const chunkBytes = builtinChunks.get(chunkKey)
      const mainBytes = builtinChunks.get(mainResourceKey)
      if (chunkBytes && mainBytes && chunkBytes.equals(mainBytes)) {
        duplicateMainPaths.add(mainResourceKey)
      }
    }
  }

  const filtered = new Map()
  for (const [relative, bytes] of builtinChunks) {
    const slash = relative.indexOf("/")
    const owner = slash > 0 ? relative.slice(0, slash) : relative
    if (blockedIds.has(owner)) continue
    if (duplicateMainPaths.has(relative)) continue
    filtered.set(relative, bytes)
  }
  return filtered
}

/**
 * Stage a verified set into `root`. `sections` limits which host copies are
 * written (all by default); the whole set is still verified. Returns the set
 * directory, where it came from, and the sections whose host copy changed.
 * `beforeWrite` can reject a promotion after comparing current Host inputs;
 * it is awaited under the writer mutex, after lease checks and before any
 * copy, with the identity of the buffers admitted by this invocation.
 */
export async function stagePluginArtifacts({
  root = repoRoot,
  from,
  env,
  produce,
  sections: only = Object.keys(PLUGIN_ARTIFACT_SECTIONS),
  mobile = false,
  profile,
  authoring,
  contractCatalog,
  hold = false,
  beforeWrite,
} = {}) {
  root = path.resolve(root)
  const { dir, source } = await resolvePluginArtifactSet({ root, from, env, produce })
  const sections = readPluginArtifactSet(dir)
  const manifest = sections.manifest
  profile ??= readProductProfile(root)
  authoring ??= readHostAuthoringIdentity(root)
  contractCatalog ??= JSON.parse(fs.readFileSync(path.join(root, "packages/plugin-contract/contract/catalog.json"), "utf8"))
  verifyPluginArtifactContract({ manifest, sections, profile, authoring, contractCatalog })
  const artifactSha256 = sha256(sections.manifestBytes)
  const hostFilesBySection = Object.fromEntries(
    Object.keys(PLUGIN_ARTIFACT_SECTIONS).map((name) => [
      name,
      name === "builtinChunks"
        ? filterHostBuiltinChunks(sections.builtinChunks, sections.builtinIndex.get(""), { mobile })
        : sections[name],
    ])
  )
  const sectionModes = Object.fromEntries(Object.entries(PLUGIN_ARTIFACT_SECTIONS).map(([name, section]) => [name, new Map([...sections[name].keys()].map((relative) => [relative, manifest.modes[relative ? `${section.set}/${relative}` : section.set]]))]))
  return withPluginArtifactLock(root, async (accessDirectory) => {
  const active = activePluginArtifactLeases(accessDirectory)
  const needsWrite = Object.entries(PLUGIN_ARTIFACT_SECTIONS).some(([name, section]) => {
    if (!only.includes(name)) return false
    const target = path.join(root, ...section.host.split("/"))
    if (section.kind === "tree") return !treeMatches(target, hostFilesBySection[name], sectionModes[name])
    return !fs.existsSync(target) || !fs.readFileSync(target).equals(hostFilesBySection[name].get(""))
  })
  if (active.some((lease) => lease.artifactSha256 !== artifactSha256) || (active.length && needsWrite))
    throw new Error("artifact_in_use: active compilation or resource copy owns the generated plugin inputs; use an isolated checkout")
  await beforeWrite?.({ accessDirectory, artifactSha256 })
  // Freeze the exact buffers that passed admission. A subsequent producer or
  // external writer can no longer alter the selected set during compilation.
  const immutableDir = path.join(root, ".cache/plugin-artifact-sets", artifactSha256)
  if (fs.existsSync(immutableDir)) {
    const cached = readPluginArtifactSet(immutableDir)
    if (!cached.manifestBytes.equals(sections.manifestBytes)) throw new Error("Immutable plugin artifact cache was modified")
  } else {
    const staged = `${immutableDir}.preparing-${process.pid}`
    fs.mkdirSync(staged, { recursive: true })
    try {
      for (const [name, section] of Object.entries(PLUGIN_ARTIFACT_SECTIONS))
        for (const [relative, bytes] of sections[name]) {
          const file = path.join(staged, section.set, relative)
          writeIfChanged(file, bytes); fs.chmodSync(file, sectionModes[name].get(relative))
        }
      writeIfChanged(path.join(staged, PLUGIN_ARTIFACT_MANIFEST), sections.manifestBytes)
      fs.renameSync(staged, immutableDir)
    } finally { fs.rmSync(staged, { recursive: true, force: true }) }
  }
  const changed = []
  for (const [name, section] of Object.entries(PLUGIN_ARTIFACT_SECTIONS)) {
    if (!only.includes(name)) continue
    const target = path.join(root, ...section.host.split("/"))
    if (section.kind === "file") {
      const bytes = hostFilesBySection[name].get("")
      const current = fs.existsSync(target) ? fs.readFileSync(target) : null
      if (!current?.equals(bytes)) {
        writeIfChanged(target, bytes)
        changed.push(name)
      }
    } else if (mirrorTree(target, hostFilesBySection[name], { replaceWhole: section.replaceWhole, modes: sectionModes[name] })) {
      changed.push(name)
    }
  }
  const receiptPath = path.join(accessDirectory, "receipt.json")
  const previous = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, "utf8")) : undefined
  const stagedSections = [...new Set([...(previous?.artifactSha256 === artifactSha256 ? previous.sections : []), ...only])].sort()
  writeIfChanged(receiptPath, JSON.stringify({ schema: 1, artifactSha256, sections: stagedSections, immutableDir: path.relative(root, immutableDir).replaceAll(path.sep, "/") }) + "\n")
  return { dir, immutableDir, source, changed, artifactSha256, ...(hold ? { release: createPluginArtifactLease(accessDirectory, artifactSha256) } : {}) }
  })
}

function argument(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { dir, source, changed } = await stagePluginArtifacts({
      from: argument("--from"),
      ...(process.argv.includes("--web-only") ? { sections: WEB_SECTIONS } : {}),
      ...(process.argv.includes("--mobile") ? { mobile: true } : {}),
    })
    console.log(
      `[plugin-artifacts] staged ${source} set ${path.relative(repoRoot, dir) || dir}` +
        (changed.length ? ` (updated: ${changed.join(", ")})` : " (unchanged)")
    )
  } catch (error) {
    console.error(`[plugin-artifacts] ${error.message}`)
    process.exitCode = 1
  }
}
