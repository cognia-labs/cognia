#!/usr/bin/env node
// Pin a cognia-labs/cognia-plugins release as the plugin set the app ships
// (docs/plans/2026-12-04-plugins-p4-host-adoption.md §3.7).
//
//   pnpm cognia-plugins:pin <tag>
//
// 1. Reads the release from the GitHub API: it must be published, and carry
//    `release.json` and the set archive with their digests.
// 2. Downloads `release.json` and checks it against that digest, the tag and
//    the archive asset's digest and size.
// 3. Refuses a release built against another authoring kit or for another
//    product profile than this checkout pins.
// 4. Fetches and verifies the set through fetch-plugin-artifacts.mjs, then
//    records the archive's exact unpacked size and file count as the limits
//    the pin allows.
// 5. Writes integrations/cognia-plugins.json and stages the release, which
//    regenerates the catalogs this repository commits. A staging failure
//    leaves the pin written and says so.
// Then `pnpm cognia-plugins:sync-mirror` copies the release's sources into
// plugins/; commit the pin with that copy and the regenerated catalogs.

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { PLUGIN_ARTIFACT_SECTIONS } from "./plugin-artifact-format.mjs"
import {
  AUTHORING_KIT_PIN,
  readHostAuthoringAbi,
  readHostRuntimeExports,
  readProductProfile,
  valueSha256,
  verifyAuthoringCompatibility,
  verifyPluginArtifactContract,
} from "./plugin-artifact-contract.mjs"
import {
  PLUGIN_RELEASE_CACHE,
  PLUGIN_RELEASE_PIN,
  fetchPluginArtifacts,
  releaseAssetUrl,
  validatePluginReleasePin,
} from "./fetch-plugin-artifacts.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
export const PLUGIN_REPOSITORY = "cognia-labs/cognia-plugins"
const RELEASE_MANIFEST = "release.json"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** `{ size, sha256 }` of the asset `name`, from the API's `sha256:<hex>` digest. */
function asset(release, name) {
  const found = release.assets?.find((entry) => entry.name === name)
  if (!found) throw new Error(`Release ${release.tag_name} has no ${name}`)
  const digest = /^sha256:([a-f0-9]{64})$/.exec(found.digest ?? "")?.[1]
  if (!digest) throw new Error(`Release ${release.tag_name} does not state the SHA-256 of ${name}`)
  return { size: found.size, sha256: digest }
}

