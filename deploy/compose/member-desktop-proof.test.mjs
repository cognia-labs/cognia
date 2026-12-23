import assert from "node:assert/strict"
import test from "node:test"

import { drift, facts, freezes, receipt, startOf } from "./member-desktop-proof.mjs"

const digest = `sha256:${"a".repeat(64)}`
const desktopImage = `ghcr.io/cognia/desktop@${digest}`
const info = {
  Architecture: "aarch64",
  KernelVersion: "6.8.0",
  ServerVersion: "29.5.2",
  Runtimes: { runsc: { path: "/usr/bin/runsc", runtimeArgs: ["--platform=systrap"] } },
}
/** A Docker that answers from `state` and remembers what it was asked. */
function fake(state = {}) {
  const asked = []
  let paused = false
  const run = async (...args) => {
    asked.push(args)
    const [verb] = args
    if (verb === "info") return JSON.stringify({ ...info, ...state.info })
    if (args.at(-1) === "runsc") {
      return (
        state.files ??
        `${state.sentry ?? "cafe"}  gvisor-bin/gvisor_sentry\n${state.sum ?? "f00d"}  runsc`
      )
    }
    if (verb === "pause") paused = !state.stuck
    if (verb === "unpause") paused = false
    if (args.includes("{{.State.Paused}}")) return String(paused)
    if (verb === "inspect") return state.image ?? "sha256:one"
    return ""
  }
  return { run, asked }
}
const read = (state) => facts(fake(state).run, { project: "org-a", desktopImage, tool: "tool" })
const record = async () => ({ version: 1, passed: true, facts: await read() })

test("the same Host does not drift", async () => {
  assert.equal(drift(await record(), await read()), null)
})

test("any change to what was qualified is drift", async () => {
  const was = await record()
  for (const [state, name] of [
    [{ info: { KernelVersion: "6.9" } }, "kernelVersion"],
    [{ info: { ServerVersion: "30" } }, "dockerVersion"],
    [{ info: { Architecture: "x86_64" } }, "architecture"],
    [{ sum: "beef" }, "runtime.files.runsc"],
    [{ sentry: "beef" }, "runtime.files.gvisor-bin/gvisor_sentry"],
    [{ files: "f00d  runsc" }, "runtime.files.gvisor-bin/gvisor_sentry"],
    [{ image: "sha256:two" }, "services.member-volumes"],
    [{ info: { Runtimes: { runsc: { path: "/usr/bin/runsc" } } } }, "runtime.args.0"],
  ]) {
    assert.equal(drift(was, await read(state)), `${name} changed`)
  }
  const other = await facts(fake().run, {
    project: "org-a",
    desktopImage: desktopImage.replace(/a{64}/, "b".repeat(64)),
    tool: "tool",
  })
  assert.equal(drift(was, other), "desktopImage changed")
})

test("a failed or missing qualification opens nothing", async () => {
  const now = await read()
  for (const bad of [null, {}, { ...(await record()), passed: false }]) {
    assert.equal(drift(bad, now), "no passed qualification")
  }
})

test("a runtime that Docker looks up by name is refused", async () => {
  await assert.rejects(read({ info: { Runtimes: { runsc: { path: "runsc" } } } }), /full path/)
  await assert.rejects(read({ info: { Runtimes: {} } }), /full path/)
  await assert.rejects(read({ files: "" }), /could not be read/)
})

test("a guest that does not freeze is seen, and removed either way", async () => {
  for (const stuck of [false, true]) {
    const { run, asked } = fake({ stuck })
    assert.equal(await freezes(run, { desktopImage }), !stuck)
    assert.deepEqual(asked.at(-1).slice(0, 2), ["rm", "-f"])
  }
})

test("a proof names its Host and claims nothing about assistance", async () => {
  const base = { record: await record(), deployment: "org-a", generation: 3, revision: 7 }
  const proof = receipt({ ...base, provedAtMs: 100 })
  assert.equal(proof.imageDigest, digest)
  assert.match(proof.templateDigest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(proof.policyDigest, "rev-7")
  // The Host refuses a proof that claims more than five minutes.
  assert.ok(proof.expiresAtMs - proof.provedAtMs < 300_000)
  assert.equal(proof.perRecipientStreamRevokeVerified, false)
  assert.throws(() => receipt({ ...base, generation: 0 }))
  assert.throws(() => receipt({ ...base, deployment: "../x" }))
  assert.throws(() => receipt({ ...base, revision: undefined }))
})

test("a proof counts for the start the running Host reports", async () => {
  const run = async () => JSON.stringify({ deploymentId: "org-a", generation: 9 })
  assert.equal(await startOf(run, "org-a"), 9)
  await assert.rejects(startOf(run, "org-b"), /another deployment/)
})
