import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { comparePluginSets, provePluginSources } from "./source-proof-plugin-artifacts.mjs"

const MANIFEST = {
  schema: 2,
  source: { repository: "cognia-labs/cognia-plugins", revision: "a".repeat(40), sourceTreeSha256: "e".repeat(64) },
  authoring: { kitSha256: "b".repeat(64) },
  profile: { name: "first-party", sha256: "c".repeat(64) },
  toolchain: { nodeVersion: "26.12.1", packageManager: "pnpm", producerVersion: "2", producerSha256: "d".repeat(64) },
  inventory: [{ directory: "alpha", id: "alpha", version: "1.0.0", type: "frontend", manifestSha256: "f".repeat(64) }],
  files: { "a.js": "1".repeat(64), "run.sh": "2".repeat(64) },
  modes: { "a.js": 0o644, "run.sh": 0o755 },
}

test("where a set was built from, the Node.js version and the producer's digest are notes, not differences", () => {
  assert.deepEqual(comparePluginSets(MANIFEST, structuredClone(MANIFEST)), { differences: [], notes: [] })
  const produced = structuredClone(MANIFEST)
  produced.source.repository = "cognia-labs/cognia-next"
  produced.source.revision = "9".repeat(40)
  produced.toolchain.nodeVersion = "26.5.0"
  produced.toolchain.producerSha256 = "0".repeat(64)
  assert.deepEqual(comparePluginSets(MANIFEST, produced), {
    differences: [],
    notes: [
      "built from cognia-labs/cognia-next@9999999999, released from cognia-labs/cognia-plugins@aaaaaaaaaa",
      "Node.js 26.5.0 here, 26.12.1 for the release",
      "the producer's code differs from the release's, but produces the same files",
    ],
  })
})

test("every payload, identity and source tree difference is reported", () => {
  const produced = structuredClone(MANIFEST)
  produced.files["a.js"] = "3".repeat(64)
  delete produced.files["run.sh"]
  produced.files["new.js"] = "4".repeat(64)
  produced.modes = { "a.js": 0o644, "new.js": 0o644 }
  produced.inventory[0].version = "1.0.1"
  produced.authoring.kitSha256 = "0".repeat(64)
  produced.profile.sha256 = "0".repeat(64)
  produced.source.sourceTreeSha256 = "0".repeat(64)
  assert.deepEqual(comparePluginSets(MANIFEST, produced).differences, [
    "a.js: different bytes",
    "new.js: only in the set the sources produce",
    "run.sh: only in the release",
    "inventory differs",
    "authoring differs",
    "profile differs",
    "the source tree differs: the release was built from other plugin sources",
  ])
  const mode = structuredClone(MANIFEST)
  mode.modes["run.sh"] = 0o644
  assert.deepEqual(comparePluginSets(MANIFEST, mode).differences, ["run.sh: mode 755 in the release, 644 from the sources"])
})

test("produces into a temporary directory under the production lock and compares with the fetched release", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-proof-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, "plugins"))
  const released = path.join(root, "released")
  fs.mkdirSync(released)
  fs.writeFileSync(path.join(released, "plugin-artifacts.json"), JSON.stringify(MANIFEST))
  let outDir
  const result = await provePluginSources({
    root,
    pin: {},
    fetchRelease: async () => ({ dir: released }),
    produce: async (options) => {
      outDir = options.outDir
      assert.equal(options.pluginsRoot, path.join(root, "plugins"))
      assert.ok(fs.existsSync(path.join(root, ".cache/plugin-artifact-production")), "the production lock is held")
      fs.writeFileSync(path.join(outDir, "plugin-artifacts.json"), JSON.stringify({ ...MANIFEST, files: { ...MANIFEST.files, "a.js": "9".repeat(64) } }))
    },
    log: () => {},
  })
  assert.deepEqual(result.differences, ["a.js: different bytes"])
  assert.ok(outDir.startsWith(os.tmpdir()))
  assert.equal(fs.existsSync(outDir), false, "the produced set is removed")
  await assert.rejects(
    provePluginSources({ root, pluginsRoot: path.join(root, "missing"), pin: {}, fetchRelease: async () => assert.fail("fetched") }),
    /No plugin sources at/
  )
})
