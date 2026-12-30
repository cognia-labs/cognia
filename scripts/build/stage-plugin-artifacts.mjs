#!/usr/bin/env node
// Stage a plugin artifact set (`plugin-artifact-format.mjs`) into the host
// tree: the browser built-in chunks and icons under `public/_cognia/`, the
// installer-staged plugins under `src-tauri/resources/plugins/`, and the three
// generated catalogs the app imports. This is the only plugin step of
// `predev` / `prebuild` / `mobile:prepare`; the build reads first-party
// plugins through it, never through plugin source.
//
// `--web-only` skips the installer section. `--mobile` stages what a
// Capacitor build ships (`MOBILE_STAGING`): no installer section, and no
// built-in bundles whose mobile compatibility is `blocked`.
//
// Where the set comes from, in order
// (docs/plans/2026-12-04-plugins-p4-host-adoption.md §3.5):
//   1. `--from <dir>` or `COGNIA_PLUGIN_ARTIFACTS=<dir>`: a set produced
//      elsewhere (another checkout, a CI artifact, a Docker context).
//   2. The source lane, only when asked for with `--source` or
//      `COGNIA_PLUGIN_ARTIFACTS_SOURCE=1`: the set is produced from this
//      checkout's `plugins/` into `.cache/plugin-artifacts/` (incremental).
//   3. Otherwise the release pinned in integrations/cognia-plugins.json,
//      fetched and verified by fetch-plugin-artifacts.mjs. Plugin sources in
//      the checkout are not read; when they differ from the pinned release's,
//      a warning says the build uses the release.
// None of them falls back to another: a set that cannot be had stops the
// build and says how to provide one.
//
// A set from 1 or 2 is usually not a release: unless its manifest is the
// pinned release's, staging labels it with the sources it was built from
// (repository, revision, source tree digest), on the console and in the
// receipt. With `COGNIA_PLUGIN_ARTIFACTS_REQUIRE_RELEASE=1` (release builds
// and images) such a set is refused instead.
//
// Every file is verified against the set's manifest before anything is
// written, so a truncated or tampered set changes nothing in the host tree.

import { execFileSync } from "node:child_process"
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
import { assertArtifactIdentity, verifyStagedPluginArtifactContract } from "./plugin-artifact-contract.mjs"
import { activePluginArtifactLeases, createPluginArtifactLease, withPluginArtifactLock } from "./plugin-artifact-lease.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

/** Environment variable naming a prebuilt set directory. */
export const PLUGIN_ARTIFACTS_ENV = "COGNIA_PLUGIN_ARTIFACTS"

/** Environment variable that selects the source lane when set to `1`. */
export const PLUGIN_ARTIFACTS_SOURCE_ENV = "COGNIA_PLUGIN_ARTIFACTS_SOURCE"

/** Environment variable that, set to `1`, refuses every set but the pinned release. */
export const PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV = "COGNIA_PLUGIN_ARTIFACTS_REQUIRE_RELEASE"

/** Where the source lane writes its set. */
export const LOCAL_ARTIFACT_DIR = path.join(".cache", "plugin-artifacts")

const PRODUCTION_LOCK = path.join(".cache", "plugin-artifact-production")
const warn = (message) => console.warn(`[plugin-artifacts] ${message}`)

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Decide where the set comes from and read it (the order is in the header).
 * Returns the verified bytes as `sections`; everything after this reads those
 * buffers, never the set directory again. `pin` is set for the pinned release
 * lane; `release` is the pinned tag whenever the set is that release, from
 * any lane, and `null` for a set that is not.
 *
 * `cachedOnly` (a JavaScript-only CLI build) builds and downloads nothing:
 * the pinned release must already be in the cache, the source lane's set
 * already produced. `produce` and `fetchRelease` replace the producer and the
 * fetcher; both are imported lazily, so a checkout without the producer (or
 * without `plugins/`) never loads it.
 */
