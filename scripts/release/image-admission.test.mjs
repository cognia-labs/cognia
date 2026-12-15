import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"

import {
  RELEASE_REPOSITORY,
  RELEASE_WORKFLOW,
  admitImage,
  createRegistryReader,
  judgeScan,
  parseChallenge,
  parseRepository,
  platformForTarget,
  provenanceRefusal,
  readAttestations,
  scanProblems,
  sha256Digest,
  statementProblems,
  summarizeGrype,
} from "./image-admission.mjs"
import { describing, memoryRegistry } from "./memory-registry.mjs"

const fixture = JSON.parse(
  readFileSync(
    new URL("../../test-fixtures/updates/provenance-statement.json", import.meta.url),
    "utf8"
  )
)
const expect = {
  manifestDigest: fixture.expect.manifestDigest,
  sourceRevision: fixture.expect.sourceRevision,
  repository: fixture.expect.repository,
  workflow: fixture.expect.workflow,
}
const formats = Object.entries(fixture.statements)

const v1 = (statement) => statement.predicateType === "https://slsa.dev/provenance/v1"
const argsOf = (s) =>
  v1(s)
    ? s.predicate.buildDefinition.externalParameters.request.args
    : s.predicate.invocation.parameters.args
const builderOf = (s) => (v1(s) ? s.predicate.runDetails.builder : s.predicate.builder)
const vcsOf = (s) =>
  v1(s)
    ? s.predicate.runDetails.metadata.buildkit_metadata.vcs
    : s.predicate.metadata["https://mobyproject.org/buildkit@v1#metadata"].vcs

/** The same mutations crates/cognia-update-catalog/src/provenance.rs refuses. */
const MUTATIONS = {
  fork: (s) => (builderOf(s).id = "https://github.com/someone/cognia-next/actions/runs/1"),
  "not actions": (s) => (builderOf(s).id = "https://ci.example/build/1"),
  "pull request": (s) => (argsOf(s)["label:cognia.build.event"] = "pull_request"),
  "pr target": (s) => (argsOf(s)["label:cognia.build.event"] = "pull_request_target"),
  "no event": (s) => delete argsOf(s)["label:cognia.build.event"],
  "other workflow": (s) =>
    (argsOf(s)["label:cognia.build.workflow"] =
      "cognia-labs/cognia-next/.github/workflows/ci.yml@refs/heads/dev"),
  "no workflow": (s) => delete argsOf(s)["label:cognia.build.workflow"],
  "other commit": (s) => (argsOf(s)["label:cognia.build.revision"] = "0".repeat(40)),
  "vcs commit": (s) => (vcsOf(s).revision = "1".repeat(40)),
  "vcs source": (s) => (vcsOf(s).source = "https://github.com/someone/cognia-next.git"),
  "other manifest": (s) => (s.subject[0].digest.sha256 = "f".repeat(64)),
  "not slsa": (s) => (s.predicateType = "https://spdx.dev/Document"),
}

describe("provenance", () => {
  it("names the release workflow the agent expects", () => {
    assert.equal(RELEASE_REPOSITORY, fixture.expect.repository)
    assert.equal(RELEASE_WORKFLOW, fixture.expect.workflow)
  })

  it("admits the release workflow's build in both formats", () => {
    for (const [format, statement] of formats) {
      assert.deepEqual(statementProblems(statement, expect), [], format)
      assert.equal(provenanceRefusal([statement], expect), null, format)
    }
    const rerun = structuredClone(fixture.statements["v0.2"])
    builderOf(rerun).id =
      "https://github.com/cognia-labs/cognia-next/actions/runs/12345678901/attempts/2"
    assert.deepEqual(statementProblems(rerun, expect), [])
  })

  it("refuses every build that is not the release's, as the agent does", () => {
    for (const [format, statement] of formats) {
      for (const [name, mutate] of Object.entries(MUTATIONS)) {
        const changed = structuredClone(statement)
        mutate(changed)
        assert.equal(
          provenanceRefusal([changed], expect)?.code,
          "provenance_mismatch",
          `${format} ${name}`
        )
      }
    }
    assert.equal(provenanceRefusal([], expect).code, "provenance_missing")
  })

  it("takes one admitting statement and needs no VCS record", () => {
    const fork = structuredClone(fixture.statements["v0.2"])
    MUTATIONS.fork(fork)
    assert.equal(provenanceRefusal([fork, fixture.statements.v1], expect), null)
    const bare = structuredClone(fixture.statements["v0.2"])
    delete bare.predicate.metadata["https://mobyproject.org/buildkit@v1#metadata"]
    assert.deepEqual(statementProblems(bare, expect), [])
  })
})

