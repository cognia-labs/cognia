#!/usr/bin/env node
// Fetch the plugin artifact set Cognia pins in integrations/cognia-plugins.json:
// one release of cognia-labs/cognia-plugins, downloaded once into
// `.cache/plugin-artifact-releases/<archive sha256>/` and verified before use
// (docs/plans/2026-12-04-plugins-p4-host-adoption.md §3.3).
//
//   node scripts/build/fetch-plugin-artifacts.mjs [--print-dir]
//
// prints the verified set directory (`--print-dir`: only the directory on
// stdout, progress on stderr, for scripts). The directory is also reachable
// as `.cache/plugin-artifact-releases/current`, a link to the set fetched
// last, which the compose files default their `plugin-artifacts` build
// context to.
//
// 1. A cached set whose manifest has the pinned digest and whose files all
//    pass the set reader staging uses is returned as is, offline.
// 2. Otherwise the archive (a cached copy if it still matches, else a
//    download) must have the pinned size and SHA-256. A download aborts after
//    `idleMs` without data or `attemptMs` in all, resumes with an HTTP Range
//    request, and is tried `attempts` times.
// 3. The archive is unpacked in process, beside the cache: regular files
//    only, all under `plugin-artifacts/`, plain relative paths, mode 0644 or
//    0755, no duplicates, within the pinned file count and unpacked size. The
//    result must carry the pinned manifest digest, source revision and tree,
//    kit and profile, match its manifest's modes and pass the set reader; only
//    then is it renamed into place.
// `offline` (what a JavaScript-only CLI build asks for) stops before step 2's
// download: only a cached set or a cached archive is used.
// A failure leaves the previous cache as it was and never falls back to
// another release or to plugin sources. `COGNIA_PLUGIN_ARTIFACTS_MIRROR`
// replaces `https://github.com/<repository>/releases/download` with a base
// that serves `<tag>/<asset>`; the pinned digests still decide what is used.

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { PLUGIN_ARTIFACT_MANIFEST, assertSetRelativePath } from "./plugin-artifact-format.mjs"
import { withSqliteMutex } from "./plugin-artifact-lease.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

export const PLUGIN_RELEASE_PIN = "integrations/cognia-plugins.json"
export const PLUGIN_RELEASE_CACHE = path.join(".cache", "plugin-artifact-releases")
/** A link to the set fetched last: a stable path for Docker build contexts. */
export const PLUGIN_RELEASE_CURRENT = path.join(PLUGIN_RELEASE_CACHE, "current")
export const PLUGIN_ARTIFACTS_MIRROR_ENV = "COGNIA_PLUGIN_ARTIFACTS_MIRROR"
/** The directory every release archive holds the set under. */
export const RELEASE_ARCHIVE_ROOT = "plugin-artifacts"
export const DOWNLOAD_TIMEOUTS = Object.freeze({
  idleMs: 60_000,
  attemptMs: 600_000,
  attempts: 3,
})
/** Upper bounds a reviewed pin may declare. */
const PIN_LIMITS = Object.freeze({
  bytes: 1024 ** 3,
  unpackedBytes: 2 * 1024 ** 3,
  files: 200_000,
})
/** How long a second process waits for another one downloading the same release. */
const FETCH_WAIT_MS = 30 * 60_000
const HEX64 = /^[a-f0-9]{64}$/
const SHIPPING_MODES = [0o644, 0o755]

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** Throw unless `pin` is a complete, well-formed release pin; returns it. */
export function validatePluginReleasePin(pin) {
  const invalid = (field) => {
    throw new Error(`Invalid ${PLUGIN_RELEASE_PIN}: ${field}`)
  }
  if (!pin || typeof pin !== "object") invalid("not an object")
  if (!/^[\w.-]+\/[\w.-]+$/.test(pin.repository ?? "")) invalid("repository")
  if (!/^v\d+\.\d+\.\d+$/.test(pin.tag ?? "")) invalid("tag")
  if (!/^[a-f0-9]{40}$/.test(pin.revision ?? "")) invalid("revision")
  for (const [field, value] of [
    ["sourceTreeSha256", pin.sourceTreeSha256],
    ["release.sha256", pin.release?.sha256],
    ["archive.sha256", pin.archive?.sha256],
    ["set.manifestSha256", pin.set?.manifestSha256],
    ["authoring.kitSha256", pin.authoring?.kitSha256],
    ["profile.sha256", pin.profile?.sha256],
  ])
    if (!HEX64.test(value ?? "")) invalid(field)
  if (pin.archive.name !== `cognia-plugin-artifacts-${pin.tag}.tar.gz`) invalid("archive.name")
  for (const [field, limit] of Object.entries(PIN_LIMITS)) {
    const value = pin.archive[field]
    if (!Number.isSafeInteger(value) || value <= 0 || value > limit) invalid(`archive.${field}`)
  }
  return pin
}

