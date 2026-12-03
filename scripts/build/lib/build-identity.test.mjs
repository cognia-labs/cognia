import assert from "node:assert/strict"
import { test } from "node:test"

import { readBuildIdentity } from "./build-identity.mjs"

const IDENTITY = { version: "0.1.0", commit: "a2ee28e43d", builtAt: null, variant: "web", e2e: false }
const ESCAPED = JSON.stringify(IDENTITY).replace(/"/g, "&quot;")

test("reads the identity Next renders for metadata.other, in either attribute order", () => {
  assert.deepEqual(readBuildIdentity(`<head><meta name="cognia-build" content="${ESCAPED}"/></head>`), IDENTITY)
  assert.deepEqual(readBuildIdentity(`<meta content="${ESCAPED}" name="cognia-build">`), IDENTITY)
})

test("skips other meta tags and returns null when the page names no build", () => {
  assert.deepEqual(
    readBuildIdentity(`<meta name="viewport" content="width=device-width"/><meta name="cognia-build" content="${ESCAPED}"/>`),
    IDENTITY
  )
  assert.equal(readBuildIdentity("<html><head></head></html>"), null)
  assert.equal(readBuildIdentity('<meta name="cognia-build" content="not json">'), null)
  assert.equal(readBuildIdentity('<meta name="cognia-build" content="[1]">'), null)
  assert.equal(readBuildIdentity('<meta name="cognia-build">'), null)
})