describe("registry", () => {
  it("names the registry and repository of an image", () => {
    assert.deepEqual(parseRepository("ghcr.io/cognia-labs/cognia-server"), {
      registry: "ghcr.io",
      name: "cognia-labs/cognia-server",
      apiBase: "https://ghcr.io",
    })
    assert.equal(parseRepository("alpine").name, "library/alpine")
    assert.equal(parseRepository("alpine").apiBase, "https://registry-1.docker.io")
    assert.equal(parseRepository("registry.local:5000/x").registry, "registry.local:5000")
  })

  it("reads a bearer challenge", () => {
    assert.deepEqual(
      parseChallenge(
        'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:o/x:pull"'
      ),
      { realm: "https://ghcr.io/token", service: "ghcr.io", scope: "repository:o/x:pull" }
    )
    assert.equal(parseChallenge('Basic realm="x"'), null)
  })

  it("answers the challenge once and verifies what it reads", async () => {
    const body = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [],
      })
    )
    const digest = sha256Digest(body)
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push([String(url), init.headers.authorization])
      if (String(url).startsWith("https://ghcr.io/token")) {
        return new Response(JSON.stringify({ token: "t0k" }))
      }
      if (init.headers.authorization !== "Bearer t0k") {
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
        })
      }
      return new Response(body, {
        headers: { "content-type": "application/vnd.oci.image.index.v1+json" },
      })
    }
    const reader = createRegistryReader({ image: "ghcr.io/o/x", fetchImpl })
    const read = await reader.manifest(digest)
    assert.equal(read.digest, digest)
    assert.match(calls[1][0], /scope=repository%3Ao%2Fx%3Apull/)
    await assert.rejects(reader.manifest(`sha256:${"0".repeat(64)}`), /hash to/)
  })

  it("maps an image target to its platform", () => {
    assert.deepEqual(platformForTarget("oci-full-amd64"), { os: "linux", architecture: "amd64" })
    assert.throws(() => platformForTarget("darwin-arm64"), /not an image target/)
  })

  it("reads the statements attached for the platform from the index", async () => {
    const built = memoryRegistry({
      provenance: (manifest) => [describing(fixture.statements["v0.2"], manifest)],
      sboms: () => [
        { predicateType: "https://spdx.dev/Document", predicate: { spdxVersion: "SPDX-2.3" } },
      ],
    })
    const found = await readAttestations(built.reader, "1.4.0-full", {
      os: "linux",
      architecture: "amd64",
    })
    assert.equal(found.indexDigest, built.indexDigest)
    assert.equal(found.manifestDigest, built.manifestDigest)
    assert.equal(found.provenance.length, 1)
    assert.equal(found.sboms.length, 1)
    // A platform manifest's digest pins nothing attached to the index.
    await assert.rejects(
      readAttestations(built.reader, built.manifestDigest, { os: "linux", architecture: "amd64" }),
      /not the image index/
    )
    const bare = memoryRegistry({ attach: false })
    const none = await readAttestations(bare.reader, bare.indexDigest, {
      os: "linux",
      architecture: "amd64",
    })
    assert.deepEqual([none.provenance, none.sboms], [[], []])
  })
})

/** Grype's report, as `grype sbom:… -o json --by-cve` prints it. */
function grype(matches) {
  return {
    descriptor: { name: "grype", version: "0.87.0" },
    matches: matches.map(([id, severity]) => ({
      vulnerability: { id, severity },
      artifact: { name: "pkg" },
    })),
  }
}

