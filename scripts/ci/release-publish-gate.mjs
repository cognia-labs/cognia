#!/usr/bin/env node
/**
 * Release publication integrity gate (G03, G04, G09, G14).
 *
 * Enforces three invariants before a GitHub Release leaves draft state:
 *   1. `latest.json` (Tauri updater manifest) exists, parses, matches the tag
 *      version, carries the exact curated updater release notes, and includes
 *      every required desktop platform with valid HTTPS url + signature (G14).
 *   2. Every promised release artifact group (desktop installers and the files
 *      the updater manifest points at, Android APK, standalone CLI archives,
 *      host archives, plugin CLI checksums) is attached BEFORE
 *      flipping `draft=false`, preventing partial public releases and clobber
 *      drift on already-published releases (G04).
 *   3. `--latest` is granted ONLY when this tag is a stable release whose
 *      SemVer is >= every already-published stable release tag, so delayed
 *      backport or maintenance tags can never demote `latest` (G09).
 */

import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { cliArchiveName, cliTarget, supportedCliTargets } from "../build/cli-bun-contract.mjs"
import { compareSemver, loadUpdaterNotesForVersion } from "../release/release-notes.mjs"
import { checkPluginCliArchives, PLUGIN_CLI_TARGETS } from "../release/plugin-cli-signing.mjs"

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** Desktop updater targets built by `.github/workflows/build-tauri.yml`. */
export const REQUIRED_UPDATER_PLATFORMS = Object.freeze([
  "darwin-x86_64",
  "darwin-aarch64",
  "windows-x86_64",
  "linux-x86_64",
])

/** `productName` in `src-tauri/tauri.conf.json`; the bundler puts it in every file name. */
const PRODUCT_NAME = "Cognia"

/**
 * The installers `bundle.targets: "all"` makes on each leg of the build matrix,
 * by the names the bundler and tauri-action give them.
 */
export function desktopInstallerNames(version) {
  return [
    `${PRODUCT_NAME}_${version}_aarch64.dmg`,
    `${PRODUCT_NAME}_${version}_x64.dmg`,
    `${PRODUCT_NAME}_${version}_x64-setup.exe`,
    `${PRODUCT_NAME}_${version}_x64_en-US.msi`,
    `${PRODUCT_NAME}_${version}_amd64.AppImage`,
    `${PRODUCT_NAME}_${version}_amd64.deb`,
    `${PRODUCT_NAME}-${version}-1.x86_64.rpm`,
  ]
}

/** What the standalone CLI job uploads: both variants of each target, and their sizes. */
export function standaloneCliAssetNames() {
  return supportedCliTargets().flatMap((name) => {
    const target = cliTarget(name)
    return [
      cliArchiveName(target, "full"),
      cliArchiveName(target, "slim"),
      `${target.dist}-size-report.json`,
    ]
  })
}

/**
 * The attached asset an updater entry downloads, if there is one. tauri-action
 * writes the asset's API URL. That holds an id, so it is dead once a rerun has
 * replaced the asset, although a file of the same name is attached.
 */
function updaterTargetAsset(url, assets) {
  const name = decodeURIComponent(url.split("/").at(-1) ?? "")
  return assets.find(
    (asset) =>
      url === asset?.apiUrl ||
      url === asset?.url ||
      (url.includes("/releases/download/") && name === asset?.name)
  )
}

/** Verify Tauri's `latest.json` updater manifest before publishing. */
export function verifyUpdaterManifest(
  manifest,
  { expectedVersion, expectedNotes, requiredPlatforms = REQUIRED_UPDATER_PLATFORMS } = {}
) {
  const problems = []
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["latest.json must be a JSON object"]
  }
  const normalizedExpected = String(expectedVersion ?? "")
    .trim()
    .replace(/^v/i, "")
  const actualVersion = String(manifest.version ?? "")
    .trim()
    .replace(/^v/i, "")
  if (!actualVersion) {
    problems.push("latest.json is missing version")
  } else if (normalizedExpected && actualVersion !== normalizedExpected) {
    problems.push(
      `latest.json version (${actualVersion}) does not match expected (${normalizedExpected})`
    )
  }

  if (typeof manifest.pub_date !== "string" || Number.isNaN(Date.parse(manifest.pub_date))) {
    problems.push("latest.json has missing or invalid pub_date")
  }

  const notes = typeof manifest.notes === "string" ? manifest.notes.trim() : ""
  if (!notes) {
    problems.push("latest.json notes must not be empty")
  } else if (
    typeof expectedNotes === "string" &&
    expectedNotes.trim() &&
    notes !== expectedNotes.trim()
  ) {
    problems.push("latest.json notes do not match the curated updater release notes")
  }

  const platforms = manifest.platforms
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
    problems.push("latest.json is missing platforms map")
    return problems
  }

  for (const key of requiredPlatforms) {
    const entry = platforms[key]
    if (!entry || typeof entry !== "object") {
      problems.push(`latest.json is missing required updater platform "${key}"`)
      continue
    }
    if (typeof entry.url !== "string" || !entry.url.startsWith("https://")) {
      problems.push(`latest.json platform "${key}" is missing a valid https url`)
    }
    if (typeof entry.signature !== "string" || entry.signature.trim().length < 16) {
      problems.push(`latest.json platform "${key}" is missing a valid minisign signature`)
    }
  }
  return problems
}

