import assert from "node:assert/strict"
import test from "node:test"
import { configure, receipt } from "./probe-organization.mjs"

const image = {
  registry: "ghcr.io",
  repository: "cognia/runner",
  digest: "sha256:" + "a".repeat(64),
}
const baseline = {
  multiTenant: true,
  sandboxPool: { enabled: true },
  revision: 6,
  entries: [{ id: "default", image }],
  defaultEntryId: "default",
  bundle: { current: { ...image, digest: "sha256:" + "b".repeat(64) } },
}
const report = {
  user: { uid: 10001, gid: 10001, groups: [10001] },
  workspaceWritable: true,
  libc: "glibc",
}

test("a probe can touch only its own class of volume", () => {
  const config = configure("personalExecution", "dep", 3, baseline)
  assert.equal(config.volume, "dep_private_volumes")
  assert.equal(configure("workspaceExecution", "dep", 3, baseline).volume, "dep_workspace_roots")
  assert.throws(() => configure("assistance", "dep", 3, baseline))
  assert.throws(() => configure("personalExecution", "dep", 0, baseline))
  assert.throws(() => configure("personalExecution", "dep", 3, { ...baseline, multiTenant: false }))
})

test("every other image and bundle gets a proof of its own beside the default one", () => {
  const digest = (fill) => "sha256:" + fill.repeat(64)
  const several = {
    ...baseline,
    entries: [
      ...baseline.entries,
      { id: "node", image: { ...image, digest: digest("c") } },
      { id: "old", image: { ...image, digest: digest("d") }, revokedAt: 1 },
    ],
    bundle: { ...baseline.bundle, retained: [{ ...image, digest: digest("e") }] },
  }
  const of = (...chosen) => configure("workspaceExecution", "dep", 3, several, ...chosen)
  const file = (img, bundle) => `workspaceExecution.${img.repeat(12)}-${bundle.repeat(12)}.json`

  assert.equal(of().file, "workspaceExecution.json")
  assert.equal(of("default", digest("b")).file, "workspaceExecution.json")
  assert.equal(of("node").file, file("c", "b"))
  assert.equal(of("node").image, "ghcr.io/cognia/runner@" + digest("c"))
  assert.equal(of(undefined, digest("e")).file, file("a", "e"))
  // An image from an organization's own catalog, or an approved repository's.
  const own = "docker.io/library/node@" + digest("f")
  assert.equal(of(own, digest("e")).image, own)
  assert.equal(of(own, digest("e")).file, file("f", "e"))

  for (const bad of ["old", "unknown", "docker.io/library/node:22"]) assert.throws(() => of(bad))
  assert.throws(() => of("node", digest("9")))

  const proof = receipt(of("node", digest("e")), report, "6.1", 100)
  assert.equal(proof.imageDigest, digest("c"))
  assert.equal(proof.templateDigest, digest("e"))
  assert.deepEqual(
    ["file", "image", "bundle", "volume"].filter((key) => key in proof),
    []
  )
})

test("a partial or privileged guest report cannot produce an execution proof", () => {
  const config = configure("personalExecution", "dep", 3, baseline)
  for (const bad of [
    { workspaceWritable: false },
    { user: { ...report.user, groups: [0] } },
    { user: { ...report.user, uid: 0 } },
    { problems: ["untrusted"] },
  ]) {
    assert.throws(() => receipt(config, { ...report, ...bad }, "6.1", 100))
  }
  const proof = receipt(config, report, "6.1", 100)
  assert.equal(proof.templateDigest, baseline.bundle.current.digest)
  assert.equal(proof.imageDigest, image.digest)
  assert.equal(proof.expiresAtMs, 240100)
  assert.equal(proof.policyDigest, "rev-6")
})