export async function resolvePluginArtifactSet({
  root = repoRoot,
  from,
  env = process.env,
  source = env[PLUGIN_ARTIFACTS_SOURCE_ENV] === "1",
  cachedOnly = false,
  produce,
  fetchRelease,
  log,
} = {}) {
  // Imported here, never statically: the fetcher imports this module for its
  // set reader, and an import back would leave its command's top-level await
  // waiting on itself.
  const release = await import("./fetch-plugin-artifacts.mjs")
  const explicit = from ?? env[PLUGIN_ARTIFACTS_ENV]
  if (explicit) {
    // A link to a set, such as .cache/plugin-artifact-releases/current, names
    // its target; links inside the set are still refused by the reader.
    const named = path.resolve(root, explicit)
    const dir = fs.existsSync(named) ? fs.realpathSync(named) : named
    const resolved = { dir, source: "external", sections: readPluginArtifactSet(dir) }
    return { ...resolved, release: admitUnpinnedSet({ root, env, release, resolved, log: log ?? warn }) }
  }
  if (source) {
    const resolved = await producePluginArtifactSet({ root, cachedOnly, produce })
    return { ...resolved, release: admitUnpinnedSet({ root, env, release, resolved, log: log ?? warn }) }
  }
  let pin
  try {
    pin = release.readPluginReleasePin(root)
  } catch (error) {
    throw new Error(
      `No plugin artifact set: ${error.message}. Pin a release with \`pnpm cognia-plugins:pin <tag>\`, ` +
        `point ${PLUGIN_ARTIFACTS_ENV} (or --from) at a set, or produce one from plugins/ with ${PLUGIN_ARTIFACTS_SOURCE_ENV}=1 (or --source).`
    )
  }
  await warnOnDivergentPluginSources(root, pin, log ?? warn)
  const fetchSet = fetchRelease ?? release.fetchPluginArtifacts
  // The fetcher verifies the set with the reader as its last step; keep the
  // bytes it read rather than reading the cache directory a second time.
  let sections
  const { dir } = await fetchSet({
    root,
    pin,
    env,
    offline: cachedOnly,
    ...(log ? { log } : {}),
    verifySet: (directory) => {
      sections = readPluginArtifactSet(directory)
    },
  })
  return { dir, source: "pinned", pin, release: pin.tag, sections: sections ?? readPluginArtifactSet(dir) }
}

/**
 * An explicit or produced set: the pinned tag when its manifest is the pinned
 * release's, otherwise `null` after labelling it with the sources it was built
 * from, or refusing it when the build requires the release.
 */
function admitUnpinnedSet({ root, env, release, resolved, log }) {
  let pin
  let pinProblem
  try {
    pin = release.readPluginReleasePin(root)
  } catch (error) {
    pinProblem = error.message
  }
  if (pin && sha256(resolved.sections.manifestBytes) === pin.set.manifestSha256) return pin.tag
  const { repository, revision, sourceTreeSha256 } = resolved.sections.manifest.source ?? {}
  const where = resolved.source === "produced" ? "the set produced from plugins/" : `the set at ${resolved.dir}`
  const label =
    `${where} is not ${pin ? `the pinned release ${pin.repository}@${pin.tag}` : `a pinned release (${pinProblem})`}: ` +
    `built from ${repository}@${String(revision).slice(0, 10)}, source tree ${String(sourceTreeSha256).slice(0, 12)}`
  if (env[PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV] === "1")
    throw new Error(`${label}. This build ships only the pinned release (${PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV}=1).`)
  log(`unreleased plugin set: ${label}`)
  return null
}

