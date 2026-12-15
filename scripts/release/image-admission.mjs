// Release-time image admission (ADR-0265 §2, §3).
//
// Before `update-catalog.mjs host-entries` signs a Compose image, it reads
// what the registry holds at the reference it was given:
//
//   - the reference must resolve to an image index (the digest
//     build-push-action reports for a build with attestations), never one
//     platform's manifest, so the signed digest also pins the attestations;
//   - the SLSA provenance BuildKit attached for the target's platform must say
//     the release workflow built it from the commit being signed. This is the
//     rule a host's deploy agent applies again before it pulls
//     (crates/cognia-update-catalog/src/provenance.rs); both are pinned to
//     test-fixtures/updates/provenance-statement.json;
//   - the SPDX SBOM attached beside it is scanned with grype. A finding at or
//     above the threshold refuses to sign unless a waiver with a reason and an
//     unexpired date names it. The scan (when, which scanner, the threshold,
//     the counts and the waivers used) is signed into the entry and shown in
//     Host updates; a host never scans.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

export const RELEASE_REPOSITORY = "cognia-labs/cognia-next"
export const RELEASE_WORKFLOW = ".github/workflows/images.yml"
export const WORKFLOW_LABEL = "cognia.build.workflow"
export const EVENT_LABEL = "cognia.build.event"
export const REVISION_LABEL = "cognia.build.revision"

/** The severities a scan may refuse on, most severe first. */
export const SEVERITIES = Object.freeze(["critical", "high", "medium", "low"])

const OCI_INDEX = "application/vnd.oci.image.index.v1+json"
const DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json"
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json"
const MANIFEST_ACCEPT = [OCI_INDEX, OCI_MANIFEST, DOCKER_LIST, DOCKER_MANIFEST].join(", ")
const IN_TOTO = "application/vnd.in-toto+json"
const PREDICATE_TYPE = "in-toto.io/predicate-type"
const REFERENCE_TYPE = "vnd.docker.reference.type"
const REFERENCE_DIGEST = "vnd.docker.reference.digest"
const SLSA_PREFIX = "https://slsa.dev/provenance/"
const SLSA_V02 = "https://slsa.dev/provenance/v0.2"
const SLSA_V1 = "https://slsa.dev/provenance/v1"
const SPDX = "https://spdx.dev/Document"
const BUILDKIT_METADATA_V02 = "https://mobyproject.org/buildkit@v1#metadata"
const PULL_REQUEST_EVENTS = ["pull_request", "pull_request_target"]
const OCI_DIGEST = /^sha256:[0-9a-f]{64}$/

// ── Registry ───────────────────────────────────────────────────────────────

/** `ghcr.io/o/cognia-server` → the registry, the repository name, the API base. */
export function parseRepository(image) {
  const parts = image.split("/")
  const first = parts[0]
  const named =
    parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost")
  const registry = named ? first : "docker.io"
  let name = named ? parts.slice(1).join("/") : image
  if (registry === "docker.io" && !name.includes("/")) name = `library/${name}`
  const host = registry === "docker.io" ? "registry-1.docker.io" : registry
  return { registry, name, apiBase: `https://${host}` }
}

export function sha256Digest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

/** `Bearer realm="…",service="…",scope="…"` → its parameters. */
export function parseChallenge(header) {
  const match = /^\s*Bearer\s+(.*)$/i.exec(header ?? "")
  if (!match) return null
  const params = {}
  for (const [, key, value] of match[1].matchAll(/(\w+)="([^"]*)"/g)) params[key] = value
  return params.realm ? params : null
}

/**
 * Reads manifests and blobs of one repository, answering a bearer challenge
 * once (anonymously, or with `REGISTRY_USERNAME` / `REGISTRY_PASSWORD`).
 * Every body is verified against the digest that named it.
 */