export function readPluginReleasePin(root = repoRoot) {
  const file = path.join(root, PLUGIN_RELEASE_PIN)
  if (!fs.existsSync(file)) throw new Error(`No plugin release pin: ${PLUGIN_RELEASE_PIN} does not exist`)
  return validatePluginReleasePin(JSON.parse(fs.readFileSync(file, "utf8")))
}

/** The URL the pinned archive is downloaded from. */
export function releaseArchiveUrl(pin, env = process.env) {
  return releaseAssetUrl(pin, pin.archive.name, env)
}

/** The URL of the asset `name` of the release `{ repository, tag }`. */
export function releaseAssetUrl({ repository, tag }, name, env = process.env) {
  const base = (env[PLUGIN_ARTIFACTS_MIRROR_ENV] || `https://github.com/${repository}/releases/download`).replace(/\/+$/, "")
  const url = new URL(`${base}/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`)
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error(`${PLUGIN_ARTIFACTS_MIRROR_ENV} must be an https URL (or http on this machine): ${base}`)
  return url
}

/**
 * Download `url` into `file` (appending to what an earlier attempt left),
 * until it holds exactly `bytes` bytes.
 */
export async function downloadReleaseArchive({ url, file, bytes, env = process.env, fetchImpl = fetch, timeouts = DOWNLOAD_TIMEOUTS, log = () => {} }) {
  const { idleMs, attemptMs, attempts } = { ...DOWNLOAD_TIMEOUTS, ...timeouts }
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let have = fs.existsSync(file) ? fs.statSync(file).size : 0
    if (have > bytes) {
      fs.rmSync(file, { force: true })
      have = 0
    }
    if (have === bytes) return
    const controller = new AbortController()
    const total = globalThis.setTimeout(() => controller.abort(new Error(`no complete download within ${attemptMs / 1000} s`)), attemptMs)
    let idle
    const resetIdle = () => {
      globalThis.clearTimeout(idle)
      idle = globalThis.setTimeout(() => controller.abort(new Error(`no data for ${idleMs / 1000} s`)), idleMs)
    }
    resetIdle()
    let descriptor
    try {
      const token = env?.GITHUB_TOKEN || env?.GH_TOKEN
      const isGitHubHost = /^(?:api\.)?github\.com$/i.test(new URL(url).hostname)
      const headers = {
        ...(have > 0 ? { range: `bytes=${have}-` } : {}),
        ...(token && isGitHubHost ? { authorization: `Bearer ${token}` } : {}),
      }
      const response = await fetchImpl(url, {
        signal: controller.signal,
        redirect: "follow",
        headers,
      })
      if (response.status === 206 && have > 0) {
        const start = /^bytes (\d+)-/.exec(response.headers.get("content-range") ?? "")?.[1]
        if (Number(start) !== have) throw new Error(`the server resumed at byte ${start}, not ${have}`)
      } else if (response.status === 200) {
        have = 0
      } else {
        throw new Error(`HTTP ${response.status}`)
      }
      descriptor = fs.openSync(file, have > 0 ? "a" : "w")
      for await (const chunk of response.body) {
        resetIdle()
        if (have + chunk.length > bytes) throw new Error(`the archive is larger than the pinned ${bytes} bytes`)
        fs.writeSync(descriptor, chunk)
        have += chunk.length
      }
      if (have !== bytes) throw new Error(`the download ended after ${have} of ${bytes} bytes`)
      return
    } catch (error) {
      lastError = controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error
      if (/larger than the pinned/.test(lastError.message)) {
        fs.rmSync(file, { force: true })
        break
      }
      if (attempt < attempts) log(`download attempt ${attempt} failed (${lastError.message}); resuming`)
    } finally {
      globalThis.clearTimeout(total)
      globalThis.clearTimeout(idle)
      if (descriptor !== undefined) fs.closeSync(descriptor)
    }
  }
  throw new Error(`Could not download ${url}: ${lastError.message}`)
}