/** The source lane: produce from `plugins/`, or with `cachedOnly` read what it last produced. */
async function producePluginArtifactSet({ root, cachedOnly, produce }) {
  const outDir = path.join(root, LOCAL_ARTIFACT_DIR)
  const productionLock = path.join(root, PRODUCTION_LOCK)
  if (cachedOnly) {
    if (!fs.existsSync(path.join(outDir, PLUGIN_ARTIFACT_MANIFEST)))
      throw new Error(
        `The source lane has produced no set in ${LOCAL_ARTIFACT_DIR}; run \`${PLUGIN_ARTIFACTS_SOURCE_ENV}=1 pnpm plugin:builtin:build\` first`
      )
    const sections = await withPluginArtifactLock(productionLock, async () => readPluginArtifactSet(outDir))
    return { dir: outDir, source: "produced", sections }
  }
  const pluginsRoot = path.join(root, "plugins")
  if (!fs.existsSync(pluginsRoot))
    throw new Error(`The source lane produces the set from plugins/, which ${root} does not have`)
  const run = produce ?? (await import("../plugin/artifacts/produce.mjs")).producePluginArtifacts
  // Read the set before the production lock is released: the next
  // producer starts by removing this directory's manifest and rewrites its
  // files, so a set read afterwards can be missing or another build's.
  const sections = await withPluginArtifactLock(productionLock, async () => {
    await run({ root, pluginsRoot, outDir })
    return readPluginArtifactSet(outDir)
  })
  return { dir: outDir, source: "produced", sections }
}

/**
 * The producer's `pluginSourceTreeSha256`, computed in a process of its own.
 * Loading the producer installs a TypeScript loader in the whole process, and
 * under Bun 1.4.0, which builds the CLI, `createRequire` then finds nothing
 * outside the working directory's packages.
 */