describe("vulnerability scan", () => {
  const now = Date.parse("2026-12-01T00:00:00Z")

  it("counts each vulnerability once, at the worst severity it was seen with", () => {
    const summary = summarizeGrype([
      grype([
        ["CVE-1", "High"],
        ["CVE-1", "Critical"],
        ["CVE-2", "Medium"],
        ["CVE-3", "Negligible"],
      ]),
      grype([
        ["CVE-2", "Medium"],
        ["CVE-4", "Low"],
      ]),
    ])
    assert.equal(summary.scanner, "grype 0.87.0")
    assert.deepEqual(summary.findings, { critical: 1, high: 0, medium: 1, low: 1, unknown: 1 })
  })

  it("signs a scan whose blocking findings are all waived, recording only those waivers", () => {
    const summary = summarizeGrype([
      grype([
        ["CVE-1", "High"],
        ["CVE-2", "Medium"],
      ]),
    ])
    const judged = judgeScan({
      summary,
      failOn: "high",
      now,
      waivers: [
        { id: "cve-1", reason: "not reachable", expires: "2027-01-01" },
        { id: "CVE-9", reason: "unrelated", expires: "2027-01-01" },
      ],
    })
    assert.deepEqual(judged.problems, [])
    assert.deepEqual(judged.scan, {
      scannedAt: "2026-12-01T00:00:00Z",
      scanner: "grype 0.87.0",
      failOn: "high",
      findings: { critical: 0, high: 1, medium: 1, low: 0, unknown: 0 },
      waivers: [{ id: "cve-1", reason: "not reachable", expires: "2027-01-01" }],
    })
    assert.deepEqual(scanProblems(judged.scan), [])
  })

  it("refuses an unwaived or expired finding, a bad threshold and a reasonless waiver", () => {
    const summary = summarizeGrype([
      grype([
        ["CVE-1", "Critical"],
        ["CVE-2", "High"],
      ]),
    ])
    const judged = judgeScan({
      summary,
      failOn: "high",
      now,
      waivers: [{ id: "CVE-2", reason: "x", expires: "2026-11-01" }],
    })
    assert.match(judged.problems.join("\n"), /CVE-1 \(critical\) has no waiver/)
    assert.match(judged.problems.join("\n"), /waiver for CVE-2 expired/)
    assert.match(judgeScan({ summary, failOn: "severe", now }).problems.join(), /--fail-on/)
    assert.match(
      judgeScan({
        summary,
        failOn: "critical",
        now,
        waivers: [{ id: "CVE-1", expires: "2027-01-01" }],
      }).problems.join(),
      /needs a reason/
    )
    // Below the threshold, nothing needs a waiver.
    assert.deepEqual(
      judgeScan({ summary: summarizeGrype([grype([["CVE-3", "Low"]])]), failOn: "high", now })
        .problems,
      []
    )
  })

  it("checks a signed scan record the way a host does", () => {
    const scan = {
      scannedAt: "2026-12-01T00:00:00Z",
      scanner: "grype 0.87.0",
      failOn: "high",
      findings: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
      waivers: [],
    }
    assert.match(scanProblems(scan).join(), /fewer waivers/)
    assert.match(scanProblems(undefined).join(), /needs its vulnerabilityScan/)
    assert.match(
      scanProblems({ ...scan, findings: { high: 0 }, scannedAt: "nope" }).join(),
      /scannedAt/
    )
  })
})

describe("admitImage", () => {
  const now = Date.parse("2026-12-01T00:00:00Z")
  const sbom = {
    predicateType: "https://spdx.dev/Document",
    predicate: { spdxVersion: "SPDX-2.3" },
  }

  it("returns the index digest and the scan once provenance and the SBOM admit it", async () => {
    const built = memoryRegistry({
      provenance: (manifest) => [describing(fixture.statements.v1, manifest)],
      sboms: () => [sbom],
    })
    let scanned
    const admitted = await admitImage({
      reader: built.reader,
      reference: "1.4.0-full",
      target: "oci-full-amd64",
      sourceRevision: fixture.expect.sourceRevision,
      now,
      scan: async (sboms) => {
        scanned = sboms
        return [grype([["CVE-2", "Medium"]])]
      },
    })
    assert.equal(admitted.digest, built.indexDigest)
    assert.equal(admitted.vulnerabilityScan.findings.medium, 1)
    assert.deepEqual(scanned, [sbom])
  })

  it("refuses a missing or mismatched provenance, a missing SBOM and a blocking finding", async () => {
    const base = {
      target: "oci-full-amd64",
      sourceRevision: fixture.expect.sourceRevision,
      now,
      scan: async () => [grype([])],
    }
    const unattested = memoryRegistry({ attach: false })
    await assert.rejects(
      admitImage({ ...base, reader: unattested.reader, reference: unattested.indexDigest }),
      /provenance_missing/
    )
    const fork = memoryRegistry({
      provenance: (manifest) => {
        const statement = describing(fixture.statements["v0.2"], manifest)
        MUTATIONS.fork(statement)
        return [statement]
      },
      sboms: () => [sbom],
    })
    await assert.rejects(
      admitImage({ ...base, reader: fork.reader, reference: fork.indexDigest }),
      /provenance_mismatch/
    )
    const sbomless = memoryRegistry({
      provenance: (m) => [describing(fixture.statements["v0.2"], m)],
    })
    await assert.rejects(
      admitImage({ ...base, reader: sbomless.reader, reference: sbomless.indexDigest }),
      /no SPDX SBOM/
    )
    const vulnerable = memoryRegistry({
      provenance: (m) => [describing(fixture.statements["v0.2"], m)],
      sboms: () => [sbom],
    })
    await assert.rejects(
      admitImage({
        ...base,
        reader: vulnerable.reader,
        reference: vulnerable.indexDigest,
        scan: async () => [grype([["CVE-1", "Critical"]])],
      }),
      /CVE-1 \(critical\) has no waiver/
    )
  })
})

it("rejects duplicate or elapsed waivers on a stored scan", () => {
  const waiver = { id: "CVE-1", expires: "2026-12-14T00:00:00Z", reason: "reviewed" }
  const scan = {
    scanner: "scanner",
    scannedAt: "2026-01-01",
    findings: { high: 2 },
    failOn: "high",
    waivers: [waiver, { ...waiver, id: "cve-1" }],
  }
  const errors = scanProblems(scan, Date.parse(waiver.expires)).join()
  assert.match(errors, /expired/)
  assert.match(errors, /duplicate/)
})
