import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"

import { prepareSidecarBuildInputs, WEBCLONE_RUNNER } from "./sidecar-build-inputs.mjs"

test("a clean checkout gets the web-clone engine and the grammars before the bundle", () => {
  const built = new Set()
  const ran = []
  prepareSidecarBuildInputs({
    root: "/repo",
    exists: (file) => built.has(file),
    run: (script) => {
      ran.push(path.relative("/repo", script))
      if (script.endsWith("build-webclone-sidecar.mjs")) built.add(path.join("/repo", WEBCLONE_RUNNER))
    },
  })
  assert.deepEqual(ran, [
    "scripts/build/build-webclone-sidecar.mjs",
    "scripts/build/copy-codegraph-grammars.mjs",
  ])
})

test("a build that may produce nothing names the missing file and the command", () => {
  assert.throws(
    () =>
      prepareSidecarBuildInputs({
        root: "/repo",
        buildNothing: true,
        exists: () => false,
        run: () => assert.fail("must not build"),
      }),
    /missing sidecar\/webclone\/dist\/runner\.js, run pnpm sidecar:webclone:build/
  )
})

test("a producer that made nothing fails the build", () => {
  assert.throws(
    () => prepareSidecarBuildInputs({ root: "/repo", exists: () => false, run: () => {} }),
    /missing sidecar\/webclone\/dist\/runner\.js/
  )
})
