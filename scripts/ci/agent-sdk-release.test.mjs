import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { parse } from "yaml"

const root = path.resolve(import.meta.dirname, "../..")
const workflow = fs.readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8")
const changesets = JSON.parse(fs.readFileSync(path.join(root, ".changeset/config.json"), "utf8"))

test("publishes and certifies every native Agent SDK host before the client package", () => {
  for (const target of ["darwin-arm64", "linux-x64", "win32-x64"]) {
    assert.match(workflow, new RegExp(`target: ${target}`))
    assert.ok(workflow.includes("agent:host:package -- ${{ matrix.target }}"))
    assert.ok(workflow.includes("agent:host:smoke -- ${{ matrix.target }}"))
  }
  assert.match(
    workflow,
    /publish-agent-sdk:[\s\S]*needs: publish-agent-hosts[\s\S]*agent:sdk:smoke[\s\S]*packages\/agent pack:test[\s\S]*packages\/agent publish/
  )
})

const HOSTS = ["darwin-arm64", "linux-x64", "win32-x64"].map((target) => `agent-host-${target}`)

/** The versions Changesets gives the real manifests for one changeset. */
function versionsAfter(t, changeset) {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sdk-versions-"))
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }))
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true })
    fs.writeFileSync(path.join(checkout, file), content)
  }
  const { packageManager } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  write("package.json", JSON.stringify({ name: "fixture", private: true, packageManager }))
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n")
  // The two ignored packages are not part of this fixture.
  write(".changeset/config.json", JSON.stringify({ ...changesets, ignore: [] }))
  write(".changeset/one.md", changeset)
  for (const name of ["agent", ...HOSTS]) {
    const file = `packages/${name}/package.json`
    write(file, fs.readFileSync(path.join(root, file), "utf8"))
  }
  execFileSync(
    process.execPath,
    [path.join(root, "node_modules/@changesets/cli/bin.js"), "version"],
    {
      cwd: checkout,
      stdio: "pipe",
    }
  )
  const read = (name) =>
    JSON.parse(fs.readFileSync(path.join(checkout, `packages/${name}/package.json`), "utf8"))
  return { sdk: read("agent"), hosts: HOSTS.map((name) => read(name).version) }
}

const current = (name) =>
  JSON.parse(fs.readFileSync(path.join(root, `packages/${name}/package.json`), "utf8"))

test("an SDK release leaves the Hosts and the version it names alone", (t) => {
  const { sdk, hosts } = versionsAfter(t, '---\n"@cognia/agent": patch\n---\n\nSDK only\n')
  assert.notEqual(sdk.version, current("agent").version)
  assert.deepEqual(sdk.optionalDependencies, current("agent").optionalDependencies)
  assert.deepEqual(
    hosts,
    HOSTS.map((name) => current(name).version)
  )
})

test("a Host release moves all three Hosts and gives the SDK a version that names them", (t) => {
  const { sdk, hosts } = versionsAfter(
    t,
    '---\n"@cognia/agent-host-linux-x64": minor\n---\n\nHost only\n'
  )
  const [host] = hosts
  assert.notEqual(host, current("agent-host-linux-x64").version)
  assert.deepEqual(hosts, [host, host, host])
  assert.notEqual(sdk.version, current("agent").version)
  assert.deepEqual(Object.values(sdk.optionalDependencies), [host, host, host])
})

test("release jobs are idempotent when an exact npm version already exists", () => {
  assert.match(workflow, /npm view "@cognia\/\$\{\{ matrix\.package \}\}@\$VERSION" version/)
  assert.match(workflow, /npm view "@cognia\/agent@\$VERSION" version/)
  assert.match(workflow, /if: steps\.release\.outputs\.publish == 'true'/)
})

test("SDK publication consumes a verified same-run host and requires both smoke paths", () => {
  const jobs = parse(workflow).jobs
  const producer = jobs["publish-agent-hosts"].steps
  const packageStep = producer.find(
    (step) => step.run === "pnpm agent:host:package -- ${{ matrix.target }}"
  )
  assert.equal(packageStep.if, undefined, "a rerun must prepare artifacts even for published hosts")
  const upload = producer.find((step) => step.name === "Publish SDK host prerequisites")
  assert.ok(upload, "the SDK job cannot inherit another runner's files")
  assert.equal(upload.if, "matrix.target == 'linux-x64'")
  assert.equal(upload.with["if-no-files-found"], "error")
  assert.equal(upload.with["compression-level"], 0)
  assert.ok(producer.indexOf(packageStep) < producer.indexOf(upload))
  assert.ok(
    producer.findIndex((step) => step.run?.startsWith("pnpm agent:host:smoke")) <
      producer.indexOf(upload)
  )

  const consumer = jobs["publish-agent-sdk"]
  assert.equal(consumer.permissions.actions, "read")
  const steps = consumer.steps
  const contract = steps.findIndex(
    (step) => step.run === "node scripts/ci/published-agent-host.mjs"
  )
  const locate = steps.findIndex((step) => step.id === "host-artifact")
  const download = steps.findIndex((step) => step.name === "Download SDK host prerequisites")
  const restore = steps.findIndex(
    (step) => step.name === "Verify and restore SDK host prerequisites"
  )
  const fallback = steps.findIndex((step) => step.name === "Build missing SDK host prerequisites")
  const prepare = steps.findIndex((step) => step.name === "Prepare Node RPC smoke prerequisites")
  const smoke = steps.findIndex((step) => step.run === "pnpm agent:sdk:smoke")
  const pack = steps.findIndex(
    (step) =>
      step.run === "pnpm --dir packages/agent pack:test --require-host --require-published-host"
  )
  const publish = steps.findIndex(
    (step) => step.run === "pnpm --dir packages/agent publish --no-git-checks"
  )
  assert.ok(contract >= 0 && contract < locate, "a changed contract is refused before any build")
  assert.equal(steps[contract].if, "steps.release.outputs.publish == 'true'")
  assert.ok(locate < download && download < restore && restore < prepare)
  assert.ok(
    fallback > restore && fallback < prepare && prepare < smoke && smoke < pack && pack < publish
  )
  assert.match(steps[download].if, /steps\.host-artifact\.outputs\.id != ''/)
  assert.match(steps[fallback].if, /steps\.host-artifact\.outputs\.id == ''/)
  assert.equal(steps[download].with["digest-mismatch"], "error")
  assert.match(steps[fallback].run, /cli:build:binary/)
  assert.match(steps[fallback].run, /cli:smoke:bun/)
  assert.match(steps[fallback].run, /agent:host:package/)
  assert.match(steps[prepare].run, /sidecar:webclone:build/)
  assert.match(steps[prepare].run, /stage-plugin-artifacts\.mjs/)
  assert.match(steps[prepare].run, /release-agent-host\.mjs env/)
  for (const index of [
    contract,
    locate,
    download,
    restore,
    fallback,
    prepare,
    smoke,
    pack,
    publish,
  ]) {
    assert.equal(steps[index]["continue-on-error"], undefined)
    assert.ok(!steps[index].run?.includes("|| true"))
  }
})

test("release handoff regressions run in the existing CI script gate", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  for (const file of [
    "scripts/ci/release-agent-host.test.mjs",
    "scripts/ci/agent-sdk-release.test.mjs",
    "scripts/ci/published-agent-host.test.mjs",
  ]) {
    assert.ok(scripts["scripts:test:ci"].includes(file), `${file} must run in CI`)
  }
})
