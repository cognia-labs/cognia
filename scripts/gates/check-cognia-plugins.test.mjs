import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { PLUGIN_RELEASE_PIN } from "../build/fetch-plugin-artifacts.mjs"
import {
  AUTHORING_KIT_PIN,
  PRODUCT_PROFILE_FILE,
  valueSha256,
} from "../build/plugin-artifact-contract.mjs"
import { pluginSourceTreeSha256 } from "../plugin/artifacts/produce.mjs"
import { pluginPinProblems } from "./check-cognia-plugins.mjs"

const KIT = "b".repeat(64)
const PROFILE = {
  schema: 1,
  name: "first-party",
  browser: [{ directory: "alpha", id: "alpha" }],
  desktop: {},
  companions: [],
  devOnly: {},
}

/** A checkout (a git work tree) whose plugins/ is the pinned release's source. */
function checkout(t, { withPlugins = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-pin-check-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (relative, value) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
    fs.writeFileSync(
      path.join(root, relative),
      typeof value === "string" ? value : JSON.stringify(value)
    )
  }
  execFileSync("git", ["init", "--quiet", root])
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: KIT, authoring: {} })
  write(PRODUCT_PROFILE_FILE, PROFILE)
  write("lib/plugin/distribution/browser-builtins.json", ["alpha"])
  write("lib/plugin/distribution/distribution.json", { bundled: {}, devOnly: {} })
  write("plugins/alpha/plugin.json", '{"id":"alpha"}')
  write("plugins/alpha/src/index.ts", "export {}")
  const sourceTreeSha256 = pluginSourceTreeSha256(path.join(root, "plugins"))
  if (!withPlugins) fs.rmSync(path.join(root, "plugins"), { recursive: true })
  const pin = {
    repository: "cognia-labs/cognia-plugins",
    tag: "v0.2.0",
    revision: "a".repeat(40),
    sourceTreeSha256,
    release: { sha256: "1".repeat(64) },
    archive: {
      name: "cognia-plugin-artifacts-v0.2.0.tar.gz",
      sha256: "2".repeat(64),
      bytes: 10,
      unpackedBytes: 20,
      files: 2,
    },
    set: { manifestSha256: "3".repeat(64) },
    authoring: { kitSha256: KIT },
    profile: { sha256: valueSha256(PROFILE) },
  }
  write(PLUGIN_RELEASE_PIN, pin)
  return { root, write, pin }
}

test("a pin naming the app's kit and profile, over unchanged released sources, has no problems", (t) => {
  assert.deepEqual(pluginPinProblems(checkout(t).root), [])
  // Once plugins/ is gone (P5) only the kit and profile are compared.
  assert.deepEqual(pluginPinProblems(checkout(t, { withPlugins: false }).root), [])
})

test("an edit to plugins/ is refused: plugin changes land in the plugins repository", (t) => {
  const { root, write } = checkout(t)
  write("plugins/alpha/src/index.ts", "export const changed = true")
  assert.match(
    pluginPinProblems(root).join("\n"),
    /plugins\/ is not the source of cognia-labs\/cognia-plugins@v0\.2\.0 .*plugin changes land in cognia-labs\/cognia-plugins/
  )
  write("plugins/alpha/src/index.ts", "export {}")
  write("plugins/beta/plugin.json", "{}")
  assert.equal(pluginPinProblems(root).length, 1, "an added plugin file changes the tree too")
})

test("a release for another kit or profile, or a malformed pin, is reported", (t) => {
  const { root, write, pin } = checkout(t)
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: "c".repeat(64), authoring: {} })
  assert.match(
    pluginPinProblems(root).join("\n"),
    /was built against authoring kit bbbbbbbbbbbb, but lib\/plugin\/distribution\/authoring-kit\.json pins cccccccccccc/
  )
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: KIT, authoring: {} })
  write(PRODUCT_PROFILE_FILE, { ...PROFILE, name: "other" })
  assert.match(
    pluginPinProblems(root).join("\n"),
    /was produced for product profile .* but the app's is/
  )
  write(PRODUCT_PROFILE_FILE, PROFILE)
  write(PLUGIN_RELEASE_PIN, { ...pin, tag: "latest" })
  assert.deepEqual(pluginPinProblems(root), ["Invalid integrations/cognia-plugins.json: tag"])
  fs.rmSync(path.join(root, PLUGIN_RELEASE_PIN))
  assert.deepEqual(pluginPinProblems(root), [
    "No plugin release pin: integrations/cognia-plugins.json does not exist",
  ])
})
