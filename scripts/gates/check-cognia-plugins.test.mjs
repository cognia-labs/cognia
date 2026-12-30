import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  PLUGIN_RELEASE_CACHE,
  PLUGIN_RELEASE_PIN,
  RELEASE_ARCHIVE_ROOT,
} from "../build/fetch-plugin-artifacts.mjs"
import { PLUGIN_ARTIFACT_MANIFEST } from "../build/plugin-artifact-format.mjs"
import {
  AUTHORING_KIT_PIN,
  PRODUCT_PROFILE_FILE,
  readHostAuthoringIdentity,
  resolveHostAuthoringIdentity,
  sha256,
  valueSha256,
} from "../build/plugin-artifact-contract.mjs"
import { pluginSourceTreeSha256 } from "../plugin/artifacts/produce.mjs"
import { mirroredPaths, pluginPinProblems, syncPluginMirror } from "./check-cognia-plugins.mjs"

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

test("the source producer uses the current Host authoring kit pin", () => {
  const root = path.resolve(import.meta.dirname, "../..")
  const pinnedHost = readHostAuthoringIdentity(root)
  assert.deepEqual(resolveHostAuthoringIdentity(root), pinnedHost)
})

test("a pin naming the app's kit and profile, over unchanged released sources, has no problems", (t) => {
  assert.deepEqual(pluginPinProblems(checkout(t).root), [])
  // Once plugins/ is gone (P5) only the kit and profile are compared.
  assert.deepEqual(pluginPinProblems(checkout(t, { withPlugins: false }).root), [])
})

test("cached release identity must match its own pin even with a compatible newer Host kit", (t) => {
  const { root, write, pin } = checkout(t)
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: "c".repeat(64), authoring: {} })
  const file = path.join(
    PLUGIN_RELEASE_CACHE,
    pin.archive.sha256,
    RELEASE_ARCHIVE_ROOT,
    PLUGIN_ARTIFACT_MANIFEST
  )
  const manifest = JSON.stringify({
    source: { revision: pin.revision, sourceTreeSha256: pin.sourceTreeSha256 },
    authoring: pin.authoring,
    profile: pin.profile,
  })
  write(file, manifest)
  pin.set.manifestSha256 = sha256(manifest)
  write(PLUGIN_RELEASE_PIN, pin)
  assert.deepEqual(pluginPinProblems(root), [])
  write(PLUGIN_RELEASE_PIN, { ...pin, authoring: { kitSha256: "c".repeat(64) } })
  assert.match(pluginPinProblems(root).join("\n"), /authoring kit .* is not the pinned/)
  write(PLUGIN_RELEASE_PIN, pin)
  write(file, manifest + "\n")
  assert.match(pluginPinProblems(root).join("\n"), /is not the pinned one/)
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

test("updating the kit alone cannot ship a new plugin implementation", (t) => {
  const { root, write, pin } = checkout(t)
  write("plugins/alpha/src/index.ts", "export const confirmSwitch = true")
  const kitSha256 = "c".repeat(64)
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: kitSha256, authoring: {} })
  assert.match(pluginPinProblems(root).join("\n"), /plugins\/ is not the source/)

  write(PLUGIN_RELEASE_PIN, {
    ...pin,
    tag: "v0.2.1",
    revision: "d".repeat(40),
    archive: { ...pin.archive, name: "cognia-plugin-artifacts-v0.2.1.tar.gz" },
    sourceTreeSha256: pluginSourceTreeSha256(path.join(root, "plugins")),
    authoring: { kitSha256 },
  })
  assert.deepEqual(pluginPinProblems(root), [])
})

test("an invalid authoring kit pin, wrong profile, or malformed release pin is reported, while compatible multi-version kit pins pass", (t) => {
  const { root, write, pin } = checkout(t)
  // A newer authoring-kit pin does not falsely break a compatible pinned release.
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: "c".repeat(64), authoring: {} })
  assert.deepEqual(pluginPinProblems(root), [])
  // A malformed authoring-kit pin IS reported.
  write(AUTHORING_KIT_PIN, { schema: 1, sha256: "not-a-sha", authoring: {} })
  assert.match(
    pluginPinProblems(root).join("\n"),
    /Invalid lib\/plugin\/distribution\/authoring-kit\.json: sha256/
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

const GIT_IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"]

/** A git repository at `root` holding `files` (value null: absent), committed. */
function repository(root, files, modes = {}) {
  fs.mkdirSync(root, { recursive: true })
  execFileSync("git", ["init", "--quiet", root])
  for (const [name, text] of Object.entries(files)) {
    if (text === null) continue
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text, { mode: modes[name] ?? 0o644 })
  }
  execFileSync("git", ["-C", root, "add", "-A"])
  execFileSync("git", ["-C", root, ...GIT_IDENTITY, "commit", "--quiet", "-m", "fixture"])
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
}