async function getBytes(url, fetchImpl, headers = {}) {
  const response = await fetchImpl(url, { headers, redirect: "follow", signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

/** The committed catalogs among staged `sections`. */
const catalogsOf = (sections) =>
  sections.filter((name) => PLUGIN_ARTIFACT_SECTIONS[name]?.kind === "file").map((name) => PLUGIN_ARTIFACT_SECTIONS[name].host)

/**
 * Pin `tag` and stage it. Returns the pin written to
 * integrations/cognia-plugins.json and the committed catalogs staging changed.
 */
export async function pinPluginRelease({
  root = repoRoot,
  tag,
  repository = PLUGIN_REPOSITORY,
  env = process.env,
  fetchImpl = fetch,
  apiBase = "https://api.github.com",
  verifySet,
  stage,
  log = (message) => console.log(`[plugin-artifacts] ${message}`),
} = {}) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? "")) throw new Error(`Release tags look like v1.2.3, got ${tag}`)
  const token = env.GITHUB_TOKEN || env.GH_TOKEN
  let apiBytes
  try {
    apiBytes = await getBytes(new URL(`/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, apiBase), fetchImpl, {
      accept: "application/vnd.github+json",
      "user-agent": "cognia-build",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    })
  } catch (error) {
    if (!token && /HTTP (?:403|429)$/.test(error.message))
      throw new Error(`${error.message}; the GitHub API limits anonymous requests, so set GITHUB_TOKEN or GH_TOKEN`)
    throw error
  }
  const api = JSON.parse(apiBytes.toString())
  if (api.draft) throw new Error(`${repository}@${tag} is a draft, not a published release`)
  const archiveName = `cognia-plugin-artifacts-${tag}.tar.gz`
  const manifestAsset = asset(api, RELEASE_MANIFEST)
  const archiveAsset = asset(api, archiveName)

  const releaseBytes = await getBytes(releaseAssetUrl({ repository, tag }, RELEASE_MANIFEST, env), fetchImpl)
  if (sha256(releaseBytes) !== manifestAsset.sha256)
    throw new Error(`The downloaded ${RELEASE_MANIFEST} of ${tag} does not match the release's SHA-256`)
  const release = JSON.parse(releaseBytes.toString())
  if (release.tag !== tag) throw new Error(`${RELEASE_MANIFEST} of ${tag} describes ${release.tag}`)
  if (
    release.archive?.name !== archiveName ||
    release.archive.sha256 !== archiveAsset.sha256 ||
    release.archive.bytes !== archiveAsset.size
  )
    throw new Error(`${RELEASE_MANIFEST} of ${tag} does not describe the archive the release carries`)

  const hostAuthoring = fs.existsSync(path.join(root, "packages/plugin-sdk/package.json"))
    ? readHostAuthoringAbi(root)
    : JSON.parse(fs.readFileSync(path.join(root, AUTHORING_KIT_PIN), "utf8")).authoring
  if (!/^[a-f0-9]{64}$/.test(release.authoring?.kitSha256 ?? ""))
    throw new Error(`${tag} has no valid authoring kitSha256`)
  if (hostAuthoring && Object.keys(hostAuthoring).length > 0 && release.authoring?.witSha256) {
    verifyAuthoringCompatibility({ manifestAuthoring: release.authoring, hostAuthoring })
  }
  const productProfile = readProductProfile(root)
  const profile = valueSha256(productProfile)
  if (release.profile?.sha256 !== profile)
    throw new Error(
      `${tag} was produced for product profile ${String(release.profile?.sha256).slice(0, 12)}, but this checkout ships ${profile.slice(0, 12)}`
    )

  const pin = {
    repository,
    tag,
    revision: release.source?.revision,
    sourceTreeSha256: release.source?.sourceTreeSha256,
    release: { sha256: manifestAsset.sha256 },
    archive: {
      name: archiveName,
      sha256: archiveAsset.sha256,
      bytes: archiveAsset.size,
      // Provisional upper bounds while it is fetched; the exact values follow.
      unpackedBytes: 2 * 1024 ** 3,
      files: 200_000,
    },
    set: { manifestSha256: release.set?.manifestSha256 },
    authoring: { kitSha256: release.authoring.kitSha256 },
    profile: { sha256: profile },
  }
  validatePluginReleasePin(pin)
  const { dir } = await fetchPluginArtifacts({ root, pin, env, fetchImpl, verifySet, log })
  const archivePath = path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "archive.tar.gz")
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "plugin-artifacts.json"), "utf8"))
  if (fs.existsSync(archivePath)) {
    pin.archive.unpackedBytes = gunzipSync(fs.readFileSync(archivePath)).length
  } else {
    let tarBytes = 1024
    for (const relative of [...Object.keys(manifest.files), "plugin-artifacts.json"]) {
      const size = fs.statSync(path.join(dir, ...relative.split("/"))).size
      tarBytes += 512 + Math.ceil(size / 512) * 512
    }
    pin.archive.unpackedBytes = tarBytes
  }
  // The set's files and its manifest.
  pin.archive.files = Object.keys(manifest.files).length + 1
  validatePluginReleasePin(pin)
  if (!verifySet && fs.existsSync(path.join(root, "packages/plugin-sdk/package.json"))) {
    const { readPluginArtifactSet } = await import("./stage-plugin-artifacts.mjs")
    const sections = readPluginArtifactSet(dir)
    const contractCatalog = JSON.parse(
      fs.readFileSync(path.join(root, "packages/plugin-contract/contract/catalog.json"), "utf8")
    )
    verifyPluginArtifactContract({
      manifest: sections.manifest,
      sections,
      profile: productProfile,
      authoring: hostAuthoring,
      contractCatalog,
      hostExports: readHostRuntimeExports(root),
    })
  }
  fs.mkdirSync(path.join(root, path.dirname(PLUGIN_RELEASE_PIN)), { recursive: true })
  fs.writeFileSync(path.join(root, PLUGIN_RELEASE_PIN), `${JSON.stringify(pin, null, 2)}\n`)
  stage ??= (await import("./stage-plugin-artifacts.mjs")).stagePluginArtifacts
  let staged
  try {
    staged = await stage({ root, env, log })
  } catch (error) {
    throw new Error(
      `Pinned ${repository}@${tag} in ${PLUGIN_RELEASE_PIN}, but staging it failed: ${error.message}. Fix that, then run \`pnpm plugin:builtin:build\``
    )
  }
  return { pin, catalogs: catalogsOf(staged.changed) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2]
  try {
    const { pin, catalogs } = await pinPluginRelease({ root: repoRoot, tag })
    console.log(
      `[plugin-artifacts] pinned and staged ${pin.repository}@${pin.tag} (${pin.archive.sha256.slice(0, 12)}, ${pin.archive.files} files) in ${PLUGIN_RELEASE_PIN}; ` +
        (catalogs.length ? `regenerated ${catalogs.join(", ")}` : "the committed catalogs are unchanged")
    )
    console.log(
      "[plugin-artifacts] next: `pnpm cognia-plugins:sync-mirror`, then commit the pin, the mirrored sources and any regenerated catalog together"
    )
  } catch (error) {
    console.error(`[plugin-artifacts] ${error.message}`)
    process.exit(1)
  }
}
