import assert from "node:assert/strict"
import test from "node:test"
import { assertCliArtifactSizes } from "./cli-artifact-size.mjs"

function report() {
  const common = { applicationBytes: 220_000_000, sharedRuntimeBytes: 84_000_000 }
  return {
    target: "darwin-arm64",
    variants: {
      full: { ...common, claudeRuntimeBytes: 410_001_328, archiveBytes: 272_000_000 },
      slim: { ...common, claudeRuntimeBytes: 0, archiveBytes: 90_000_000 },
    },
  }
}

test("accepts the offline SDK and reports the observed whole-archive reduction", () => {
  const value = report()
  assert.equal(assertCliArtifactSizes(value), value)
  assert.ok(value.comparison.slimReductionRatio >= 0.65)
})

test("rejects an inadequate reduction even below both absolute limits", () => {
  const value = report()
  value.variants.full.archiveBytes = 250_000_000
  assert.throws(() => assertCliArtifactSizes(value), /at least 65%/)
})

for (const variant of ["slim", "full"]) {
  for (const field of ["applicationBytes", "sharedRuntimeBytes", "claudeRuntimeBytes", "archiveBytes"]) {
    test(`checks ${field} when only ${variant} is built`, () => {
      const row = report().variants[variant]
      row[field] = 600_000_000
      assert.throws(() => assertCliArtifactSizes({
        target: "darwin-arm64", variants: { [variant]: row },
      }), new RegExp(field))
    })
  }
}

test("missing measurements and missing offline runtime are rejected", () => {
  const value = report()
  delete value.variants.slim.applicationBytes
  value.variants.full.claudeRuntimeBytes = 0
  assert.throws(() => assertCliArtifactSizes(value), /claudeRuntimeBytes.*\n.*applicationBytes/)
})

test("allows single-variant reports without inventing a comparison", () => {
  const value = { target: "linux-x64", variants: { slim: { archiveBytes: 30_000_000 } } }
  assert.equal(assertCliArtifactSizes(value), value)
  assert.equal(value.comparison, undefined)
})