export function createRegistryReader({ image, fetchImpl = fetch, credentials } = {}) {
  const { apiBase, name } = parseRepository(image)
  let authorization
  const basic =
    credentials?.username && credentials?.password
      ? `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`
      : undefined

  async function authorize(challengeHeader) {
    const challenge = parseChallenge(challengeHeader)
    if (!challenge) throw new Error(`${image}: the registry asked for credentials it did not name`)
    const url = new URL(challenge.realm)
    if (url.protocol !== "https:") throw new Error(`${image}: token realm ${url} is not https`)
    if (challenge.service) url.searchParams.set("service", challenge.service)
    url.searchParams.set("scope", challenge.scope ?? `repository:${name}:pull`)
    const response = await fetchImpl(url, { headers: basic ? { authorization: basic } : {} })
    if (!response.ok) throw new Error(`${image}: token request answered ${response.status}`)
    const body = await response.json()
    const token = body.token ?? body.access_token
    if (!token) throw new Error(`${image}: the token answer holds no token`)
    authorization = `Bearer ${token}`
  }

  async function get(path, accept) {
    const url = `${apiBase}/v2/${name}/${path}`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers = { ...(accept ? { accept } : {}), ...(authorization ? { authorization } : {}) }
      const response = await fetchImpl(url, { headers, redirect: "follow" })
      if (response.status === 401 && attempt === 0) {
        await authorize(response.headers.get("www-authenticate"))
        continue
      }
      if (!response.ok) throw new Error(`${url} answered ${response.status}`)
      return {
        contentType: response.headers.get("content-type") ?? "",
        bytes: Buffer.from(await response.arrayBuffer()),
      }
    }
    throw new Error(`${url} refused the credentials it asked for`)
  }

  return {
    image,
    /** A manifest by tag or digest; a digest is verified. */
    async manifest(reference) {
      const { contentType, bytes } = await get(`manifests/${reference}`, MANIFEST_ACCEPT)
      const digest = sha256Digest(bytes)
      if (OCI_DIGEST.test(reference) && digest !== reference) {
        throw new Error(`${image}@${reference}: the registry served bytes that hash to ${digest}`)
      }
      const json = JSON.parse(bytes.toString("utf8"))
      return { digest, mediaType: json.mediaType ?? contentType.split(";")[0].trim(), json }
    },
    /** A blob, verified against its descriptor. */
    async blob(descriptor) {
      const { bytes } = await get(`blobs/${descriptor.digest}`)
      const digest = sha256Digest(bytes)
      if (digest !== descriptor.digest || bytes.length !== descriptor.size) {
        throw new Error(`${image}: blob ${descriptor.digest} did not verify`)
      }
      return bytes
    },
  }
}

/** `oci-full-amd64` → linux/amd64. */
export function platformForTarget(target) {
  const architecture = /^oci-[a-z]+-(amd64|arm64)$/.exec(target)?.[1]
  if (!architecture) throw new Error(`${target} is not an image target`)
  return { os: "linux", architecture }
}

function isAttestation(descriptor) {
  return descriptor.annotations?.[REFERENCE_TYPE] === "attestation-manifest"
}

/**
 * Resolve `reference` (tag or digest) to the image index and read the
 * statements attached for `platform`. Refuses a reference that names a single
 * manifest: only an index digest pins the attestations.
 */
export async function readAttestations(reader, reference, platform) {
  const index = await reader.manifest(reference)
  const isIndex =
    [OCI_INDEX, DOCKER_LIST].includes(index.mediaType) || Array.isArray(index.json.manifests)
  if (!isIndex) {
    throw new Error(
      `${reader.image}@${index.digest} is one platform's manifest, not the image index; sign the digest build-push-action reported`
    )
  }
  const runnable = index.json.manifests.find(
    (d) =>
      !isAttestation(d) &&
      d.platform?.os === platform.os &&
      d.platform?.architecture === platform.architecture
  )
  if (!runnable) {
    throw new Error(
      `${reader.image}@${index.digest} has no ${platform.os}/${platform.architecture} image`
    )
  }
  const attestation = index.json.manifests.find(
    (d) => isAttestation(d) && d.annotations?.[REFERENCE_DIGEST] === runnable.digest
  )
  const result = {
    indexDigest: index.digest,
    manifestDigest: runnable.digest,
    provenance: [],
    sboms: [],
  }
  if (!attestation) return result
  const manifest = await reader.manifest(attestation.digest)
  for (const layer of manifest.json.layers ?? []) {
    const predicateType = layer.annotations?.[PREDICATE_TYPE] ?? ""
    if (layer.mediaType !== IN_TOTO) continue
    if (predicateType.startsWith(SLSA_PREFIX)) {
      result.provenance.push(JSON.parse((await reader.blob(layer)).toString("utf8")))
    } else if (predicateType === SPDX) {
      result.sboms.push(JSON.parse((await reader.blob(layer)).toString("utf8")))
    }
  }
  return result
}

