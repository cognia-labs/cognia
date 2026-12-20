import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { prepareDev } from "./prepare-frontend.mjs"

test("predev starts independent asset producers together and waits for the slowest", async () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)))
  assert.equal(scripts.predev, "node scripts/build/prepare-frontend.mjs")
  assert.match(scripts.prebuild, /scripts\/build\/copy-transformers-assets\.mjs/)
  const calls = []
  const gate = Promise.withResolvers()
  let finished = false
  const done = prepareDev(async (script) => {
    calls.push(script)
    if (script === "build-workflow-app-embed.mjs") await gate.promise
  }).then(() => {
    finished = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [
    "gen-module-registry.mjs",
    "build-workflow-app-embed.mjs",
    "download-cubism-core.mjs",
    "copy-monaco-assets.mjs",
    "build-artifact-runtime.mjs",
    "copy-ocr-assets.mjs",
    "copy-transformers-assets.mjs",
    "build-builtin-skills.mjs",
    "build-support-docs.mjs",
  ])
  assert.equal(finished, false)
  gate.resolve()
  await done
  assert.equal(finished, true)
})

test("manifest failures stop staging and an asset failure blocks dev", async () => {
  const calls = []
  await assert.rejects(
    prepareDev(async (script) => {
      calls.push(script)
      throw new Error("bad manifest")
    }),
    /bad manifest/
  )
  assert.deepEqual(calls, ["gen-module-registry.mjs"])
  const sibling = Promise.withResolvers()
  let rejected = false
  const result = prepareDev(async (script) => {
    if (script === "build-support-docs.mjs") await sibling.promise
    if (script === "copy-ocr-assets.mjs") throw new Error("missing OCR")
  }).catch((error) => {
    rejected = true
    return error
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(rejected, false)
  sibling.resolve()
  assert.match((await result).message, /missing OCR/)
})
