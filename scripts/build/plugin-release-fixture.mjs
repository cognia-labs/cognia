// Test fixtures for plugin releases: gzip'd ustar archives laid out like the
// ones cognia-labs/cognia-plugins' scripts/release.mjs publishes, and the pin
// (integrations/cognia-plugins.json) for one. Shared by the fetch, pin and
// staging suites; nothing in a build imports it.

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { RELEASE_ARCHIVE_ROOT } from "./fetch-plugin-artifacts.mjs"
import { PLUGIN_ARTIFACT_MANIFEST } from "./plugin-artifact-format.mjs"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

/**
 * Split `name` into ustar's 155-byte prefix and 100-byte name, at the first
 * `/` that fits, as release.mjs does.
 */
function splitUstarPath(name) {
  if (Buffer.byteLength(name) <= 100) return { prefix: "", name }
  for (let index = name.indexOf("/"); index > 0; index = name.indexOf("/", index + 1)) {
    const prefix = name.slice(0, index)
    const rest = name.slice(index + 1)
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { prefix, name: rest }
  }
  throw new Error(`Path too long for a ustar archive: ${name}`)
}

/** A ustar header like release.mjs writes; `type` and `magic` can be forged. */
export function ustarHeader({ name, size, mode = 0o644, type = "0", magic = "ustar\0" }) {
  const header = Buffer.alloc(512)
  const split = splitUstarPath(name)
  const octal = (offset, length, value) =>
    header.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, length)
  header.write(split.name, 0, 100)
  header.write(split.prefix, 345, 155)
  octal(100, 8, mode)
  octal(108, 8, 0)
  octal(116, 8, 0)
  octal(124, 12, size)
  octal(136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1)
  header.write(magic, 257, 6)
  header.write("00", 263, 2)
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8)
  return header
}

/**
 * A gzip'd ustar of `entries` (`{ name, content, mode?, type?, magic? }`,
 * content a string or bytes), with `trailer` after the end marker and the
 * end marker left out when `end` is false.
 */
export function archiveOf(entries, { trailer = Buffer.alloc(0), end = true } = {}) {
  const chunks = []
  for (const { content = "", ...entry } of entries) {
    const bytes = Buffer.from(content)
    chunks.push(ustarHeader({ ...entry, size: bytes.length }), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512))
  }
  if (end) chunks.push(Buffer.alloc(1024))
  chunks.push(trailer)
  return gzipSync(Buffer.concat(chunks))
}

/**
 * Publish the set in `dir` as release `tag`: its archive, a `release.json`
 * and the pin that names them, with the exact unpacked size and file count.
 */
export function releaseOfSet(dir, { tag = "v1.0.0", repository = "cognia-labs/cognia-plugins" } = {}) {
  const manifestBytes = fs.readFileSync(path.join(dir, PLUGIN_ARTIFACT_MANIFEST))
  const manifest = JSON.parse(manifestBytes.toString())
  const entries = Object.keys(manifest.files)
    .sort()
    .map((relative) => ({
      name: `${RELEASE_ARCHIVE_ROOT}/${relative}`,
      content: fs.readFileSync(path.join(dir, ...relative.split("/"))),
      mode: manifest.modes[relative],
    }))
  entries.push({ name: `${RELEASE_ARCHIVE_ROOT}/${PLUGIN_ARTIFACT_MANIFEST}`, content: manifestBytes })
  const archive = archiveOf(entries)
  const name = `cognia-plugin-artifacts-${tag}.tar.gz`
  const releaseJson = Buffer.from(
    `${JSON.stringify({ schema: 1, tag, source: manifest.source, authoring: manifest.authoring, profile: manifest.profile, archive: { name, root: RELEASE_ARCHIVE_ROOT, bytes: archive.length, sha256: sha256(archive) } }, null, 2)}\n`
  )
  return {
    archive,
    releaseJson,
    pin: {
      repository,
      tag,
      revision: manifest.source.revision,
      sourceTreeSha256: manifest.source.sourceTreeSha256,
      release: { sha256: sha256(releaseJson) },
      archive: {
        name,
        sha256: sha256(archive),
        bytes: archive.length,
        unpackedBytes: gunzipSync(archive).length,
        files: entries.length,
      },
      set: { manifestSha256: sha256(manifestBytes) },
      authoring: { kitSha256: manifest.authoring.kitSha256 },
      profile: { sha256: manifest.profile.sha256 },
    },
  }
}