function headerString(header, start, length) {
  const end = header.indexOf(0, start)
  return header.toString("utf8", start, end === -1 || end > start + length ? start + length : end)
}

function headerNumber(header, start, length, label) {
  const text = headerString(header, start, length).trim()
  if (!/^[0-7]+$/.test(text)) throw new Error(`Plugin release archive has an invalid ${label} field`)
  return Number.parseInt(text, 8)
}

/**
 * Unpack a release archive (a gzip'd ustar of regular files under
 * `plugin-artifacts/`) into `outDir`, which must not exist yet. Returns each
 * set-relative path with its mode.
 */
export function extractReleaseArchive(archive, { outDir, unpackedBytes, files }) {
  let tar
  try {
    tar = gunzipSync(archive, { maxOutputLength: unpackedBytes })
  } catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE")
      throw new Error(`Plugin release archive unpacks to more than the pinned ${unpackedBytes} bytes`)
    throw new Error(`Plugin release archive is not a valid gzip stream: ${error.message}`)
  }
  fs.mkdirSync(outDir)
  const modes = new Map()
  let offset = 0
  let ended = false
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      if (!tar.subarray(offset).every((byte) => byte === 0))
        throw new Error("Plugin release archive has data after its end marker")
      ended = true
      break
    }
    let checksum = 0
    for (let index = 0; index < 512; index++) checksum += index >= 148 && index < 156 ? 0x20 : header[index]
    if (checksum !== headerNumber(header, 148, 8, "checksum"))
      throw new Error("Plugin release archive has a corrupt entry header")
    if (headerString(header, 257, 6) !== "ustar") throw new Error("Plugin release archive is not a ustar archive")
    const type = header[156]
    const prefix = headerString(header, 345, 155)
    const name = prefix ? `${prefix}/${headerString(header, 0, 100)}` : headerString(header, 0, 100)
    if (type !== 0x30 && type !== 0)
      throw new Error(`Plugin release archive entry ${name} is not a regular file`)
    if (!name.startsWith(`${RELEASE_ARCHIVE_ROOT}/`))
      throw new Error(`Plugin release archive entry ${name} is outside ${RELEASE_ARCHIVE_ROOT}/`)
    const relative = assertSetRelativePath(name.slice(RELEASE_ARCHIVE_ROOT.length + 1))
    const mode = headerNumber(header, 100, 8, "mode")
    if (!SHIPPING_MODES.includes(mode))
      throw new Error(`Plugin release archive entry ${relative} has mode ${mode.toString(8)}`)
    const size = headerNumber(header, 124, 12, "size")
    const start = offset + 512
    if (start + size > tar.length) throw new Error("Plugin release archive is truncated")
    if (modes.has(relative)) throw new Error(`Plugin release archive lists ${relative} twice`)
    if (modes.size >= files) throw new Error(`Plugin release archive has more than the pinned ${files} files`)
    const target = path.join(outDir, ...relative.split("/"))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, tar.subarray(start, start + size), { flag: "wx" })
    fs.chmodSync(target, mode)
    modes.set(relative, mode)
    offset = start + Math.ceil(size / 512) * 512
  }
  if (!ended) throw new Error("Plugin release archive is truncated")
  return modes
}

