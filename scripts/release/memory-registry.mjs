// An in-memory registry for the release scripts' tests: an image index as
// BuildKit pushes it, with an attestation manifest per platform holding the
// statements a test gives it, behind the reader interface
// `image-admission.mjs` uses (`manifest(reference)`, `blob(descriptor)`).

import { sha256Digest } from "./image-admission.mjs"

const OCI_INDEX = "application/vnd.oci.image.index.v1+json"
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
const OCI_CONFIG = "application/vnd.oci.image.config.v1+json"
const IN_TOTO = "application/vnd.in-toto+json"

/** A statement rewritten to describe `manifestDigest`. */
export function describing(statement, manifestDigest) {
  const copy = structuredClone(statement)
  copy.subject = [
    { ...copy.subject?.[0], digest: { sha256: manifestDigest.replace(/^sha256:/, "") } },
  ]
  return copy
}

/**
 * `provenance` and `sboms` map the platform manifest's digest to statements.
 * `attach: false` pushes the index without attestations.
 */
export function memoryRegistry({
  image = "ghcr.io/cognia-labs/cognia-server",
  architecture = "amd64",
  provenance = () => [],
  sboms = () => [],
  attach = true,
} = {}) {
  const store = new Map()
  const put = (value) => {
    const bytes = Buffer.from(JSON.stringify(value))
    const digest = sha256Digest(bytes)
    store.set(digest, bytes)
    return { digest, size: bytes.length }
  }
  const config = put({ architecture, os: "linux" })
  const manifest = put({
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    config: { mediaType: OCI_CONFIG, ...config },
    layers: [],
  })
  const layer = (statement, predicateType) => ({
    mediaType: IN_TOTO,
    ...put(statement),
    annotations: { "in-toto.io/predicate-type": predicateType },
  })
  const layers = [
    ...provenance(manifest.digest).map((s) => layer(s, s.predicateType)),
    ...sboms(manifest.digest).map((s) => layer(s, "https://spdx.dev/Document")),
  ]
  const attestation = put({
    schemaVersion: 2,
    mediaType: OCI_MANIFEST,
    config: { mediaType: OCI_CONFIG, ...config },
    layers,
  })
  const manifests = [
    { mediaType: OCI_MANIFEST, ...manifest, platform: { os: "linux", architecture } },
  ]
  if (attach) {
    manifests.push({
      mediaType: OCI_MANIFEST,
      ...attestation,
      platform: { os: "unknown", architecture: "unknown" },
      annotations: {
        "vnd.docker.reference.type": "attestation-manifest",
        "vnd.docker.reference.digest": manifest.digest,
      },
    })
  }
  const index = put({ schemaVersion: 2, mediaType: OCI_INDEX, manifests })
  const tags = new Map([["1.4.0-full", index.digest]])
  const read = (digest) => {
    const bytes = store.get(digest)
    if (!bytes) throw new Error(`${image}: ${digest} not found`)
    return bytes
  }
  return {
    indexDigest: index.digest,
    manifestDigest: manifest.digest,
    reader: {
      image,
      async manifest(reference) {
        const bytes = read(tags.get(reference) ?? reference)
        const json = JSON.parse(bytes.toString("utf8"))
        return { digest: sha256Digest(bytes), mediaType: json.mediaType, json }
      },
      async blob(descriptor) {
        return read(descriptor.digest)
      },
    },
  }
}