// ── Provenance ─────────────────────────────────────────────────────────────

const lower = (value) => String(value ?? "").toLowerCase()

function normalizedSource(source) {
  const trimmed = lower(source).trim().replace(/\/+$/, "")
  return trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed
}

/**
 * Everything `statement` fails to say about the build of `manifestDigest`
 * from `sourceRevision`; empty when it admits the release. The same rule as
 * `statement_problems` in crates/cognia-update-catalog/src/provenance.rs.
 */
export function statementProblems(
  statement,
  { manifestDigest, sourceRevision, repository = RELEASE_REPOSITORY, workflow = RELEASE_WORKFLOW }
) {
  const problems = []
  const predicateType = statement?.predicateType ?? ""
  if (predicateType !== SLSA_V02 && predicateType !== SLSA_V1) {
    return [`predicate type ${JSON.stringify(predicateType)} is not SLSA provenance v0.2 or v1`]
  }
  const v1 = predicateType === SLSA_V1
  const predicate = statement.predicate ?? {}
  const wantedHex = lower(manifestDigest.replace(/^sha256:/, ""))
  if (!(statement.subject ?? []).some((subject) => lower(subject?.digest?.sha256) === wantedHex)) {
    problems.push(`it describes another manifest than ${manifestDigest}`)
  }
  const repo = lower(repository)
  const builderId = String((v1 ? predicate.runDetails?.builder?.id : predicate.builder?.id) ?? "")
  const runPath = lower(builderId).startsWith(`https://github.com/${repo}/actions/runs/`)
    ? builderId.slice(`https://github.com/${repo}/actions/runs/`.length)
    : null
  if (runPath === null || !/^\d+(\/attempts\/\d+)?$/.test(runPath)) {
    problems.push(
      `builder ${JSON.stringify(builderId)} is not a GitHub Actions run of ${repository}`
    )
  }
  const args =
    (v1
      ? predicate.buildDefinition?.externalParameters?.request?.args
      : predicate.invocation?.parameters?.args) ?? {}
  const label = (name) =>
    typeof args[`label:${name}`] === "string" ? args[`label:${name}`] : undefined
  const builtBy = label(WORKFLOW_LABEL)
  const workflowPrefix = `${repo}/${lower(workflow.replace(/^\.\//, ""))}@`
  if (builtBy === undefined) problems.push(`the build names no workflow (${WORKFLOW_LABEL})`)
  else if (!lower(builtBy).startsWith(workflowPrefix)) {
    problems.push(
      `it was built by workflow ${JSON.stringify(builtBy)}, not ${repository}/${workflow}`
    )
  }
  const event = label(EVENT_LABEL)
  if (event === undefined || !event.trim())
    problems.push(`the build names no event (${EVENT_LABEL})`)
  else if (PULL_REQUEST_EVENTS.includes(event)) problems.push(`it was built for a ${event} event`)
  const revision = label(REVISION_LABEL)
  if (revision === undefined) problems.push(`the build names no commit (${REVISION_LABEL})`)
  else if (lower(revision) !== lower(sourceRevision)) {
    problems.push(`it was built from ${revision}, not the release's ${sourceRevision}`)
  }
  const vcs = v1
    ? predicate.runDetails?.metadata?.buildkit_metadata?.vcs
    : predicate.metadata?.[BUILDKIT_METADATA_V02]?.vcs
  if (typeof vcs?.revision === "string" && lower(vcs.revision) !== lower(sourceRevision)) {
    problems.push(`BuildKit recorded commit ${vcs.revision}, not the release's ${sourceRevision}`)
  }
  if (
    typeof vcs?.source === "string" &&
    normalizedSource(vcs.source) !== `https://github.com/${repo}`
  ) {
    problems.push(`BuildKit recorded source ${vcs.source}, not ${repository}`)
  }
  return problems
}