export function isolatedPluginSourceTree(pluginsRoot) {
  const producer = new URL("../plugin/artifacts/produce.mjs", import.meta.url).href
  const script = `import(${JSON.stringify(producer)}).then((producer) =>
    process.stdout.write(producer.pluginSourceTreeSha256(${JSON.stringify(pluginsRoot)})))`
  return execFileSync(process.execPath, ["-e", script], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/**
 * Until plugin sources leave this repository (P5), `plugins/` is a frozen
 * copy of the pinned release's sources. When it is not, the build still uses
 * the release; say so, because edits there do not reach it.
 */
async function warnOnDivergentPluginSources(root, pin, log) {
  const pluginsRoot = path.join(root, "plugins")
  if (!fs.existsSync(pluginsRoot)) return
  let tree
  try {
    tree = isolatedPluginSourceTree(pluginsRoot)
  } catch (error) {
    log(`could not compare plugins/ with the sources of ${pin.repository}@${pin.tag}: ${error.message}`)
    return
  }
  if (tree !== pin.sourceTreeSha256)
    log(
      `plugins/ differs from the sources of ${pin.repository}@${pin.tag}; this build uses the release, not those edits. ` +
        `Plugin changes land in ${pin.repository} and reach integrations/cognia-plugins.json as a new release; ` +
        `to try edits here first, set ${PLUGIN_ARTIFACTS_SOURCE_ENV}=1.`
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
  // Walk each directory once, rejecting links before opening any files. Require
  // actual membership too, so case folding cannot alias a missing manifest path.
  const present = new Set(listFiles(dir, true))
  for (const [relative, digest] of Object.entries(listed)) {
    assertSetRelativePath(relative)
    const owner = sectionOf(relative)
    if (!owner) throw new Error(`Plugin artifact set lists ${relative}, which belongs to no section`)
    if (!present.delete(relative)) throw new Error(`Plugin artifact set is missing ${relative}`)
    const file = path.join(dir, relative)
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
  for (const relative of present) {
    if (relative !== PLUGIN_ARTIFACT_MANIFEST)
      throw new Error(`Plugin artifact set contains ${relative}, which its manifest does not list`)
  }
  return sections
}

function listFiles(directory, rejectLinks = false) {
  if (!fs.existsSync(directory)) return []
  const files = []
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (rejectLinks && entry.isSymbolicLink()) throw new Error(`Symlink in plugin artifact set: ${relative}`)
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

// Staging is one transaction over every changed host copy and the receipt.
// Each new copy is first built beside its target (`<target>.cognia-staging`),
// so a failed write (ENOSPC, a killed process) leaves the host tree as it
// was. The copies are then swapped in by rename, the old one kept as
// `<target>.cognia-previous` until all swaps and the receipt have landed. A
// journal in the access directory records an open swap; the next staging run
// (under the same writer mutex) rolls an interrupted one back to the complete
// previous version before it does anything else.
const STAGING_SUFFIX = ".cognia-staging"
const PREVIOUS_SUFFIX = ".cognia-previous"
const STAGING_JOURNAL = "staging-journal.json"
const RECEIPT = "receipt.json"

/**
 * `rename`, retried briefly on Windows, where an antivirus or indexer scan
 * holding a handle makes a rename fail transiently with EPERM/EACCES/EBUSY.
 */
function renameRetrying(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
    }
  }
}

function writeFileAtomically(file, bytes) {
  const pending = `${file}${STAGING_SUFFIX}`
  fs.writeFileSync(pending, bytes)
  renameRetrying(pending, file)
}

/**
 * Build `files` beside `target`. A file the live copy already holds with the
 * same bytes and mode is hard-linked, keeping its inode and mtime (watchers
 * and incremental caches see no change) and costing no extra disk; anything
 * else is written fresh.
 */
function prepareTree(target, files, modes) {
  const staging = `${target}${STAGING_SUFFIX}`
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })
  for (const [relative, bytes] of files) {
    const file = path.join(staging, ...relative.split("/"))
    const live = path.join(target, ...relative.split("/"))
    const mode = modes?.get(relative) ?? 0o644
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (
      fs.existsSync(live) &&
      fs.lstatSync(live).isFile() &&
      (process.platform === "win32" || (fs.statSync(live).mode & 0o777) === mode) &&
      fs.readFileSync(live).equals(bytes)
    ) {
      try {
        fs.linkSync(live, file)
        continue
      } catch {
        // A filesystem without hard links: fall through to a copy.
      }
    }
    fs.writeFileSync(file, bytes)
    fs.chmodSync(file, mode)
  }
  return staging
}

/** Every path a staging transaction can swap. */
function transactionTargets(root, accessDirectory) {
  return [
    ...Object.values(PLUGIN_ARTIFACT_SECTIONS).map((section) => path.join(root, ...section.host.split("/"))),
    path.join(accessDirectory, RECEIPT),
  ]
}

/**
 * Put back the previous copy of every swapped target, from what is on disk:
 * this runs both after an in-process failure and after a crash.
 */
function rollBackSwaps(entries) {
  for (const { target, hadPrevious } of [...entries].reverse()) {
    const previous = `${target}${PREVIOUS_SUFFIX}`
    if (hadPrevious) {
      // Without a `previous` the swap never began and the target is still old.
      if (fs.existsSync(previous)) {
        fs.rmSync(target, { recursive: true, force: true })
        renameRetrying(previous, target)
      }
    } else {
      // The target did not exist before: whatever is there is this transaction's.
      fs.rmSync(target, { recursive: true, force: true })
    }
    fs.rmSync(`${target}${STAGING_SUFFIX}`, { recursive: true, force: true })
  }
}

/**
 * Called under the writer mutex before a staging run. An open journal means a
 * swap was interrupted: roll it back to the complete previous version. Without
 * one, leftovers are a finished swap's backups or an abandoned preparation.
 */
function recoverInterruptedStaging(root, accessDirectory) {
  const journalPath = path.join(accessDirectory, STAGING_JOURNAL)
  if (fs.existsSync(journalPath)) {
    let journal
    try {
      journal = JSON.parse(fs.readFileSync(journalPath, "utf8"))
    } catch (error) {
      throw new Error(`Plugin artifact staging journal ${journalPath} is unreadable (${error.message}); restore the previous host copies by hand or remove the staged copies and the journal`)
    }
    if (journal?.schema !== 1 || !Array.isArray(journal.entries))
      throw new Error(`Plugin artifact staging journal ${journalPath} has an unknown shape`)
    rollBackSwaps(
      journal.entries.map((entry) => ({ target: path.join(root, ...entry.target.split("/")), hadPrevious: entry.hadPrevious === true }))
    )
    fs.rmSync(journalPath, { force: true })
  }
  for (const target of transactionTargets(root, accessDirectory))
    for (const suffix of [STAGING_SUFFIX, PREVIOUS_SUFFIX])
      fs.rmSync(`${target}${suffix}`, { recursive: true, force: true })
}

/**
 * Swap prepared copies (`{ target, staging }`) into place. Either every target
 * holds its new copy when this returns, or each holds its previous one and
 * the error is rethrown; a crash in between is rolled back by the next run.
 */
function commitSwaps(root, accessDirectory, artifactSha256, prepared) {
  const entries = prepared.map(({ target, staging }) => ({ target, staging, hadPrevious: fs.existsSync(target) }))
  const journalPath = path.join(accessDirectory, STAGING_JOURNAL)
  writeFileAtomically(
    journalPath,
    JSON.stringify({
      schema: 1,
      artifactSha256,
      entries: entries.map(({ target, hadPrevious }) => ({ target: path.relative(root, target).replaceAll(path.sep, "/"), hadPrevious })),
    }) + "\n"
  )
  try {
    for (const { target, staging, hadPrevious } of entries) {
      if (hadPrevious) renameRetrying(target, `${target}${PREVIOUS_SUFFIX}`)
      renameRetrying(staging, target)
    }
  } catch (error) {
    try {
      rollBackSwaps(entries)
      fs.rmSync(journalPath, { force: true })
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `Plugin artifact staging failed and could not restore the previous host copies; the next staging run restores them from ${journalPath}`
      )
    }
    throw error
  }
  // The commit point: from here on the new copies are the staged version.
  fs.rmSync(journalPath, { force: true })
  for (const { target } of entries) {
    try {
      fs.rmSync(`${target}${PREVIOUS_SUFFIX}`, { recursive: true, force: true })
    } catch {
      // The next staging run removes a finished swap's leftovers.
    }
  }
}

