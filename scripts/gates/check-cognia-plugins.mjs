#!/usr/bin/env node
/**
 * The app ships the first-party plugin set released by
 * cognia-labs/cognia-plugins at ONE pinned release
 * (`integrations/cognia-plugins.json`, docs/plans/2026-12-04-plugins-p4-host-adoption.md).
 * This check keeps that pin consistent with the app without downloading it:
 *
 * - the pin is well formed (`validatePluginReleasePin`);
 * - the Host authoring kit matches the current sources and the pinned release
 *   matches the product profile. A cached release must match its own pin and
 *   satisfy the current runtime ABI, even when the Host kit has advanced;
 * - while the app still carries `plugins/`, that tree is exactly the
 *   released sources (its digest equals the pin's `sourceTreeSha256`): plugin
 *   code changes land in cognia-labs/cognia-plugins and reach the app through
 *   a new release and pin, never as an edit here.
 *
 *   node scripts/gates/check-cognia-plugins.mjs
 *   node scripts/gates/check-cognia-plugins.mjs --sync-mirror [<dir>]
 *
 * `--sync-mirror` checks the pinned revision out into <dir> (default
 * .cache/cognia-plugins) and makes this checkout's copies of the paths the
 * plugins repository took over (its `host-sync-paths.txt`: `plugins/`, the
 * producer and the packager) equal to it. It refuses while any of them has
 * local changes, removes files the release no longer has with `git rm`, and
 * then requires plugins/ to have the pinned source tree. Commit the result
 * with the pin.
 */

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  AUTHORING_KIT_PIN,
  readHostAuthoringAbi,
  readHostAuthoringIdentity,
  readHostRuntimeExports,
  readProductProfile,
  valueSha256,
  verifyPluginArtifactContract,
} from "../build/plugin-artifact-contract.mjs"
import {
  PLUGIN_RELEASE_CACHE,
  PLUGIN_RELEASE_PIN,
  RELEASE_ARCHIVE_ROOT,
  readPluginReleasePin,
  verifyPinnedReleaseManifest,
} from "../build/fetch-plugin-artifacts.mjs"
import { PLUGIN_ARTIFACT_MANIFEST } from "../build/plugin-artifact-format.mjs"
import { readPluginArtifactSet } from "../build/stage-plugin-artifacts.mjs"
import { pluginSourceTreeSha256 } from "../plugin/artifacts/produce.mjs"
import { fetchPinned } from "./check-cognia-services.mjs"

/** Where `--sync-mirror` checks the pinned revision out by default. */
export const DEFAULT_PLUGINS_CHECKOUT = ".cache/cognia-plugins"
/** The plugins repository's list of the paths it took over from this one. */
export const MIRRORED_PATHS_FILE = "host-sync-paths.txt"

/** Every inconsistency between the release pin and this checkout, as sentences. */
export function pluginPinProblems(root) {
  let pin
  try {
    pin = readPluginReleasePin(root)
  } catch (error) {
    return [error.message]
  }
  const problems = []
  const release = `${pin.repository}@${pin.tag}`
  const hasHostSources = fs.existsSync(path.join(root, "packages/plugin-sdk/package.json"))
  if (hasHostSources) {
    try {
      readHostAuthoringIdentity(root)
    } catch (error) {
      problems.push(error.message)
    }
  } else {
    try {
      const kitPin = JSON.parse(fs.readFileSync(path.join(root, AUTHORING_KIT_PIN), "utf8"))
      if (!/^[a-f0-9]{64}$/.test(kitPin?.sha256 ?? ""))
        problems.push(`Invalid ${AUTHORING_KIT_PIN}: sha256`)
    } catch (error) {
      problems.push(error.message)
    }
  }
  let productProfile
  let profile
  try {
    productProfile = readProductProfile(root)
    profile = valueSha256(productProfile)
  } catch (error) {
    problems.push(error.message)
  }
  if (profile && pin.profile.sha256 !== profile)
    problems.push(
      `${release} was produced for product profile ${pin.profile.sha256.slice(0, 12)}, but the app's is ${profile.slice(0, 12)}: release the plugins for this profile and pin that release`
    )
  const cachedSetDir = path.join(
    root,
    PLUGIN_RELEASE_CACHE,
    pin.archive.sha256,
    RELEASE_ARCHIVE_ROOT
  )
  if (fs.existsSync(cachedSetDir)) {
    try {
      const sections = hasHostSources && productProfile ? readPluginArtifactSet(cachedSetDir) : null
      verifyPinnedReleaseManifest(
        sections?.manifestBytes ??
          fs.readFileSync(path.join(cachedSetDir, PLUGIN_ARTIFACT_MANIFEST)),
        pin
      )
      if (sections) {
        const contractCatalog = JSON.parse(
          fs.readFileSync(path.join(root, "packages/plugin-contract/contract/catalog.json"), "utf8")
        )
        verifyPluginArtifactContract({
          manifest: sections.manifest,
          sections,
          profile: productProfile,
          authoring: readHostAuthoringAbi(root),
          contractCatalog,
          hostExports: readHostRuntimeExports(root),
        })
      }
    } catch (error) {
      problems.push(`${release} is incompatible with this Host: ${error.message}`)
    }
  }
  const plugins = path.join(root, "plugins")
  if (fs.existsSync(plugins)) {
    const tree = pluginSourceTreeSha256(plugins)
    if (tree !== pin.sourceTreeSha256)
      problems.push(
        `plugins/ is not the source of ${release} (tree ${tree.slice(0, 12)}, released ${pin.sourceTreeSha256.slice(0, 12)}): plugin changes land in ${pin.repository}, then a new release is pinned in ${PLUGIN_RELEASE_PIN} and \`pnpm cognia-plugins:sync-mirror\` copies its sources here`
      )
  }
  return problems
}