/**
 * Decide whether publishing `tagName` should receive GitHub's `--latest` pointer.
 * Prereleases never become latest; stable tags become latest only if no
 * already-published stable release has a strictly higher SemVer.
 */
export function shouldMarkLatest(tagName, existingReleases = []) {
  const cleanTag = String(tagName ?? "").trim()
  if (!cleanTag || cleanTag.includes("-")) return false
  const targetVersion = cleanTag.replace(/^v/i, "")

  for (const rel of existingReleases) {
    if (!rel || rel.isDraft || rel.draft || rel.isPrerelease || rel.prerelease) continue
    const otherTag = String(rel.tagName ?? rel.tag_name ?? "").trim()
    if (!otherTag || otherTag.includes("-")) continue
    const otherVersion = otherTag.replace(/^v/i, "")
    if (compareSemver(otherVersion, targetVersion) > 0) {
      return false
    }
  }
  return true
}

/** Verify a draft GitHub release contains every promised artifact group before going live. */
export function verifyDraftReleaseCompleteness({
  release,
  manifest,
  expectedTag,
  expectedNotes,
  requireDesktop = false,
  requireAndroid = false,
  requireCli = false,
  requireHosts = false,
  requirePluginCli = false,
  requirePluginSignatures = false,
  allowAlreadyPublished = false,
}) {
  const problems = []
  if (!release || typeof release !== "object") {
    return ["release metadata must be a JSON object"]
  }
  const isDraft = Boolean(release.isDraft ?? release.draft)
  if (!isDraft && !allowAlreadyPublished) {
    problems.push(`release ${expectedTag} is already published; refusing to mutate a live release`)
  }
  const actualTag = String(release.tagName ?? release.tag_name ?? "").trim()
  if (expectedTag && actualTag !== expectedTag) {
    problems.push(`release tag (${actualTag}) does not match expected (${expectedTag})`)
  }

  // An upload that broke off leaves an asset that is listed and cannot be downloaded.
  const attached = (Array.isArray(release.assets) ? release.assets : []).filter(
    (asset) => asset?.state === undefined || asset.state === "uploaded"
  )
  const assets = attached.map((asset) => String(asset?.name ?? ""))
  const has = (re) => assets.some((name) => re.test(name))

  if (!has(/^latest\.json$/)) {
    problems.push("draft release is missing latest.json")
  }
  if (manifest !== undefined) {
    problems.push(
      ...verifyUpdaterManifest(manifest, {
        expectedVersion: expectedTag?.replace(/^v/i, ""),
        expectedNotes,
      })
    )
  }

  if (requireDesktop) {
    const version = String(expectedTag ?? actualTag).replace(/^v/i, "")
    for (const name of desktopInstallerNames(version)) {
      if (!assets.includes(name))
        problems.push(`draft release is missing desktop installer ${name}`)
    }
    for (const [platform, entry] of Object.entries(manifest?.platforms ?? {})) {
      if (typeof entry?.url !== "string" || updaterTargetAsset(entry.url, attached)) continue
      problems.push(
        `latest.json platform "${platform}" downloads a file the draft release does not have: ${entry.url}`
      )
    }
  }
  if (requireAndroid) {
    if (!has(/\.apk$/i)) problems.push("draft release is missing signed Android .apk artifact")
    if (!has(/\.apk\.sha256$/i) && !has(/\.sha256$/i)) {
      problems.push("draft release is missing Android checksum (.sha256)")
    }
  }
  if (requireCli) {
    for (const name of standaloneCliAssetNames()) {
      if (!assets.includes(name))
        problems.push(`draft release is missing standalone CLI file ${name}`)
    }
  }
  if (requireHosts) {
    for (const target of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]) {
      const re = new RegExp(`^cognia-host-.*-${target}\\.tar\\.gz$`)
      if (!has(re)) problems.push(`draft release is missing host archive for ${target}`)
      const shaRe = new RegExp(`^cognia-host-.*-${target}\\.tar\\.gz\\.sha256$`)
      if (!has(shaRe)) problems.push(`draft release is missing host archive checksum for ${target}`)
    }
  }
  if (requirePluginCli || requirePluginSignatures) {
    if (!has(/^checksums\.txt$/)) problems.push("draft release is missing plugin CLI checksums.txt")
    for (const triple of PLUGIN_CLI_TARGETS) {
      const archive = `cognia-${triple}.tar.gz`
      if (!assets.includes(archive))
        problems.push(`draft release is missing plugin CLI archive for ${triple}`)
      if (requirePluginSignatures && !assets.includes(archive + ".sig")) {
        problems.push(`draft release is missing plugin CLI signature ${archive}.sig`)
      }
      if (!requirePluginSignatures && assets.includes(archive + ".sig")) {
        problems.push(`draft release contains an unverified plugin CLI signature ${archive}.sig`)
      }
    }
  }

  return problems
}

