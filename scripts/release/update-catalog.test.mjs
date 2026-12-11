import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  FIXTURE_NOW,
  FIXTURE_PATH,
  FIXTURE_SCAN,
  FIXTURE_SEEDS,
  HOST_TARGETS,
  ROLES,
  buildFixture,
  buildRoot,
  canonicalize,
  entryProblems,
  hostEntries,
  hostStageBodies,
  keyFromSeed,
  keygen,
  main,
  parseArgs,
  readRoleKeys,
  repoContractIdentity,
  repoSourceRevision,
  signCatalog,
  trustRootEnvValue,
  verifyCatalog,
} from "./update-catalog.mjs"
import { describing, memoryRegistry } from "./memory-registry.mjs"

const keys = Object.fromEntries(ROLES.map((role) => [role, keyFromSeed(FIXTURE_SEEDS[role])]))
const root = buildRoot(keys, { version: 1, expires: "2036-01-01T00:00:00Z" })
const identity = {
  contractVersion: 3,
  catalogHash: "a".repeat(64),
  sourceRevision: "3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39",
}
const imageArtifact = (digest = `sha256:${"d".repeat(64)}`) => ({
  repository: "ghcr.io/o/cognia-server",
  digest,
  vulnerabilityScan: structuredClone(FIXTURE_SCAN),
})

function release(version = "1.4.0", overrides = {}) {
  return hostEntries({
    version,
    channel: "stable",
    target: "darwin-arm64",
    releasedAt: "2026-10-11T00:00:00Z",
    ...identity,
    archive: { url: "https://example.test/host.tar.gz", sha256: "b".repeat(64), sizeBytes: 10 },
    ...overrides,
  })
}

describe("canonicalize", () => {
  it("sorts keys by UTF-16 code unit and drops undefined, like the client", () => {
    assert.equal(
      canonicalize({ b: 1, a: [2, { d: undefined, c: "x" }] }),
      '{"a":[2,{"c":"x"}],"b":1}'
    )
    // U+1F602 (D83D…) sorts before U+FB33 in UTF-16, after it in UTF-8.
    assert.equal(canonicalize({ דּ: 1, "\u{1F602}": 2 }), '{"\u{1F602}":2,"דּ":1}')
  })
})

