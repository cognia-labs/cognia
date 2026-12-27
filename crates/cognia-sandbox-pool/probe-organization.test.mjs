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