const git = (directory, args) =>
  execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
const nulList = (output) => output.split("\0").filter(Boolean)
const shippingMode = (file) => (fs.statSync(file).mode & 0o111 ? 0o755 : 0o644)

/** The paths (`plugins/`, files) `checkout`'s `host-sync-paths.txt` lists. */
export function mirroredPaths(checkout) {
  const lines = fs
    .readFileSync(path.join(checkout, MIRRORED_PATHS_FILE), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
  for (const line of lines)
    if (
      path.isAbsolute(line) ||
      line.split("/").some((segment) => segment === ".." || segment === ".")
    )
      throw new Error(`${MIRRORED_PATHS_FILE} lists ${line}, which is not a plain relative path`)
  return lines
}

/**
 * Make `root`'s copies of the mirrored paths equal to `checkout`, a checkout
 * of `pin.revision`. Returns the files written and removed.
 */
export function syncPluginMirror(root, checkout, pin) {
  const head = git(checkout, ["rev-parse", "HEAD"]).trim()
  if (head !== pin.revision)
    throw new Error(
      `${checkout} is at ${head.slice(0, 10)}, not the pinned ${pin.repository}@${pin.revision.slice(0, 10)}`
    )
  const paths = mirroredPaths(checkout)
  const dirty = nulList(
    git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...paths])
  )
  if (dirty.length)
    throw new Error(
      `the mirrored paths have local changes (${dirty
        .slice(0, 10)
        .map((entry) => entry.slice(3))
        .join(", ")}${dirty.length > 10 ? ", …" : ""}): ` +
        `make them in ${pin.repository} instead, and commit or discard them here before syncing`
    )
  const released = nulList(git(checkout, ["ls-files", "-z", "--", ...paths]))
  const written = []
  for (const name of released) {
    const from = path.join(checkout, name)
    if (fs.lstatSync(from).isSymbolicLink())
      throw new Error(`${pin.repository} has a symbolic link at ${name}`)
    const to = path.join(root, name)
    const bytes = fs.readFileSync(from)
    const mode = shippingMode(from)
    if (
      fs.existsSync(to) &&
      !fs.lstatSync(to).isSymbolicLink() &&
      shippingMode(to) === mode &&
      fs.readFileSync(to).equals(bytes)
    )
      continue
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.rmSync(to, { force: true })
    fs.writeFileSync(to, bytes, { mode })
    fs.chmodSync(to, mode)
    written.push(name)
  }
  const keep = new Set(released)
  const removed = nulList(git(root, ["ls-files", "-z", "--", ...paths])).filter(
    (name) => !keep.has(name)
  )
  // In batches, so a large removal stays within the argument limit.
  for (let index = 0; index < removed.length; index += 200)
    git(root, ["rm", "--quiet", "--", ...removed.slice(index, index + 200)])
  const tree = pluginSourceTreeSha256(path.join(root, "plugins"))
  if (tree !== pin.sourceTreeSha256)
    throw new Error(
      `after mirroring ${pin.repository}@${pin.tag}, plugins/ has tree ${tree.slice(0, 12)}, not the released ${pin.sourceTreeSha256.slice(0, 12)}`
    )
  return { written, removed }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf("--sync-mirror")
  if (index >= 0) {
    try {
      const root = process.cwd()
      const pin = readPluginReleasePin(root)
      const value = process.argv[index + 1]
      const checkout = path.resolve(
        root,
        value && !value.startsWith("--") ? value : DEFAULT_PLUGINS_CHECKOUT
      )
      fetchPinned(pin.revision, checkout, `https://github.com/${pin.repository}.git`)
      const { written, removed } = syncPluginMirror(root, checkout, pin)
      console.log(
        `mirrored ${pin.repository}@${pin.tag}: ${written.length} file(s) written, ${removed.length} removed` +
          (written.length + removed.length ? "; commit them with the pin" : "")
      )
    } catch (error) {
      console.error(`✗ ${error.message}`)
      process.exit(1)
    }
    process.exit(0)
  }
  const problems = pluginPinProblems(process.cwd())
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  const pin = readPluginReleasePin(process.cwd())
  console.log(`cognia-plugins pin ${pin.repository}@${pin.tag} is consistent with this checkout`)
}