/** `null` when one statement admits; otherwise `{ code, detail }`. */
export function provenanceRefusal(statements, expect) {
  if (!statements.length) {
    return {
      code: "provenance_missing",
      detail: `no SLSA provenance is attached for ${expect.manifestDigest}`,
    }
  }
  let first
  for (const statement of statements) {
    const problems = statementProblems(statement, expect)
    if (!problems.length) return null
    first ??= problems
  }
  return { code: "provenance_mismatch", detail: first.join("; ") }
}

// ── Vulnerability scan ─────────────────────────────────────────────────────

function severityOf(raw) {
  const value = lower(raw)
  return SEVERITIES.includes(value) ? value : "unknown"
}

const RANK = Object.fromEntries(
  [...SEVERITIES, "unknown"].map((severity, index) => [severity, index])
)

/** Grype's JSON → distinct vulnerability ids per severity (the worst seen for each). */
export function summarizeGrype(reports) {
  const worst = new Map()
  let scanner
  for (const report of reports) {
    const { name, version } = report?.descriptor ?? {}
    if (name && version) scanner = `${name} ${version}`
    for (const match of report?.matches ?? []) {
      const id = match?.vulnerability?.id
      if (!id) continue
      const severity = severityOf(match.vulnerability.severity)
      const seen = worst.get(id)
      if (seen === undefined || RANK[severity] < RANK[seen]) worst.set(id, severity)
    }
  }
  const findings = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 }
  for (const severity of worst.values()) findings[severity] += 1
  return { scanner, findings, severities: worst }
}

/** Every problem with a waivers file's contents. */
export function waiverProblems(waivers) {
  if (!Array.isArray(waivers)) return ["waivers must be an array"]
  const problems = []
  const ids = new Set()
  for (const [index, waiver] of waivers.entries()) {
    const where = `waiver ${index + 1}`
    if (typeof waiver?.id !== "string" || !waiver.id.trim()) problems.push(`${where}: needs an id`)
    else {
      const id = lower(waiver.id.trim())
      if (ids.has(id)) problems.push(`${where}: duplicate waiver id ${waiver.id}`)
      ids.add(id)
    }
    if (typeof waiver?.reason !== "string" || !waiver.reason.trim())
      problems.push(`${where}: needs a reason`)
    if (Number.isNaN(Date.parse(waiver?.expires ?? "")))
      problems.push(`${where}: needs an expires date`)
  }
  return problems
}

/**
 * The signed record of a scan, or the reasons it refuses to sign: every
 * finding at or above `failOn` needs an unexpired waiver naming it. Waivers
 * that name nothing blocking are left out of the record.
 */
export function judgeScan({ summary, failOn, waivers = [], now = Date.now() }) {
  const problems = []
  if (!SEVERITIES.includes(failOn))
    problems.push(`--fail-on must be one of ${SEVERITIES.join(", ")}`)
  if (!summary.scanner) problems.push("the scanner did not name itself and its version")
  problems.push(...waiverProblems(waivers))
  if (problems.length) return { problems }
  const used = []
  for (const [id, severity] of [...summary.severities].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (RANK[severity] > RANK[failOn]) continue
    const waiver = waivers.find((candidate) => lower(candidate.id) === lower(id))
    if (!waiver) problems.push(`${id} (${severity}) has no waiver`)
    else if (!(Date.parse(waiver.expires) > now))
      problems.push(`the waiver for ${id} expired on ${waiver.expires}`)
    else used.push({ id: waiver.id, reason: waiver.reason, expires: waiver.expires })
  }
  if (problems.length) return { problems }
  return {
    problems,
    scan: {
      scannedAt: new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"),
      scanner: summary.scanner,
      failOn,
      findings: summary.findings,
      waivers: used,
    },
  }
}