/** Sections a Capacitor build stages: everything but the installer-staged plugins. */
export const WEB_SECTIONS = Object.freeze(
  Object.keys(PLUGIN_ARTIFACT_SECTIONS).filter((name) => name !== "desktopPlugins")
)

/**
 * What a Capacitor build stages. `mobile:prepare` and every compiler wrapped
 * for `NEXT_PUBLIC_PLATFORM=mobile` use this one value, so a later re-stage
 * during compilation cannot put back what preparation filtered out.
 */
export const MOBILE_STAGING = Object.freeze({ sections: WEB_SECTIONS, mobile: true })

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
export function filterHostBuiltinChunks(
  builtinChunks,
  builtinIndexBytes,
  { mobile = false, pluginIcons, aliases = { icons: [], files: {} } } = {}
) {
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
  const shared = new Map()
  for (const [relative, bytes] of builtinChunks) {
    const slash = relative.indexOf("/")
    const owner = slash > 0 ? relative.slice(0, slash) : relative
    if (blockedIds.has(owner)) continue
    if (duplicateMainPaths.has(relative)) continue
    if (mobile && relative.startsWith(`${owner}/resources/`)) {
      const local = relative.slice(owner.length + "/resources/".length)
      const entry = entries[owner]
      if (
        local === "assets/icon.png" &&
        entry?.manifest?.icon === local &&
        pluginIcons?.get(`${owner}/${local}`)?.equals(bytes)
      ) {
        aliases.icons.push(owner)
        continue
      }
      const key = mobileSharedResourceKey(entry, relative, local, bytes)
      if (key) {
        const existing = shared.get(key)
        if (existing && filtered.get(existing).equals(bytes)) {
          aliases.files[relative] = existing
          continue
        }
        shared.set(key, relative)
      }
    }
    filtered.set(relative, bytes)
  }
  return filtered
}