/** The plugins repository at the pinned release, and a Host checkout carrying an older copy. */
function mirrorFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-mirror-"))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const checkout = path.join(base, "cognia-plugins")
  const revision = repository(
    checkout,
    {
      "host-sync-paths.txt": "# taken over\nplugins/\nscripts/plugin/artifacts/produce.mjs\n",
      "plugins/alpha/plugin.json": '{"id":"alpha","version":"2.0.0"}',
      "plugins/alpha/run.sh": "#!/bin/sh\n",
      "plugins/beta/index.ts": "export {}",
      "scripts/plugin/artifacts/produce.mjs": "// released producer",
      "README.md": "plugins repository only",
    },
    { "plugins/alpha/run.sh": 0o755 }
  )
  const root = path.join(base, "host")
  repository(root, {
    "plugins/alpha/plugin.json": '{"id":"alpha","version":"1.0.0"}',
    "plugins/alpha/run.sh": "#!/bin/sh\n",
    "plugins/gone/index.ts": "export {}",
    "scripts/plugin/artifacts/produce.mjs": "// older producer",
    "scripts/plugin/test-authoring-kit.mjs": "// the Host's own",
  })
  const pin = {
    repository: "cognia-labs/cognia-plugins",
    tag: "v0.2.1",
    revision,
    sourceTreeSha256: pluginSourceTreeSha256(path.join(checkout, "plugins")),
  }
  return { checkout, root, pin }
}

test("the mirror makes the taken-over paths the pinned release's, and only those", (t) => {
  const { checkout, root, pin } = mirrorFixture(t)
  assert.deepEqual(mirroredPaths(checkout), ["plugins/", "scripts/plugin/artifacts/produce.mjs"])
  const result = syncPluginMirror(root, checkout, pin)
  assert.deepEqual(result, {
    // run.sh only gains its executable bit.
    written: [
      "plugins/alpha/plugin.json",
      "plugins/alpha/run.sh",
      "plugins/beta/index.ts",
      "scripts/plugin/artifacts/produce.mjs",
    ],
    removed: ["plugins/gone/index.ts"],
  })
  assert.equal(
    fs.readFileSync(path.join(root, "plugins/alpha/plugin.json"), "utf8"),
    '{"id":"alpha","version":"2.0.0"}'
  )
  assert.equal(fs.statSync(path.join(root, "plugins/alpha/run.sh")).mode & 0o777, 0o755)
  assert.equal(fs.existsSync(path.join(root, "plugins/gone")), false)
  assert.equal(
    fs.readFileSync(path.join(root, "scripts/plugin/test-authoring-kit.mjs"), "utf8"),
    "// the Host's own"
  )
  assert.equal(fs.existsSync(path.join(root, "README.md")), false)
  assert.equal(pluginSourceTreeSha256(path.join(root, "plugins")), pin.sourceTreeSha256)
  // A removed file is gone from the index too, as the release's digest counts it.
  assert.equal(
    execFileSync("git", ["-C", root, "ls-files", "plugins/gone"], { encoding: "utf8" }),
    ""
  )
  // Committed, a second sync has nothing to do.
  execFileSync("git", ["-C", root, "add", "-A"])
  execFileSync("git", ["-C", root, ...GIT_IDENTITY, "commit", "--quiet", "-m", "mirror"])
  assert.deepEqual(syncPluginMirror(root, checkout, pin), { written: [], removed: [] })
})

test("the mirror refuses local edits to the taken-over paths and a checkout of another revision", (t) => {
  const { checkout, root, pin } = mirrorFixture(t)
  fs.writeFileSync(path.join(root, "plugins/alpha/plugin.json"), "edited here")
  fs.writeFileSync(path.join(root, "plugins/alpha/new.ts"), "export {}")
  assert.throws(
    () => syncPluginMirror(root, checkout, pin),
    /the mirrored paths have local changes \(plugins\/alpha\/plugin\.json, plugins\/alpha\/new\.ts\): make them in cognia-labs\/cognia-plugins instead/
  )
  assert.equal(fs.readFileSync(path.join(root, "plugins/alpha/plugin.json"), "utf8"), "edited here")
  execFileSync("git", ["-C", root, "checkout", "--quiet", "--", "plugins"])
  fs.rmSync(path.join(root, "plugins/alpha/new.ts"))
  assert.throws(
    () => syncPluginMirror(root, checkout, { ...pin, revision: "f".repeat(40) }),
    /is at [a-f0-9]{10}, not the pinned cognia-labs\/cognia-plugins@ffffffffff/
  )
  // An edit outside the taken-over paths does not matter.
  fs.writeFileSync(
    path.join(root, "scripts/plugin/test-authoring-kit.mjs"),
    "// edited, Host-owned"
  )
  assert.equal(syncPluginMirror(root, checkout, pin).removed.length, 1)
  // A release whose recorded tree its own sources do not have is not accepted.
  execFileSync("git", ["-C", root, "add", "-A", "--", "plugins", "scripts/plugin/artifacts"])
  execFileSync("git", ["-C", root, ...GIT_IDENTITY, "commit", "--quiet", "-m", "mirror"])
  assert.throws(
    () => syncPluginMirror(root, checkout, { ...pin, sourceTreeSha256: "0".repeat(64) }),
    /after mirroring cognia-labs\/cognia-plugins@v0\.2\.1, plugins\/ has tree [a-f0-9]{12}, not the released 000000000000/
  )
  fs.writeFileSync(path.join(checkout, "host-sync-paths.txt"), "../escape/\n")
  assert.throws(
    () => mirroredPaths(checkout),
    /lists \.\.\/escape\/, which is not a plain relative path/
  )
})