/** Every problem with a signed scan record; the rule `VulnerabilityScan::admits` repeats on a host. */
export function scanProblems(scan, now = Date.now()) {
  if (!scan || typeof scan !== "object") return ["an image needs its vulnerabilityScan"]
  const problems = []
  if (Number.isNaN(Date.parse(scan.scannedAt ?? "")))
    problems.push("vulnerabilityScan.scannedAt must be a date")
  if (typeof scan.scanner !== "string" || !scan.scanner.trim())
    problems.push("vulnerabilityScan.scanner is empty")
  if (!SEVERITIES.includes(scan.failOn))
    problems.push(`vulnerabilityScan.failOn must be one of ${SEVERITIES.join(", ")}`)
  const counts = scan.findings ?? {}
  for (const severity of [...SEVERITIES, "unknown"]) {
    if (!Number.isInteger(counts[severity] ?? 0) || (counts[severity] ?? 0) < 0) {
      problems.push(`vulnerabilityScan.findings.${severity} must be a count`)
    }
  }
  problems.push(
    ...waiverProblems(scan.waivers ?? []).map((problem) => `vulnerabilityScan ${problem}`)
  )
  if (Array.isArray(scan.waivers)) {
    for (const waiver of scan.waivers) {
      if (Date.parse(waiver?.expires) <= now)
        problems.push(`vulnerabilityScan waiver ${waiver.id} expired on ${waiver.expires}`)
    }
  }
  if (SEVERITIES.includes(scan.failOn)) {
    const blocking = SEVERITIES.slice(0, SEVERITIES.indexOf(scan.failOn) + 1).reduce(
      (sum, severity) => sum + (counts[severity] ?? 0),
      0
    )
    if (blocking > (scan.waivers ?? []).length) {
      problems.push(
        `vulnerabilityScan has ${blocking} findings at or above ${scan.failOn} and fewer waivers`
      )
    }
  }
  return problems
}

const run = promisify(execFile)

/** Runs grype over each SPDX document; returns its JSON reports. */
export async function scanWithGrype(sboms, { grype = "grype" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cognia-sbom-"))
  try {
    const reports = []
    for (const [index, statement] of sboms.entries()) {
      const path = join(dir, `sbom-${index}.spdx.json`)
      writeFileSync(path, JSON.stringify(statement.predicate ?? {}))
      const { stdout } = await run(grype, [`sbom:${path}`, "-o", "json", "--by-cve"], {
        maxBuffer: 256 * 1024 * 1024,
      })
      reports.push(JSON.parse(stdout))
    }
    return reports
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Everything `host-entries` signs about an image: the index digest, after
 * its provenance and its SBOM scan admit it. Throws with every reason when
 * they do not.
 */
export async function admitImage({
  reader,
  reference,
  target,
  sourceRevision,
  repository = RELEASE_REPOSITORY,
  workflow = RELEASE_WORKFLOW,
  failOn = "high",
  waivers = [],
  scan = scanWithGrype,
  now = Date.now(),
}) {
  const attested = await readAttestations(reader, reference, platformForTarget(target))
  const refusal = provenanceRefusal(attested.provenance, {
    manifestDigest: attested.manifestDigest,
    sourceRevision,
    repository,
    workflow,
  })
  if (refusal)
    throw new Error(
      `refusing to sign ${reader.image}@${attested.indexDigest}: ${refusal.code}: ${refusal.detail}`
    )
  if (!attested.sboms.length) {
    throw new Error(
      `refusing to sign ${reader.image}@${attested.indexDigest}: no SPDX SBOM is attached to scan`
    )
  }
  const judged = judgeScan({
    summary: summarizeGrype(await scan(attested.sboms)),
    failOn,
    waivers,
    now,
  })
  if (judged.problems.length) {
    throw new Error(
      `refusing to sign ${reader.image}@${attested.indexDigest}:\n  ${judged.problems.join("\n  ")}`
    )
  }
  return { digest: attested.indexDigest, vulnerabilityScan: judged.scan }
}