describe("keys", () => {
  it("derives the same key and id from a seed every time", () => {
    const again = keyFromSeed(FIXTURE_SEEDS.root)
    assert.equal(again.publicKey, keys.root.publicKey)
    assert.match(again.keyid, /^[0-9a-f]{64}$/)
    assert.throws(() => keyFromSeed("nope"), /32 bytes/)
  })

  it("writes one private key per role and never overwrites one", () => {
    const dir = mkdtempSync(join(tmpdir(), "update-keys-"))
    try {
      const written = keygen(dir, FIXTURE_SEEDS)
      assert.equal(written.targets.keyid, keys.targets.keyid)
      assert.equal(statSync(join(dir, "root.key.json")).mode & 0o777, 0o600)
      assert.equal(readRoleKeys(dir).snapshot.publicKey, keys.snapshot.publicKey)
      assert.throws(() => keygen(dir), /never overwritten/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("root", () => {
  it("names one key per role and encodes the trust root for both clients", () => {
    assert.deepEqual(Object.keys(root.signed.roles).sort(), [...ROLES].sort())
    const decoded = JSON.parse(Buffer.from(trustRootEnvValue(root), "base64").toString("utf8"))
    assert.deepEqual(decoded, root.signed)
  })

  it("has a rotated root co-signed by the root it replaces", () => {
    const rotated = keyFromSeed("5".repeat(64))
    const next = buildRoot(
      { ...keys, root: rotated },
      {
        version: 2,
        expires: "2036-01-01T00:00:00Z",
        previousRootKeys: [keys.root],
      }
    )
    assert.deepEqual(
      next.signatures.map((s) => s.keyid),
      [rotated.keyid, keys.root.keyid]
    )
    // A client trusting the old root accepts it.
    const bundle = signCatalog({
      keys: { ...keys, root: rotated },
      root: next,
      entries: release(),
      now: FIXTURE_NOW,
    })
    assert.equal(verifyCatalog(bundle, root.signed, FIXTURE_NOW).version, 1)
  })
})

describe("host entries", () => {
  it("publishes a release as a server entry with the artifact and a brain entry with its identity", () => {
    const [server, brain] = release()
    assert.equal(server.kind, "host-server")
    assert.equal(server.sha256, "b".repeat(64))
    assert.equal(brain.kind, "host-brain")
    assert.equal(brain.url, undefined)
    assert.equal(brain.contractVersion, server.contractVersion)
  })

  it("pins a Compose host to an image digest", () => {
    const [server] = hostEntries({
      version: "1.4.0",
      channel: "stable",
      target: "oci-full-amd64",
      releasedAt: "2026-10-11T00:00:00Z",
      ...identity,
      image: imageArtifact(),
    })
    assert.equal(server.digest, `sha256:${"d".repeat(64)}`)
    assert.equal(server.sourceRevision, identity.sourceRevision)
    assert.equal(server.vulnerabilityScan.findings.high, 1)
    assert.throws(
      () =>
        hostEntries({
          version: "1.4.0",
          channel: "stable",
          target: "oci-full-amd64",
          releasedAt: "x",
          ...identity,
          image: { repository: "ghcr.io/o/cognia-server:latest", digest: "latest" },
        }),
      /without a tag or digest[\s\S]*sha256: digest[\s\S]*needs its vulnerabilityScan/
    )
  })

  it("names the commit every release was built from and the scan every image was admitted with", () => {
    const [server, brain] = release()
    assert.match(
      entryProblems([{ ...server, sourceRevision: undefined }, brain]).join(),
      /sourceRevision must be the 40-character commit/
    )
    assert.match(
      entryProblems([{ ...server, sourceRevision: "v1.4.0" }, brain]).join(),
      /sourceRevision/
    )
    const [imageServer, imageBrain] = hostEntries({
      version: "1.4.0",
      channel: "stable",
      target: "oci-full-amd64",
      releasedAt: "2026-10-11T00:00:00Z",
      ...identity,
      image: imageArtifact(),
    })
    const unwaived = { ...FIXTURE_SCAN, waivers: [] }
    assert.match(
      entryProblems([{ ...imageServer, vulnerabilityScan: unwaived }, imageBrain]).join(),
      /fewer waivers/
    )
    assert.match(
      entryProblems([{ ...imageServer, vulnerabilityScan: undefined }, imageBrain]).join(),
      /needs its vulnerabilityScan/
    )
    assert.deepEqual(entryProblems([imageServer, imageBrain]), [])
  })

  it("reads this tree's commit", () => {
    assert.match(repoSourceRevision(), /^[0-9a-f]{40}$/)
  })

  it("refuses a half-published release, a contract split and a half revocation", () => {
    const [server, brain] = release()
    assert.match(entryProblems([server]).join(), /no host-brain entry/)
    assert.match(entryProblems([brain]).join(), /no host-server entry/)
    assert.match(
      entryProblems([server, { ...brain, contractVersion: 4 }]).join(),
      /different contracts/
    )
    assert.match(
      entryProblems([{ ...server, revoked: true }, brain]).join(),
      /revoke the server and brain together/
    )
    assert.match(entryProblems([server, brain, brain]).join(), /listed twice/)
    assert.match(entryProblems([{ ...server, url: "http://plain" }, brain]).join(), /https url/)
    assert.deepEqual(entryProblems([server, brain]), [])
  })

  it("publishes an archive for every machine the remote installer resolves", () => {
    // cognia-host-installer maps a probed machine to one of these targets and
    // downloads its archive from the catalog, so each must be an archive target.
    const probe = readFileSync(
      new URL("../../crates/cognia-host-installer/src/probe.rs", import.meta.url),
      "utf8"
    )
    const resolved = [...probe.matchAll(/RemoteArch::\w+\) => "([a-z0-9-]+)"/g)].map((m) => m[1])
    assert.deepEqual(resolved.sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"])
    for (const target of resolved) assert.equal(HOST_TARGETS[target], "archive", target)
    const [linux] = hostStageBodies(release("1.4.0", { target: "linux-arm64" }))
    assert.deepEqual([linux.target, linux.arch], ["linux", "arm64"])
  })

  it("leaves other kinds alone", () => {
    assert.deepEqual(entryProblems([{ kind: "desktop", assetId: "app", version: "1.0.0" }]), [])
  })

  it("reads this tree's contract identity", () => {
    const repo = repoContractIdentity()
    assert.ok(Number.isInteger(repo.contractVersion))
    assert.match(repo.catalogHash, /^[0-9a-f]{64}$/)
  })

  it("stages only the server rows, split into the Worker's target and arch", () => {
    const bodies = hostStageBodies([...release(), ...release("1.5.0", { channel: "beta" })])
    assert.equal(bodies.length, 2)
    assert.deepEqual(
      {
        target: bodies[0].target,
        arch: bodies[0].arch,
        digest: bodies[0].digest,
        kind: bodies[0].kind,
      },
      { target: "darwin", arch: "arm64", digest: "b".repeat(64), kind: "host-server" }
    )
    const [image] = hostStageBodies(
      hostEntries({
        version: "1.4.0",
        channel: "stable",
        target: "oci-slim-amd64",
        releasedAt: "2026-10-11T00:00:00Z",
        ...identity,
        image: imageArtifact(),
      })
    )
    assert.deepEqual(
      [image.target, image.arch, image.url],
      ["oci-slim", "amd64", "ghcr.io/o/cognia-server"]
    )
  })
})

describe("signing", () => {
  it("signs a catalog the client checks accept, one version past the previous bundle", () => {
    const first = signCatalog({ keys, root, entries: release(), now: FIXTURE_NOW })
    assert.equal(verifyCatalog(first, root.signed, FIXTURE_NOW).version, 1)
    const second = signCatalog({
      keys,
      root,
      entries: release("1.5.0"),
      previous: first,
      now: FIXTURE_NOW,
    })
    assert.deepEqual(
      [
        second.targets.signed.version,
        second.snapshot.signed.version,
        second.timestamp.signed.version,
      ],
      [2, 2, 2]
    )
  })

  it("refuses to sign what a host would refuse", () => {
    const [server] = release()
    assert.throws(
      () => signCatalog({ keys, root, entries: [server], now: FIXTURE_NOW }),
      /refusing to sign/
    )
  })

  it("rejects a tampered entry, a foreign key and a stale bundle", () => {
    const bundle = signCatalog({ keys, root, entries: release(), now: FIXTURE_NOW })
    const tampered = structuredClone(bundle)
    tampered.targets.signed.entries[0].sha256 = "e".repeat(64)
    assert.throws(() => verifyCatalog(tampered, root.signed, FIXTURE_NOW), /targets: 0 valid/)

    // A key the root does not name: the signer refuses to emit it at all.
    const stranger = keyFromSeed("6".repeat(64))
    assert.throws(
      () =>
        signCatalog({
          keys: { ...keys, targets: stranger },
          root,
          entries: release(),
          now: FIXTURE_NOW,
        }),
      /targets: 0 valid/
    )

    assert.throws(
      () => verifyCatalog(bundle, root.signed, FIXTURE_NOW + 400 * 86_400_000),
      /expired/
    )
  })
})

describe("fixture", () => {
  it("is what the tool builds today", () => {
    const committed = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"))
    assert.deepEqual(committed, JSON.parse(JSON.stringify(buildFixture())))
    assert.equal(
      verifyCatalog(committed.bundle, committed.trustRoot, FIXTURE_NOW).entries.length,
      8
    )
  })
})

describe("cli", () => {
  it("parses flags and repeats --also-sign", () => {
    assert.deepEqual(parseArgs(["root", "--keys", "k", "--also-sign", "a", "--also-sign", "b"]), {
      command: "root",
      options: { _: [], keys: "k", "also-sign": ["a", "b"] },
    })
    assert.throws(() => parseArgs(["sign", "--keys"]), /needs a value/)
  })

  it("goes from keys to a verified bundle through the commands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "update-cli-"))
    const log = console.log
    console.log = () => {}
    try {
      const archive = join(dir, "host.tar.gz")
      writeFileSync(archive, "archive bytes")
      await main(["keygen", "--keys", join(dir, "keys")])
      await main([
        "root",
        "--keys",
        join(dir, "keys"),
        "--version",
        "1",
        "--expires",
        "2099-01-01T00:00:00Z",
        "--out",
        join(dir, "root.json"),
      ])
      await main([
        "host-entries",
        "--version",
        "1.4.0",
        "--channel",
        "stable",
        "--target",
        "darwin-arm64",
        "--archive",
        archive,
        "--url",
        "https://example.test/host.tar.gz",
        "--out",
        join(dir, "entries.json"),
      ])
      const provenance = JSON.parse(
        readFileSync(
          new URL("../../test-fixtures/updates/provenance-statement.json", import.meta.url),
          "utf8"
        )
      )
      const built = memoryRegistry({
        image: "ghcr.io/o/cognia-server",
        provenance: (manifest) => [describing(provenance.statements["v0.2"], manifest)],
        sboms: () => [{ predicateType: "https://spdx.dev/Document", predicate: {} }],
      })
      const deps = {
        registryReader: () => built.reader,
        scan: async () => [
          {
            descriptor: { name: "grype", version: "0.87.0" },
            matches: [{ vulnerability: { id: "CVE-2026-0002", severity: "High" } }],
          },
        ],
        now: () => Date.parse("2026-12-01T00:00:00Z"),
      }
      const waivers = join(dir, "waivers.json")
      writeFileSync(
        waivers,
        JSON.stringify([{ id: "CVE-2026-0002", reason: "not reachable", expires: "2027-03-01" }])
      )
      const imageArgs = [
        "host-entries",
        "--version",
        "1.4.0",
        "--channel",
        "stable",
        "--target",
        "oci-full-amd64",
        "--image",
        "ghcr.io/o/cognia-server",
        "--source-revision",
        provenance.expect.sourceRevision,
        "--out",
        join(dir, "entries.json"),
      ]
      // Without the waiver, the high finding refuses to sign.
      await assert.rejects(main([...imageArgs, "--tag", "1.4.0-full"], deps), /has no waiver/)
      // Another commit than the one the workflow built refuses too.
      await assert.rejects(
        main(
          [...imageArgs, "--tag", "1.4.0-full", "--waivers", waivers].map((arg) =>
            arg === provenance.expect.sourceRevision ? "0".repeat(40) : arg
          ),
          deps
        ),
        /provenance_mismatch/
      )
      await main([...imageArgs, "--tag", "1.4.0-full", "--waivers", waivers], deps)
      await main([
        "sign",
        "--keys",
        join(dir, "keys"),
        "--root",
        join(dir, "root.json"),
        "--entries",
        join(dir, "entries.json"),
        "--out",
        join(dir, "bundle.json"),
      ])
      await main(["verify", "--bundle", join(dir, "bundle.json"), "--root", join(dir, "root.json")])
      const entries = JSON.parse(readFileSync(join(dir, "entries.json"), "utf8"))
      assert.equal(entries.length, 4)
      assert.equal(entries[0].sizeBytes, "archive bytes".length)
      assert.match(entries[0].sourceRevision, /^[0-9a-f]{40}$/)
      // The tag resolved to the index digest, and the scan was signed in.
      assert.equal(entries[2].digest, built.indexDigest)
      assert.equal(entries[2].sourceRevision, provenance.expect.sourceRevision)
      assert.deepEqual(entries[2].vulnerabilityScan.waivers, [
        { id: "CVE-2026-0002", reason: "not reachable", expires: "2027-03-01" },
      ])
      await assert.rejects(main(["bogus"]), /usage:/)
    } finally {
      console.log = log
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rejects blank or conflicting releaseNotes for the same channel and version (G03)", () => {
    assert.throws(() => release("1.4.0", { releaseNotes: "   " }), /releaseNotes cannot be blank/)
    const blank = release("1.4.0").map((e) => ({ ...e, releaseNotes: "   " }))
    assert.ok(entryProblems(blank).some((p) => /releaseNotes cannot be blank/.test(p)))

    const conflicting = [
      ...release("1.4.0", { target: "darwin-arm64", releaseNotes: "Notes A" }),
      ...release("1.4.0", { target: "linux-x64", releaseNotes: "Notes B" }),
    ]
    assert.ok(entryProblems(conflicting).some((p) => /conflicting releaseNotes/.test(p)))

    const consistent = [
      ...release("1.4.0", { target: "darwin-arm64", releaseNotes: "Same reviewed notes" }),
      ...release("1.4.0", { target: "linux-x64", releaseNotes: "Same reviewed notes" }),
    ]
    assert.deepEqual(entryProblems(consistent), [])
  })
})