function parseFlags(argv) {
  const command = argv[0]
  const options = {}
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`)
    const key = token.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith("--")) {
      options[key] = true
    } else {
      options[key] = next
      i += 1
    }
  }
  return { command, options }
}

function need(options, key) {
  const val = options[key]
  if (typeof val !== "string" || !val.trim()) throw new Error(`Missing required --${key}`)
  return val.trim()
}

export function main(argv = process.argv.slice(2)) {
  const { command, options } = parseFlags(argv)
  const root = options.root ? resolve(String(options.root)) : DEFAULT_ROOT

  switch (command) {
    case "verify-updater": {
      const tag = need(options, "tag")
      const manifest = JSON.parse(readFileSync(resolve(need(options, "manifest")), "utf8"))
      const { updaterNotes } = loadUpdaterNotesForVersion(tag, root)
      const problems = verifyUpdaterManifest(manifest, {
        expectedVersion: tag.replace(/^v/i, ""),
        expectedNotes: updaterNotes,
      })
      if (problems.length > 0) {
        console.error(
          `[release-publish-gate] updater manifest failed verification:\n` +
            problems.map((p) => `  - ${p}`).join("\n")
        )
        process.exit(1)
      }
      console.log(
        `[release-publish-gate] verified latest.json for ${tag} (${REQUIRED_UPDATER_PLATFORMS.length} platforms)`
      )
      return
    }

    case "decide-latest": {
      const tag = need(options, "tag")
      const releases = JSON.parse(readFileSync(resolve(need(options, "releases-json")), "utf8"))
      const markLatest = shouldMarkLatest(tag, Array.isArray(releases) ? releases : [])
      process.stdout.write(`${markLatest ? "true" : "false"}\n`)
      return
    }

    case "verify-draft": {
      const tag = need(options, "tag")
      const release = JSON.parse(readFileSync(resolve(need(options, "release-json")), "utf8"))
      const manifest = JSON.parse(readFileSync(resolve(need(options, "manifest")), "utf8"))
      const { updaterNotes } = loadUpdaterNotesForVersion(tag, root)
      const pluginMode = options["require-plugin-cli"]
        ? checkPluginCliArchives(resolve(need(options, "plugin-cli-dir")))
        : undefined
      if (pluginMode)
        console.log(`[release-publish-gate] plugin CLI verification mode: ${pluginMode}`)
      const problems = verifyDraftReleaseCompleteness({
        release,
        manifest,
        expectedTag: tag,
        expectedNotes: updaterNotes,
        requireDesktop: Boolean(options["require-desktop"]),
        requireAndroid: Boolean(options["require-android"]),
        requireCli: Boolean(options["require-cli"]),
        requireHosts: Boolean(options["require-hosts"]),
        requirePluginCli: Boolean(options["require-plugin-cli"]),
        requirePluginSignatures: Boolean(pluginMode && pluginMode !== "checksum-only"),
        allowAlreadyPublished: Boolean(options["allow-already-published"]),
      })
      if (problems.length > 0) {
        console.error(
          `[release-publish-gate] draft release ${tag} is incomplete:\n` +
            problems.map((p) => `  - ${p}`).join("\n")
        )
        process.exit(1)
      }
      console.log(`[release-publish-gate] draft release ${tag} passed completeness verification`)
      return
    }

    default:
      throw new Error(
        "Usage: node scripts/ci/release-publish-gate.mjs <verify-updater|decide-latest|verify-draft> [options]"
      )
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(
      `[release-publish-gate] ${error instanceof Error ? error.message : String(error)}`
    )
    process.exit(1)
  }
}
