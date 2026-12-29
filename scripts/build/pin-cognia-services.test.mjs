import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { pinProblems, readPin } from "../gates/check-cognia-services.mjs"
import { pinServices } from "./pin-cognia-services.mjs"

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const NEXT = "c".repeat(40)
const MANIFESTS = ["integrations/cognia-services.json", "Cargo.toml", "package.json", "cli/package.json"]
const LOCKFILES = ["Cargo.lock", "pnpm-lock.yaml"]

/** This repository's own manifests and lockfiles, so a reworded one fails here. */
async function copy(t) {
  const root = await mkdtemp(join(tmpdir(), "cognia-services-pin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const file of [...MANIFESTS, ...LOCKFILES]) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await cp(join(REPO, file), join(root, file))
  }
  const { revision: current } = await readPin(root)
  const refresh = async () => {
    for (const file of LOCKFILES) {
      const text = await readFile(join(root, file), "utf8")
      await writeFile(join(root, file), text.replaceAll(current, NEXT))
    }
  }
  const read = () => Promise.all(MANIFESTS.map((file) => readFile(join(root, file), "utf8")))
  return { root, current, refresh, read }
}

const quiet = { fetchRevision: () => {}, checkContracts: () => [] }

test("one command moves every spelling and changes nothing else", async (t) => {
  const { root, current, refresh, read } = await copy(t)
  const before = await read()
  assert.deepEqual(await pinServices({ root, revision: NEXT, refresh, ...quiet }), [])
  assert.deepEqual(await pinProblems(root), [])
  assert.deepEqual(
    await read(),
    before.map((text) => text.replaceAll(current, NEXT))
  )
})

test("a lockfile the package manager left behind is reported", async (t) => {
  const { root } = await copy(t)
  const problems = await pinServices({ root, revision: NEXT, refresh: () => {}, ...quiet })
  assert.ok(problems.some((problem) => problem.startsWith("Cargo.lock")))
  assert.ok(problems.some((problem) => problem.startsWith("pnpm-lock.yaml")))
})

test("contract copies the new revision changed are reported", async (t) => {
  const { root, refresh } = await copy(t)
  const problems = await pinServices({
    root,
    revision: NEXT,
    refresh,
    fetchRevision: () => {},
    checkContracts: (_, servicesRoot) => [`copy differs from ${servicesRoot}`],
  })
  assert.deepEqual(problems, [`copy differs from ${join(root, ".cache/cognia-services")}`])
})

test("nothing is written for a revision that is short, unknown or cannot replace the old one", async (t) => {
  const { root, refresh, read } = await copy(t)
  const refuses = async (options, expected) => {
    const before = await read()
    await assert.rejects(pinServices({ root, refresh, ...quiet, ...options }), expected)
    assert.deepEqual(await read(), before)
  }
  await refuses({ revision: "0469b7f" }, /full 40-hex commit/)
  await refuses({ revision: undefined }, /full 40-hex commit/)
  await refuses(
    {
      revision: NEXT,
      fetchRevision: () => {
        throw new Error("not our ref")
      },
    },
    /not our ref/
  )
  await writeFile(join(root, "cli/package.json"), "{}")
  await refuses({ revision: NEXT }, /cli\/package\.json names .* 0 times, expected 1/)
})
