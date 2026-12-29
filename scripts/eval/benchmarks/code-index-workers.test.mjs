import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import {
  codeIndexBenchmark,
  prepareCodeIndexFixture,
  runIndexTrial,
  validateFixture,
} from "./code-index-workers.mjs"

async function fixture() {
  const cache = path.resolve(".cache/code-index-workers")
  await fs.mkdir(cache, { recursive: true })
  const base = await fs.mkdtemp(path.join(cache, "harness-test-"))
  const directory = path.join(base, "fixture")
  await fs.mkdir(directory)
  const manifest = []
  for (const [name, text] of Object.entries({
    "a.ts": "export function first(){return second()} export function second(){return 1}",
    "b.ts": "export function third(){return 3}",
    "c.py": "def python_fn():\n    return 1\n",
  })) {
    const bytes = Buffer.from(text)
    await fs.writeFile(path.join(directory, name), bytes)
    manifest.push({
      path: name,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    })
  }
  await fs.writeFile(path.join(base, "fixture.json"), JSON.stringify(manifest))
  return { base, directory, manifest }
}

test("invalid index contracts fail before processes or fixtures are created", async () => {
  for (const options of [
    {},
    { output: "unused", workers: [] },
    { output: "unused", workers: [1] },
    { output: "unused", iterations: 0 },
  ]) {
    await assert.rejects(codeIndexBenchmark(options), /invalid.*contract/)
  }
})

test("the files are taken from this repository, and only once", async (t) => {
  const { base } = await fixture()
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const directory = path.join(base, "taken/fixture")
  const manifest = await prepareCodeIndexFixture(directory)
  assert.equal(manifest.filter((entry) => entry.path.endsWith(".ts")).length, 96)
  assert.equal(manifest.filter((entry) => entry.path.endsWith(".rs")).length, 64)
  await validateFixture(directory, manifest)
  assert.deepEqual(await prepareCodeIndexFixture(directory), manifest)
})

test("fixture validation rejects extra source, cached indexes and altered bytes", async (t) => {
  const { base, directory, manifest } = await fixture()
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  await validateFixture(directory, manifest)
  const extra = path.join(directory, "extra.ts")
  await fs.writeFile(extra, "export function extra(){}")
  await assert.rejects(validateFixture(directory, manifest), /inventory/)
  await fs.unlink(extra)
  await fs.mkdir(path.join(directory, ".cognia"))
  await assert.rejects(validateFixture(directory, manifest), /index cache/)
  await fs.rmdir(path.join(directory, ".cognia"))
  await fs.appendFile(path.join(directory, "a.ts"), "// changed")
  await assert.rejects(validateFixture(directory, manifest), /changed/)
})

/** The text whose digest a phase reports. */
const digestOf = async (sample, name) =>
  createHash("sha256")
    .update(await fs.readFile(path.join(sample.home, `${name}-graph.json`)))
    .digest("hex")

test("a trial measures every phase in a copy of the files", { timeout: 60_000 }, async (t) => {
  const { base, directory, manifest } = await fixture()
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const trial = (workers) =>
    runIndexTrial({
      executable: process.execPath,
      runtime: "node",
      workers,
      directory: base,
      fixture: directory,
    })
  const [serial, threaded] = await Promise.all([trial(0), trial(2)])
  assert.deepEqual(
    serial.phases.map((phase) => phase.name),
    ["cold", "unchanged", "reported", "watched"]
  )
  const hashes = serial.phases.map((phase) => phase.signature.hash)
  assert.equal(new Set(hashes).size, 3, "each change shows, and asking again changes nothing")
  assert.equal(hashes[0], hashes[1])
  assert.equal(await digestOf(serial, "reported"), hashes[2])
  assert.deepEqual(
    threaded.phases.map((phase) => phase.signature.hash),
    hashes
  )
  assert.equal(serial.extraction.worker, 0)
  assert.equal(threaded.extraction.serial, 0)
  assert.ok(serial.peakRssMiB > 0)
  await validateFixture(directory, manifest)
})

test(
  "a report compares Node and Bun, which make the same index",
  { timeout: 90_000, skip: !process.env.COGNIA_TEST_BUN },
  async (t) => {
    const { base, directory } = await fixture()
    t.after(() => fs.rm(base, { recursive: true, force: true }))
    const report = await codeIndexBenchmark({
      output: path.join(base, "run"),
      fixture: directory,
      bun: process.env.COGNIA_TEST_BUN,
      iterations: 1,
      warmups: 0,
    })
    assert.deepEqual(report.failures, [])
    assert.equal(report.sourceUnchanged, true)
    assert.equal(report.samples.length, 4)
    // One copy of the files and its index stand for all four.
    assert.equal((await fs.readdir(path.join(base, "run"))).length, 2)
    assert.deepEqual(
      report.summary.map((row) => [row.runtime, row.workers, row.successful]),
      [
        ["node", 0, 1],
        ["node", 2, 1],
        ["bun", 0, 1],
        ["bun", 2, 1],
      ]
    )
  }
)