// Keep the logical owner and its hash in the catalog. Share only immutable
// chunks, sibling icon clones, and styles independent of their source URL.
function mobileSharedResourceKey(entry, relative, local, bytes) {
  if (/^dist\/chunks\/[\w.-]+\.cjs$/.test(local)) {
    const hash = entry?.asset?.entryHashes?.[local]
    if (hash) return `chunk:${hash}`
  }
  if (/^icons\/[\w.-]+\.clone\.svg$/.test(local)) {
    return `${path.posix.dirname(relative)}:${sha256(bytes)}`
  }
  if (
    local === "dist/plugin.css" &&
    entry?.manifest?.styles === local &&
    !/url\s*\(|@import|image-set\s*\(|\\/i.test(bytes.toString("utf8"))
  ) {
    return `style:${sha256(bytes)}`
  }
}

/**
 * Stage a verified set into `root`. `sections` limits which host copies are
 * written (all by default); the whole set is still verified. Returns the set
 * directory, where it came from (and the pin, for the pinned release), and the
 * sections whose host copy changed.
 * `beforeWrite` can reject a promotion after comparing current Host inputs;
 * it is awaited under the writer mutex, after lease checks and before any
 * copy, with the identity of the buffers admitted by this invocation.
 */
export async function stagePluginArtifacts({
  root = repoRoot,
  from,
  env,
  source,
  cachedOnly,
  produce,
  fetchRelease,
  log,
  sections: only = Object.keys(PLUGIN_ARTIFACT_SECTIONS),
  mobile = false,
  profile,
  authoring,
  contractCatalog,
  hostExports,
  hold = false,
  development = false,
  beforeWrite,
} = {}) {
  root = path.resolve(root)
  const activeEnv = env ?? process.env
  if (!from && !source && !hold && !beforeWrite && activeEnv.COGNIA_PLUGIN_ACTIVE_LEASE) {
    try {
      const inherited = JSON.parse(activeEnv.COGNIA_PLUGIN_ACTIVE_LEASE)
      const receiptPath = path.join(root, ".cache/plugin-artifact-access", RECEIPT)
      if (
        inherited?.root === root &&
        Boolean(inherited.mobile) === Boolean(mobile) &&
        typeof inherited.artifactSha256 === "string" &&
        fs.existsSync(receiptPath)
      ) {
        const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"))
        if (
          receipt.artifactSha256 === inherited.artifactSha256 &&
          Boolean(receipt.mobile) === Boolean(mobile) &&
          only.every((section) => receipt.sections?.includes(section))
        ) {
          return {
            dir: path.join(root, receipt.immutableDir),
            immutableDir: path.join(root, receipt.immutableDir),
            source: "inherited",
            releaseTag: receipt.release ?? null,
            changed: [],
            artifactSha256: receipt.artifactSha256,
            mobileResources: receipt.mobileResources,
          }
        }
      }
    } catch {}
  }
  const resolved = await resolvePluginArtifactSet({ root, from, env, source, cachedOnly, produce, fetchRelease, log })
  const { dir, sections, pin } = resolved
  const manifest = sections.manifest
  await verifyStagedPluginArtifactContract({ root, sections, development, profile, authoring, contractCatalog, hostExports })
  const artifactSha256 = sha256(sections.manifestBytes)
  const mobileResources = mobile ? { icons: [], files: {} } : undefined
  const hostFilesBySection = Object.fromEntries(
    Object.keys(PLUGIN_ARTIFACT_SECTIONS).map((name) => [
      name,
      name === "builtinChunks"
        ? filterHostBuiltinChunks(sections.builtinChunks, sections.builtinIndex.get(""), {
            mobile,
            pluginIcons: only.includes("pluginIcons") ? sections.pluginIcons : undefined,
            aliases: mobileResources,
          })
        : sections[name],
    ])
  )
  const sectionModes = Object.fromEntries(Object.entries(PLUGIN_ARTIFACT_SECTIONS).map(([name, section]) => [name, new Map([...sections[name].keys()].map((relative) => [relative, manifest.modes[relative ? `${section.set}/${relative}` : section.set]]))]))
  return withPluginArtifactLock(root, async (accessDirectory) => {
  recoverInterruptedStaging(root, accessDirectory)
  const active = activePluginArtifactLeases(accessDirectory)
  // With no active readers the staging loop itself decides what changed. Only
  // a competing reader needs this preflight before we may run beforeWrite.
  const needsWrite = active.length > 0 && Object.entries(PLUGIN_ARTIFACT_SECTIONS).some(([name, section]) => {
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
  const prepared = []
  try {
    for (const [name, section] of Object.entries(PLUGIN_ARTIFACT_SECTIONS)) {
      if (!only.includes(name)) continue
      const target = path.join(root, ...section.host.split("/"))
      if (section.kind === "file") {
        const bytes = hostFilesBySection[name].get("")
        if (fs.existsSync(target) && fs.readFileSync(target).equals(bytes)) continue
        const staging = `${target}${STAGING_SUFFIX}`
        prepared.push({ target, staging })
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(staging, bytes)
      } else {
        if (treeMatches(target, hostFilesBySection[name], sectionModes[name])) continue
        prepared.push({ target, staging: `${target}${STAGING_SUFFIX}` })
        fs.mkdirSync(path.dirname(target), { recursive: true })
        prepareTree(target, hostFilesBySection[name], sectionModes[name])
      }
      changed.push(name)
    }
    const receiptPath = path.join(accessDirectory, RECEIPT)
    const previous = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, "utf8")) : undefined
    const sameReceiptVariant = previous?.artifactSha256 === artifactSha256 && Boolean(previous?.mobile) === Boolean(mobile)
    const stagedSections = [...new Set([...(sameReceiptVariant ? previous.sections : []), ...only])].sort()
    // Which release this is, or (`release: null`) the sources an unreleased set was built from.
    const { repository, revision, sourceTreeSha256 } = manifest.source ?? {}
    const receipt = Buffer.from(JSON.stringify({ schema: 1, artifactSha256, mobile: Boolean(mobile), mobileResources, sections: stagedSections, immutableDir: path.relative(root, immutableDir).replaceAll(path.sep, "/"), release: resolved.release ?? null, source: { repository, revision, sourceTreeSha256 } }) + "\n")
    if (!fs.existsSync(receiptPath) || !fs.readFileSync(receiptPath).equals(receipt)) {
      // The receipt lands last, so it never names copies that are not in place.
      prepared.push({ target: receiptPath, staging: `${receiptPath}${STAGING_SUFFIX}` })
      fs.writeFileSync(`${receiptPath}${STAGING_SUFFIX}`, receipt)
    }
  } catch (error) {
    for (const { staging } of prepared) fs.rmSync(staging, { recursive: true, force: true })
    throw error
  }
  if (prepared.length) commitSwaps(root, accessDirectory, artifactSha256, prepared)
  return { dir, immutableDir, source: resolved.source, ...(pin ? { pin } : {}), releaseTag: resolved.release ?? null, changed, artifactSha256, mobileResources, ...(hold ? { release: createPluginArtifactLease(accessDirectory, artifactSha256) } : {}) }
  })
}

function argument(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { dir, source, pin, releaseTag, changed } = await stagePluginArtifacts({
      from: argument("--from"),
      ...(process.argv.includes("--source") ? { source: true } : {}),
      ...(process.argv.includes("--web-only") ? { sections: WEB_SECTIONS } : {}),
      ...(process.argv.includes("--mobile") ? MOBILE_STAGING : {}),
    })
    console.log(
      `[plugin-artifacts] staged ${pin ? `${pin.repository}@${pin.tag}` : `${source} set ${path.relative(repoRoot, dir) || dir} (${releaseTag ? `the pinned ${releaseTag}` : "unreleased"})`}` +
        (changed.length ? ` (updated: ${changed.join(", ")})` : " (unchanged)")
    )
  } catch (error) {
    console.error(`[plugin-artifacts] ${error.message}`)
    process.exitCode = 1
  }
}