/** Bind the bytes being checked to the release, independent of the live Host ABI. */
export function verifyPinnedReleaseManifest(manifestBytes, pin) {
  if (sha256(manifestBytes) !== pin.set.manifestSha256)
    throw new Error(`its ${PLUGIN_ARTIFACT_MANIFEST} is not the pinned one`)
  const manifest = JSON.parse(manifestBytes.toString())
  for (const [field, actual, expected] of [
    ["source revision", manifest.source?.revision, pin.revision],
    ["source tree", manifest.source?.sourceTreeSha256, pin.sourceTreeSha256],
    ["authoring kit", manifest.authoring?.kitSha256, pin.authoring.kitSha256],
    ["product profile", manifest.profile?.sha256, pin.profile.sha256],
  ])
    if (actual !== expected) throw new Error(`its ${field} ${actual} is not the pinned ${expected}`)
  return manifest
}

/** Throw unless the set in `dir` is the pinned one and passes `verifySet`. */
async function verifyReleaseSet(dir, pin, verifySet, modes) {
  const manifestFile = path.join(dir, PLUGIN_ARTIFACT_MANIFEST)
  if (!fs.existsSync(manifestFile)) throw new Error(`the set has no ${PLUGIN_ARTIFACT_MANIFEST}`)
  const manifestBytes = fs.readFileSync(manifestFile)
  const manifest = verifyPinnedReleaseManifest(manifestBytes, pin)
  if (modes)
    for (const [relative, mode] of modes)
      if (relative !== PLUGIN_ARTIFACT_MANIFEST && manifest.modes?.[relative] !== mode)
        throw new Error(`${relative} has mode ${mode.toString(8)}, not the manifest's`)
  await verifySet(dir)
}

/**
 * Point PLUGIN_RELEASE_CURRENT at the set of `archiveSha256`. The new link is
 * renamed over the old one, so a reader sees one set or the other, never no
 * link; Windows cannot rename over a directory junction and swaps by removal.
 */
function pointCurrentAt(root, archiveSha256) {
  const link = path.join(root, PLUGIN_RELEASE_CURRENT)
  const target = path.join(archiveSha256, RELEASE_ARCHIVE_ROOT)
  const resolved = path.join(path.dirname(link), target)
  try {
    if (path.resolve(path.dirname(link), fs.readlinkSync(link)) === resolved) return
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "EINVAL") throw error
  }
  const pending = `${link}.${process.pid}`
  fs.rmSync(pending, { force: true })
  if (process.platform === "win32") fs.symlinkSync(resolved, pending, "junction")
  else fs.symlinkSync(target, pending)
  try {
    fs.renameSync(pending, link)
  } catch (error) {
    if (process.platform !== "win32") throw error
    fs.rmSync(link, { force: true })
    fs.renameSync(pending, link)
  }
}

/** The cached archive's bytes if it is still the pinned one; removes it otherwise. */
function cachedArchive(file, pin) {
  if (!fs.existsSync(file)) return undefined
  const bytes = fs.readFileSync(file)
  if (bytes.length === pin.archive.bytes && sha256(bytes) === pin.archive.sha256) return bytes
  fs.rmSync(file, { force: true })
  return undefined
}

/**
 * The verified directory of the pinned set: `{ dir, source }`, where source
 * says whether it came from the cache, a cached archive or a download.
 * `verifySet(dir)` runs last on the set that is returned.
 */
export async function fetchPluginArtifacts({
  root = repoRoot,
  pin,
  env = process.env,
  fetchImpl = fetch,
  timeouts,
  verifySet,
  offline = false,
  log = (message) => console.log(`[plugin-artifacts] ${message}`),
} = {}) {
  pin = validatePluginReleasePin(pin ?? readPluginReleasePin(root))
  verifySet ??= (await import("./stage-plugin-artifacts.mjs")).readPluginArtifactSet
  const cache = path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256)
  const setDir = path.join(cache, RELEASE_ARCHIVE_ROOT)
  const archiveFile = path.join(cache, "archive.tar.gz")
  const label = `${pin.repository}@${pin.tag}`
  const fetched = await withSqliteMutex(
    path.join(cache, "fetch.sqlite"),
    async () => {
      if (fs.existsSync(setDir)) {
        try {
          await verifyReleaseSet(setDir, pin, verifySet)
          return { dir: setDir, source: "cache" }
        } catch (error) {
          log(`the cached ${label} set failed verification (${error.message}); unpacking it again`)
          fs.rmSync(setDir, { recursive: true, force: true })
        }
      }
      let source = "cached archive"
      let archive = cachedArchive(archiveFile, pin)
      if (!archive) {
        if (offline)
          throw new Error(
            `${label} is not in ${path.relative(root, cache) || cache}; run \`pnpm plugin:artifacts:fetch\` to download it first`
          )
        source = "download"
        const url = releaseArchiveUrl(pin, env)
        const partial = `${archiveFile}.part`
        log(`downloading ${label} (${(pin.archive.bytes / 1024 / 1024).toFixed(1)} MB) from ${url.origin}`)
        await downloadReleaseArchive({ url, file: partial, bytes: pin.archive.bytes, env, fetchImpl, timeouts, log })
        const bytes = fs.readFileSync(partial)
        if (sha256(bytes) !== pin.archive.sha256) {
          fs.rmSync(partial, { force: true })
          throw new Error(`The downloaded ${label} archive does not match the pinned SHA-256 ${pin.archive.sha256}`)
        }
        fs.renameSync(partial, archiveFile)
        archive = bytes
      }
      const staging = `${setDir}.unpack-${process.pid}`
      fs.rmSync(staging, { recursive: true, force: true })
      try {
        const modes = extractReleaseArchive(archive, {
          outDir: staging,
          unpackedBytes: pin.archive.unpackedBytes,
          files: pin.archive.files,
        })
        try {
          await verifyReleaseSet(staging, pin, verifySet, modes)
        } catch (error) {
          throw new Error(`The ${label} set is not the pinned one: ${error.message}`)
        }
        fs.renameSync(staging, setDir)
      } finally {
        fs.rmSync(staging, { recursive: true, force: true })
      }
      return { dir: setDir, source }
    },
    {
      timeoutMs: FETCH_WAIT_MS,
      onWait: () => log(`waiting for another process fetching ${label}`),
      busyError: () => new Error(`Another process has been fetching ${label} for ${FETCH_WAIT_MS / 60_000} minutes`),
    }
  )
  await withSqliteMutex(
    path.join(root, ".cache", "plugin-artifact-releases-current.sqlite"),
    () => pointCurrentAt(root, pin.archive.sha256),
    { timeoutMs: 30_000 }
  )
  return fetched
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const printDir = process.argv.includes("--print-dir")
  const log = (message) => (printDir ? console.error : console.log)(`[plugin-artifacts] ${message}`)
  try {
    const pin = readPluginReleasePin(repoRoot)
    const { dir, source } = await fetchPluginArtifacts({ root: repoRoot, pin, log })
    if (printDir) console.log(dir)
    else log(`${pin.repository}@${pin.tag} (${pin.archive.sha256.slice(0, 12)}) from ${source}: ${dir}`)
  } catch (error) {
    console.error(`[plugin-artifacts] ${error.message}`)
    process.exit(1)
  }
}
