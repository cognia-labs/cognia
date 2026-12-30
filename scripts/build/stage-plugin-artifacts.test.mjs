// `node --test scripts/build/stage-plugin-artifacts.test.mjs`
//
// The consumer is the only way plugin output reaches the host build, so it is
// tested against hand-made sets in a host root that has no `plugins/` at all.

import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

import { PLUGIN_ARTIFACT_MANIFEST, PLUGIN_ARTIFACT_SECTIONS } from "./plugin-artifact-format.mjs"
import {
  LOCAL_ARTIFACT_DIR,
  PLUGIN_ARTIFACTS_ENV,
  PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV,
  PLUGIN_ARTIFACTS_SOURCE_ENV,
  WEB_SECTIONS,
  readPluginArtifactSet,
  resolvePluginArtifactSet,
  stagePluginArtifacts as stage,
} from "./stage-plugin-artifacts.mjs"
import { valueSha256 } from "./plugin-artifact-contract.mjs"
import { withPluginArtifactLock } from "./plugin-artifact-lease.mjs"
import {
  PLUGIN_ARTIFACTS_MIRROR_ENV,
  PLUGIN_RELEASE_CACHE,
  PLUGIN_RELEASE_PIN,
  fetchPluginArtifacts,
} from "./fetch-plugin-artifacts.mjs"
import { releaseOfSet } from "./plugin-release-fixture.mjs"
import { pluginSourceTreeSha256 } from "../plugin/artifacts/produce.mjs"
import { build } from "esbuild"
import {
  prepareBuiltinPluginAssets,
  stageBuiltinPluginAssets,
} from "./lib/stage-builtin-plugin-assets.mjs"

const PROFILE = {
  schema: 1,
  name: "test",
  browser: [{ directory: "alpha", id: "alpha" }],
  desktop: { beta: { id: "beta" } },
  companions: [],
}
const AUTHORING = {
  sdkVersion: "1.0.0",
  uiVersion: "1.0.0",
  contractVersion: "1.0.0",
  kitSha256: "1".repeat(64),
  catalogSha256: "2".repeat(64),
  sharedModulesSha256: "3".repeat(64),
  styleContractSha256: "4".repeat(64),
  witSha256: "5".repeat(64),
  compilerContractSha256: "f".repeat(64),
  sdkSourceSha256: "8".repeat(64),
  uiSourceSha256: "9".repeat(64),
  githubKitSourceSha256: "c".repeat(64),
  dependencies: { react: "19.3.1", zod: "4.6.7" },
}
const SOURCE = {
  repository: "test/plugins",
  revision: "1".repeat(40),
  sourceTreeSha256: "6".repeat(64),
  lockfileSha256: "7".repeat(64),
}
const ALPHA = { id: "alpha", version: "1.0.0", type: "frontend", main: "dist/index.js" }
const BETA = { id: "beta", version: "1.0.0", type: "python", pythonMain: "main.py" }
const CHUNK = "module.exports = 1"
const CHUNK_DIGEST = createHash("sha256").update(CHUNK).digest("hex")
const CHUNK_PATH = `builtin-plugins/alpha/${CHUNK_DIGEST}.cjs`
const WORKER = "worker"
const WORKER_DIGEST = createHash("sha256").update(WORKER).digest("hex")
const WORKER_PATH = `builtin-plugins/_shared/pdf.worker.${WORKER_DIGEST}.mjs`
const stagePluginArtifacts = (options) =>
  stage({
    // Sets staged without a pin are labelled unreleased; tests that check the
    // label pass their own log.
    log: () => {},
    profile: PROFILE,
    authoring: AUTHORING,
    contractCatalog: {
      pathFields: [
        { path: "extensions[].entry", runtime: "javascript" },
        { path: "pythonMain", requiredFor: ["python"], runtime: "python" },
      ],
    },
    ...options,
  })

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const SET_FILES = {
  [CHUNK_PATH]: CHUNK,
  "builtin-plugins/alpha/resources/plugin.json": JSON.stringify(ALPHA),
  "builtin-plugins/alpha/resources/dist/index.js": CHUNK,
  [WORKER_PATH]: WORKER,
  "plugin-icons/alpha/assets/icon.png": "png",
  "desktop-plugins/beta/plugin.json": JSON.stringify(BETA),
  "desktop-plugins/beta/main.py": "print('beta')",
  "browser-builtin-assets.json": JSON.stringify({
    version: 1,
    sharedResources: {
      pdfWorker: {
        url: `/_cognia/builtin-plugins/_shared/pdf.worker.${WORKER_DIGEST}.mjs`,
        sha256: WORKER_DIGEST,
      },
    },
    entries: {
      alpha: {
        manifest: ALPHA,
        path: "builtin://alpha",
        asset: {
          url: `/_cognia/builtin-plugins/alpha/${CHUNK_DIGEST}.cjs`,
          sha256: CHUNK_DIGEST,
          resourcesUrl: "/_cognia/builtin-plugins/alpha/resources/",
          sharedModules: [],
        },
      },
    },
  }),
  "builtin-preboot-manifests.json": '{"version":1,"plugins":{}}\n',
  "bundled-plugins.json": '{"entries":{}}\n',
}

/** Write a set and its manifest; `files` overrides or (with `null`) removes entries. */
function writeSet(dir, files = {}, { manifestFiles, profile = PROFILE, source = SOURCE } = {}) {
  const contents = { ...SET_FILES, ...files }
  const desktop = {}
  for (const [relative, text] of Object.entries(contents)) {
    const match = /^desktop-plugins\/([^/]+)\/plugin\.json$/.exec(relative)
    if (!match || text === null) continue
    const manifest = JSON.parse(text)
    desktop[match[1]] = {
      id: manifest.id,
      version: manifest.version,
      files: Object.entries(contents)
        .filter(
          ([file, bytes]) => file.startsWith(`desktop-plugins/${match[1]}/`) && bytes !== null
        )
        .map(([file, bytes]) => ({
          path: file.slice(`desktop-plugins/${match[1]}/`.length),
          bytes: Buffer.byteLength(bytes),
          sha256: createHash("sha256").update(bytes).digest("hex"),
        })),
    }
  }
  if (!("bundled-plugins.json" in files))
    contents["bundled-plugins.json"] = JSON.stringify({ entries: desktop })
  const listed = {}
  for (const [relative, text] of Object.entries(contents)) {
    if (text === null) continue
    const file = path.join(dir, ...relative.split("/"))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    listed[relative] = createHash("sha256").update(text).digest("hex")
  }
  fs.writeFileSync(
    path.join(dir, PLUGIN_ARTIFACT_MANIFEST),
    JSON.stringify({
      schema: 2,
      source,
      authoring: AUTHORING,
      profile: { name: profile.name, sha256: valueSha256(profile) },
      inventory: [
        {
          directory: "alpha",
          id: "alpha",
          version: ALPHA.version,
          type: ALPHA.type,
          manifestSha256: valueSha256(
            JSON.parse(contents["builtin-plugins/alpha/resources/plugin.json"] ?? JSON.stringify(ALPHA))
          ),
        },
        ...Object.entries(desktop).filter(([directory]) => directory !== "alpha").map(([directory, entry]) => ({
          directory,
          id: entry.id,
          version: entry.version,
          type: "python",
          manifestSha256: valueSha256(
            JSON.parse(contents[`desktop-plugins/${directory}/plugin.json`])
          ),
        })),
      ],
      files: manifestFiles ?? listed,
      modes: Object.fromEntries(Object.keys(manifestFiles ?? listed).map((file) => [file, 0o644])),
    })
  )
  return dir
}

function host(root, relative) {
  return path.join(root, ...relative.split("/"))
}

function noProduce() {
  throw new Error("must not produce")
}

for (const state of ["cold", "warm"])
  test(`${state} promotion guard runs under the writer lock and aborts before staging`, async (t) => {
    const root = tempDir(t, "artifact-promotion-guard-")
    const from = writeSet(tempDir(t, "artifact-promotion-set-"))
    if (state === "warm") await stagePluginArtifacts({ root, from })
    const target = host(root, PLUGIN_ARTIFACT_SECTIONS.builtinIndex.host)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, "parallel writer output")
    const receipt = host(root, ".cache/plugin-artifact-access/receipt.json")
    const previousReceipt = fs.existsSync(receipt) ? fs.readFileSync(receipt) : undefined
    const immutable = host(root, ".cache/plugin-artifact-sets")
    const previousSets = fs.existsSync(immutable) ? fs.readdirSync(immutable) : []
    let called = false
    await assert.rejects(
      stagePluginArtifacts({ root, from, beforeWrite: async ({ accessDirectory, artifactSha256 }) => {
        called = true
        assert.equal(accessDirectory, host(root, ".cache/plugin-artifact-access"))
        assert.equal(artifactSha256, createHash("sha256").update(fs.readFileSync(path.join(from, PLUGIN_ARTIFACT_MANIFEST))).digest("hex"))
        await assert.rejects(
          withPluginArtifactLock(root, () => assert.fail("writer lock was released"), { timeoutMs: 0 }),
          /artifact_in_use/
        )
        throw new Error("Concurrent output changed; preserve it")
      } }),
      /Concurrent output changed/
    )
    assert.equal(called, true)
    assert.equal(fs.readFileSync(target, "utf8"), "parallel writer output")
    assert.deepEqual(fs.existsSync(receipt) ? fs.readFileSync(receipt) : undefined, previousReceipt)
    assert.deepEqual(fs.existsSync(immutable) ? fs.readdirSync(immutable) : [], previousSets)
  })

for (const state of ["cold", "warm"])
  test(`${state} CLI input A is replaced with explicit B before real compilation and final layout copy`, async (t) => {
    const root = tempDir(t, "cli-artifact-order-"),
      outDir = tempDir(t, "cli-artifact-layout-")
    const a = writeSet(tempDir(t, "cli-set-a-"))
    if (state === "warm") await stagePluginArtifacts({ root, from: a, env: {} })
    else {
      const catalog = host(root, PLUGIN_ARTIFACT_SECTIONS.builtinIndex.host)
      fs.mkdirSync(path.dirname(catalog), { recursive: true })
      fs.writeFileSync(catalog, SET_FILES["browser-builtin-assets.json"])
    }
    const code = "module.exports = 2",
      digest = createHash("sha256").update(code).digest("hex")
    const index = JSON.parse(SET_FILES["browser-builtin-assets.json"])
    index.entries.alpha.asset.sha256 = digest
    index.entries.alpha.asset.url = `/_cognia/builtin-plugins/alpha/${digest}.cjs`
    const b = writeSet(tempDir(t, "cli-set-b-"), {
      [CHUNK_PATH]: null,
      [`builtin-plugins/alpha/${digest}.cjs`]: code,
      "builtin-plugins/alpha/resources/dist/index.js": code,
      "browser-builtin-assets.json": JSON.stringify(index),
    })
    const lease = await prepareBuiltinPluginAssets({
      root,
      env: { COGNIA_PLUGIN_ARTIFACTS: b },
      profile: PROFILE,
      authoring: AUTHORING,
      contractCatalog: { pathFields: [] },
    })
    try {
      const compiled = await build({
        absWorkingDir: root,
        stdin: {
          contents:
            "import catalog from './lib/plugin/core/browser-builtin-assets.generated.json'; export default catalog",
          resolveDir: root,
        },
        bundle: true,
        format: "cjs",
        platform: "node",
        write: false,
      })
      const cliModule = { exports: {} }
      new Function("module", "exports", compiled.outputFiles[0].text)(cliModule, cliModule.exports)
      assert.equal(cliModule.exports.default.entries.alpha.asset.sha256, digest)
      await assert.rejects(stagePluginArtifacts({ root, from: a, env: {} }), /artifact_in_use/)
      stageBuiltinPluginAssets({ root, outDir, artifactSha256: lease.artifactSha256 })
      assert.equal(
        fs.readFileSync(path.join(outDir, `_cognia/builtin-plugins/alpha/${digest}.cjs`), "utf8"),
        code
      )
      assert.equal(
        fs.existsSync(path.join(outDir, `_cognia/builtin-plugins/alpha/${CHUNK_DIGEST}.cjs`)),
        false
      )
    } finally {
      lease.release()
    }
  })

test("rejects a complete but empty set before changing the expected Host catalogs", async (t) => {
  const root = tempDir(t, "host-expected-")
  fs.mkdirSync(host(root, "lib/plugin/distribution"), { recursive: true })
  fs.writeFileSync(
    host(root, "lib/plugin/distribution/product-profile.json"),
    JSON.stringify({
      schema: 1,
      name: "test",
      browser: [{ directory: "alpha", id: "alpha" }],
      desktop: {},
      companions: [],
    })
  )
  const set = writeSet(tempDir(t, "empty-set-"), {
    [CHUNK_PATH]: null,
    "builtin-plugins/alpha/resources/plugin.json": null,
    "browser-builtin-assets.json": '{"version":1,"entries":{}}',
  })
  await assert.rejects(
    stagePluginArtifacts({ root, from: set, env: {} }),
    /catalog|profile|identity/i
  )
  assert.equal(fs.existsSync(host(root, PLUGIN_ARTIFACT_SECTIONS.builtinIndex.host)), false)
})

test("refuses self-consistent incompatible metadata and contradictory catalogs before any Host write", async (t) => {
  const baseIndex = JSON.parse(SET_FILES["browser-builtin-assets.json"])
  const cases = {
    preboot: {
      "builtin-preboot-manifests.json": '{"version":1,"plugins":{"alpha":{"version":"2"}}}',
    },
    "resource manifest": {
      "builtin-plugins/alpha/resources/plugin.json": JSON.stringify({ ...ALPHA, version: "2.0.0" }),
    },
    "entry digest": {
      "browser-builtin-assets.json": JSON.stringify({
        version: 1,
        entries: {
          alpha: {
            ...baseIndex.entries.alpha,
            asset: {
              ...baseIndex.entries.alpha.asset,
              entryHashes: { "dist/missing.js": "0".repeat(64) },
            },
          },
        },
      }),
    },
    "shared module": {
      "browser-builtin-assets.json": JSON.stringify({
        version: 1,
        entries: {
          alpha: {
            ...baseIndex.entries.alpha,
            asset: {
              ...baseIndex.entries.alpha.asset,
              sharedModules: ["@cognia/plugin-sdk/not-a-public-export"],
            },
          },
        },
      }),
    },
    "desktop membership": { "bundled-plugins.json": '{"entries":{}}' },
    "missing desktop main": { "desktop-plugins/beta/main.py": null },
    "unowned browser resource": { "builtin-plugins/not-curated/resources/extra.js": CHUNK },
    "stale browser chunk": { "builtin-plugins/alpha/extra.cjs": CHUNK },
    "incorrect shared worker identity": { [WORKER_PATH]: "different worker" },
    "missing shared worker": { [WORKER_PATH]: null },
  }
  for (const [label, files] of Object.entries(cases)) {
    const root = tempDir(t, "semantic-host-")
    const set = writeSet(tempDir(t, "semantic-set-"), files)
    await assert.rejects(
      stagePluginArtifacts({ root, from: set, env: {} }),
      /Plugin artifact contract/,
      label
    )
    assert.deepEqual(fs.readdirSync(root), [], label)
  }
  for (const field of ["authoring", "profile"]) {
    const root = tempDir(t, "identity-host-"),
      set = writeSet(tempDir(t, "identity-set-"))
    const manifestPath = path.join(set, PLUGIN_ARTIFACT_MANIFEST)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    manifest[field] =
      field === "authoring"
        ? { ...manifest.authoring, contractVersion: "999.0.0" }
        : { ...manifest.profile, sha256: "0".repeat(64) }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    await assert.rejects(stagePluginArtifacts({ root, from: set, env: {} }), /mismatch/)
    assert.deepEqual(fs.readdirSync(root), [])
  }
})

test("an authoring ABI mismatch refuses incompatible react major.minor and malformed dependencies, while allowing compatible patch drift", async (t) => {
  for (const [dependencies, expected] of [
    [{ react: "19.2.0", zod: "4.6.7" }, /authoring ABI mismatch \(react 19\.2\.0 → 19\.3\.1\)/],
    [{ zod: "4.6.7" }, /authoring ABI mismatch \(react \(none\) → 19\.3\.1\)/],
    ["react@19.3.1", /invalid authoring dependencies/],
    [{ react: "" }, /invalid authoring dependencies/],
  ]) {
    const root = tempDir(t, "dependencies-host-"),
      set = writeSet(tempDir(t, "dependencies-set-"))
    const manifestPath = path.join(set, PLUGIN_ARTIFACT_MANIFEST)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    manifest.authoring = { ...manifest.authoring, dependencies }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    await assert.rejects(stagePluginArtifacts({ root, from: set, env: {} }), expected)
    assert.deepEqual(fs.readdirSync(root), [])
  }
  // Compatible React patch version and additive Host SDK changes pass mechanical verification.
  const okRoot = tempDir(t, "compat-host-")
  const okSet = writeSet(tempDir(t, "compat-set-"))
  const manifestPath = path.join(okSet, PLUGIN_ARTIFACT_MANIFEST)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  manifest.authoring = {
    ...manifest.authoring,
    contractVersion: "1.1.0",
    sdkSourceSha256: "e".repeat(64),
    catalogSha256: "d".repeat(64),
    dependencies: { react: "19.3.0" },
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  const staged = await stagePluginArtifacts({ root: okRoot, from: okSet, env: {} })
  assert.ok(staged.changed.includes("builtinChunks"))
  const receipt = JSON.parse(fs.readFileSync(path.join(okRoot, ".cache/plugin-artifact-access/receipt.json"), "utf8"))
  assert.equal(receipt.mobile, false)
})

test("rejects host-private imports, undeclared requires, @cognia/plugin-sdk/testing, missing host exports, and unsupported capabilities/permissions", async (t) => {
  const cases = [
    [
      "host-private require",
      'const x = require("@/lib/secret"); module.exports = x;',
      [],
      undefined,
      {},
      /host-private import alpha\/@\/lib\/secret/,
    ],
    [
      "undeclared external require",
      'const R = require("react"); module.exports = R.useState;',
      [],
      undefined,
      {},
      /undeclared shared module alpha\/react/,
    ],
    [
      "testing subpath banned",
      'const T = require("@cognia/plugin-sdk/testing"); module.exports = T;',
      ["@cognia/plugin-sdk/testing"],
      undefined,
      {},
      /shared modules alpha/,
    ],
    [
      "missing host export",
      'const L = require("lucide-react"); module.exports = L.DeletedIcon;',
      ["lucide-react"],
      new Map([["lucide-react", new Set(["AlertCircle"])]]),
      {},
      /missing host export alpha\/lucide-react#DeletedIcon/,
    ],
    [
      "unsupported capability",
      CHUNK,
      [],
      undefined,
      { capabilities: ["compaction-strategy"] },
      /unsupported capability alpha\/compaction-strategy/,
    ],
    [
      "unsupported permission",
      CHUNK,
      [],
      undefined,
      { permissions: ["removed:perm"] },
      /unsupported permission alpha\/removed:perm/,
    ],
  ]
  for (const [label, chunkCode, sharedModules, hostExports, manifestExtra, expected] of cases) {
    const root = tempDir(t, "mech-host-")
    const digest = createHash("sha256").update(chunkCode).digest("hex")
    const chunkPath = `builtin-plugins/alpha/${digest}.cjs`
    const plugin = { ...ALPHA, ...manifestExtra }
    const index = JSON.parse(SET_FILES["browser-builtin-assets.json"])
    index.entries.alpha.manifest = plugin
    index.entries.alpha.asset = {
      url: `/_cognia/builtin-plugins/alpha/${digest}.cjs`,
      sha256: digest,
      resourcesUrl: "/_cognia/builtin-plugins/alpha/resources/",
      sharedModules,
    }
    const set = writeSet(tempDir(t, "mech-set-"), {
      [CHUNK_PATH]: null,
      [chunkPath]: chunkCode,
      "builtin-plugins/alpha/resources/dist/index.js": chunkCode,
      "builtin-plugins/alpha/resources/plugin.json": JSON.stringify(plugin),
      "browser-builtin-assets.json": JSON.stringify(index),
    })
    await assert.rejects(
      stage({
        root,
        from: set,
        env: {},
        log: () => {},
        profile: PROFILE,
        authoring: AUTHORING,
        hostExports,
        contractCatalog: {
          capabilities: [{ id: "tools" }],
          permissions: ["session:read"],
          pathFields: [],
        },
      }),
      expected,
      label
    )
    assert.deepEqual(fs.readdirSync(root), [], label)
  }
})

test("requires secondary contribution integrity before any Host write", async (t) => {
  const root = tempDir(t, "secondary-entry-host-")
  const plugin = { ...ALPHA, extensions: [{ entry: "dist/extension.js" }] }
  const index = JSON.parse(SET_FILES["browser-builtin-assets.json"])
  index.entries.alpha.manifest = plugin
  const set = writeSet(tempDir(t, "secondary-entry-set-"), {
    "builtin-plugins/alpha/resources/plugin.json": JSON.stringify(plugin),
    "builtin-plugins/alpha/resources/dist/extension.js": CHUNK,
    "browser-builtin-assets.json": JSON.stringify(index),
  })
  await assert.rejects(
    stagePluginArtifacts({ root, from: set, env: {} }),
    /missing entry integrity alpha\/dist\/extension\.js/
  )
  assert.deepEqual(fs.readdirSync(root), [])
})

test("desktop companions require every declared runtime provisioning input before any Host write", async (t) => {
  const plugin = { ...ALPHA, nodeRuntime: { directory: "runtime", entry: "probe.mjs" } }
  const profile = { ...PROFILE, companions: PROFILE.browser }
  const index = JSON.parse(SET_FILES["browser-builtin-assets.json"])
  index.entries.alpha.manifest = plugin
  const runtime = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "probe.mjs"]
  const files = {
    "builtin-plugins/alpha/resources/plugin.json": JSON.stringify(plugin),
    "browser-builtin-assets.json": JSON.stringify(index),
    "desktop-plugins/alpha/plugin.json": JSON.stringify(plugin),
    "desktop-plugins/alpha/dist/index.js": CHUNK,
    ...Object.fromEntries(runtime.map((file) => [`desktop-plugins/alpha/runtime/${file}`, "fixture"])),
  }
  await stagePluginArtifacts({
    root: tempDir(t, "valid-runtime-host-"),
    from: writeSet(tempDir(t, "valid-runtime-set-"), files, { profile }),
    env: {},
    profile,
  })
  for (const missing of runtime) {
    const root = tempDir(t, "missing-runtime-host-")
    const set = writeSet(tempDir(t, "missing-runtime-set-"), {
      ...files,
      [`desktop-plugins/alpha/runtime/${missing}`]: null,
    }, { profile })
    await assert.rejects(
      stagePluginArtifacts({ root, from: set, env: {}, profile }),
      /desktop runtime resource alpha\/runtime\//
    )
    assert.deepEqual(fs.readdirSync(root), [])
  }
})

test("stages every section of an external set into the host tree without plugins/", async (t) => {
  const root = tempDir(t, "host-")
  const set = writeSet(tempDir(t, "set-"))
  const result = await stagePluginArtifacts({ root, from: set, env: {}, produce: noProduce })
  assert.equal(result.source, "external")
  assert.deepEqual(result.changed.sort(), Object.keys(PLUGIN_ARTIFACT_SECTIONS).sort())
  assert.equal(
    fs.readFileSync(host(root, `public/_cognia/builtin-plugins/alpha/${CHUNK_DIGEST}.cjs`), "utf8"),
    "module.exports = 1"
  )
  assert.equal(
    fs.readFileSync(host(root, "public/_cognia/plugin-icons/alpha/assets/icon.png"), "utf8"),
    "png"
  )
  assert.equal(
    fs.readFileSync(host(root, "src-tauri/resources/plugins/beta/main.py"), "utf8"),
    "print('beta')"
  )
  for (const name of ["builtinIndex", "prebootManifests", "desktopCatalog"]) {
    const section = PLUGIN_ARTIFACT_SECTIONS[name]
    assert.equal(
      fs.readFileSync(host(root, section.host), "utf8"),
      section.set === "bundled-plugins.json"
        ? fs.readFileSync(path.join(set, section.set), "utf8")
        : SET_FILES[section.set]
    )
  }
  assert.equal(fs.existsSync(path.join(root, "plugins")), false)
})

test("reads the set named by the environment variable", async (t) => {
  const root = tempDir(t, "host-")
  const set = writeSet(tempDir(t, "set-"))
  const resolved = await resolvePluginArtifactSet({
    root,
    env: { [PLUGIN_ARTIFACTS_ENV]: set },
    produce: noProduce,
  })
  assert.equal(resolved.dir, fs.realpathSync(set))
  assert.equal(resolved.source, "external")
  assert.equal(resolved.sections.manifestBytes.equals(fs.readFileSync(path.join(set, PLUGIN_ARTIFACT_MANIFEST))), true)
})

test("an explicit set named through a link is read from its target; a linked manifest is still refused", async (t) => {
  const root = tempDir(t, "host-")
  const set = writeSet(tempDir(t, "set-"))
  const link = path.join(tempDir(t, "links-"), "current")
  fs.symlinkSync(set, link)
  const resolved = await resolvePluginArtifactSet({ root, from: link, env: {}, produce: noProduce, log: () => {} })
  assert.equal(resolved.dir, fs.realpathSync(set))
  assert.ok(resolved.sections.builtinChunks.has(`alpha/${CHUNK_DIGEST}.cjs`))
  const manifest = path.join(set, PLUGIN_ARTIFACT_MANIFEST)
  fs.renameSync(manifest, `${manifest}.real`)
  fs.symlinkSync(`${manifest}.real`, manifest)
  await assert.rejects(
    resolvePluginArtifactSet({ root, from: link, env: {}, produce: noProduce, log: () => {} }),
    /Symlink in plugin artifact set root\/manifest/
  )
})

test("the artifact inventory rejects nested links and unlisted names inherited by plain objects", (t) => {
  const set = writeSet(tempDir(t, "set-"))
  const extra = path.join(set, "constructor")
  fs.writeFileSync(extra, "unexpected")
  assert.throws(() => readPluginArtifactSet(set), /contains constructor/)
  fs.unlinkSync(extra)
  const folder = path.join(set, "plugin-icons/alpha")
  const external = path.join(tempDir(t, "outside-set-"), "alpha")
  fs.renameSync(folder, external)
  fs.symlinkSync(external, folder, "junction")
  assert.throws(() => readPluginArtifactSet(set), /Symlink in plugin artifact set/)
})

test("an explicit set wins over plugin sources in the checkout", async (t) => {
  const root = tempDir(t, "host-")
  fs.mkdirSync(path.join(root, "plugins"))
  const set = writeSet(tempDir(t, "set-"))
  const resolved = await resolvePluginArtifactSet({ root, from: set, env: {}, produce: noProduce })
  assert.equal(resolved.source, "external")
})

test("the source lane, asked for by option or environment, produces from plugins/ into the local cache", async (t) => {
  for (const ask of [{ source: true, env: {} }, { env: { [PLUGIN_ARTIFACTS_SOURCE_ENV]: "1" } }]) {
    const root = tempDir(t, "host-")
    fs.mkdirSync(path.join(root, "plugins"))
    const calls = []
    const messages = []
    const resolved = await resolvePluginArtifactSet({
      root,
      ...ask,
      fetchRelease: () => assert.fail("fetched a release"),
      log: (message) => messages.push(message),
      produce: async (options) => {
        calls.push(options)
        writeSet(options.outDir)
      },
    })
    assert.equal(resolved.release, null)
    assert.deepEqual(messages, [
      "unreleased plugin set: the set produced from plugins/ is not a pinned release (No plugin release pin: integrations/cognia-plugins.json does not exist): built from test/plugins@1111111111, source tree 666666666666",
    ])
    assert.deepEqual(calls, [
      {
        root,
        pluginsRoot: path.join(root, "plugins"),
        outDir: path.join(root, LOCAL_ARTIFACT_DIR),
      },
    ])
    assert.equal(resolved.dir, path.join(root, LOCAL_ARTIFACT_DIR))
    assert.equal(resolved.source, "produced")
    assert.ok(resolved.sections.builtinChunks.has(`alpha/${CHUNK_DIGEST}.cjs`))
  }
})

test("the source lane needs plugins/, and cached-only reads its last set under the production lock", async (t) => {
  const root = tempDir(t, "host-")
  await assert.rejects(
    resolvePluginArtifactSet({ root, source: true, env: {}, produce: noProduce }),
    /The source lane produces the set from plugins\/, which .* does not have/
  )
  await assert.rejects(
    resolvePluginArtifactSet({ root, source: true, cachedOnly: true, env: {}, produce: noProduce }),
    /The source lane has produced no set in \.cache\/plugin-artifacts; run `COGNIA_PLUGIN_ARTIFACTS_SOURCE=1 pnpm plugin:builtin:build` first/
  )
  writeSet(path.join(root, LOCAL_ARTIFACT_DIR))
  const resolved = await resolvePluginArtifactSet({ root, source: true, cachedOnly: true, env: {}, produce: noProduce })
  assert.equal(resolved.source, "produced")
  assert.ok(resolved.sections.builtinChunks.has(`alpha/${CHUNK_DIGEST}.cjs`))
})

test("a produced set is read while the production lock is still held", async (t) => {
  // The next producer starts by removing the shared directory's manifest; a
  // set read after the lock is released can be missing or another build's.
  const root = tempDir(t, "host-")
  fs.mkdirSync(path.join(root, "plugins"))
  const outDir = path.join(root, LOCAL_ARTIFACT_DIR)
  const productionLock = path.join(root, ".cache/plugin-artifact-production/.cache/plugin-artifact-access/writer.sqlite")
  const readFileSync = fs.readFileSync
  t.after(() => {
    fs.readFileSync = readFileSync
  })
  const heldDuringRead = []
  fs.readFileSync = (file, ...rest) => {
    if (file === path.join(outDir, PLUGIN_ARTIFACT_MANIFEST)) {
      const probe = new DatabaseSync(productionLock)
      try {
        probe.exec("PRAGMA busy_timeout = 0")
        probe.exec("BEGIN IMMEDIATE")
        probe.exec("ROLLBACK")
        heldDuringRead.push(false)
      } catch (error) {
        heldDuringRead.push(error.errcode === 5 || error.code === "SQLITE_BUSY")
      } finally {
        probe.close()
      }
    }
    return readFileSync(file, ...rest)
  }
  const resolved = await resolvePluginArtifactSet({
    root,
    source: true,
    env: {},
    produce: async (options) => writeSet(options.outDir),
  })
  fs.readFileSync = readFileSync
  assert.equal(resolved.source, "produced")
  assert.deepEqual(heldDuringRead, [true])
})

test("plugin sources alone are never produced from: without a pin the build stops and says how to fix it", async (t) => {
  const root = tempDir(t, "host-")
  fs.mkdirSync(path.join(root, "plugins"))
  await assert.rejects(stagePluginArtifacts({ root, env: {}, produce: noProduce }), (error) => {
    assert.match(error.message, /^No plugin artifact set: No plugin release pin: integrations\/cognia-plugins\.json does not exist\./)
    for (const hint of ["pnpm cognia-plugins:pin <tag>", PLUGIN_ARTIFACTS_ENV, `${PLUGIN_ARTIFACTS_SOURCE_ENV}=1`])
      assert.ok(error.message.includes(hint), hint)
    return true
  })
  assert.deepEqual(fs.readdirSync(root), ["plugins"])
})

test("a set that fails verification changes nothing in the host tree", async (t) => {
  const cases = {
    "digest mismatch": (dir) => {
      writeSet(dir)
      fs.writeFileSync(path.join(dir, CHUNK_PATH), "tampered")
    },
    "missing file": (dir) => {
      writeSet(dir)
      fs.rmSync(path.join(dir, "plugin-icons/alpha/assets/icon.png"))
    },
    "unlisted file": (dir) => {
      writeSet(dir)
      fs.writeFileSync(path.join(dir, "builtin-plugins/alpha/extra.cjs"), "extra")
    },
    "path outside every section": (dir) => writeSet(dir, { "elsewhere/file.txt": "x" }),
    traversal: (dir) =>
      writeSet(dir, {}, { manifestFiles: { "builtin-plugins/../escape.txt": "0".repeat(64) } }),
    "missing catalog": (dir) => writeSet(dir, { "bundled-plugins.json": null }),
    "wrong schema": (dir) => {
      writeSet(dir)
      const manifestPath = path.join(dir, PLUGIN_ARTIFACT_MANIFEST)
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
      fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, schema: 1 }))
    },
    "no manifest": (dir) => {
      writeSet(dir)
      fs.rmSync(path.join(dir, PLUGIN_ARTIFACT_MANIFEST))
    },
  }
  for (const [label, make] of Object.entries(cases)) {
    const root = tempDir(t, "host-")
    const set = tempDir(t, "set-")
    make(set)
    await assert.rejects(
      stagePluginArtifacts({ root, from: set, env: {}, produce: noProduce }),
      Error,
      label
    )
    assert.deepEqual(fs.readdirSync(root), [], label)
  }
})

test("trees are mirrored, and an unchanged set rewrites nothing", async (t) => {
  const root = tempDir(t, "host-")
  const stale = host(root, "public/_cognia/builtin-plugins/old/gone.cjs")
  fs.mkdirSync(path.dirname(stale), { recursive: true })
  fs.writeFileSync(stale, "stale")
  const set = writeSet(tempDir(t, "set-"))
  await stagePluginArtifacts({ root, from: set, env: {} })
  assert.equal(fs.existsSync(stale), false)
  assert.equal(fs.existsSync(path.dirname(stale)), false)

  const watched = [
    host(root, `public/_cognia/builtin-plugins/alpha/${CHUNK_DIGEST}.cjs`),
    host(root, "src-tauri/resources/plugins/beta/main.py"),
    host(root, PLUGIN_ARTIFACT_SECTIONS.builtinIndex.host),
  ]
  const past = new Date("2020-01-01T00:00:00Z")
  for (const file of watched) fs.utimesSync(file, past, past)
  const again = await stagePluginArtifacts({ root, from: set, env: {} })
  assert.deepEqual(again.changed, [])
  for (const file of watched) assert.equal(fs.statSync(file).mtimeMs, past.getTime())
})

test("dev checks an unchanged host copy once under the writer lock and still rejects changed bytes", async (t) => {
  const root = tempDir(t, "dev-host-")
  const from = writeSet(tempDir(t, "dev-set-"))
  const options = { root, from, env: {}, development: true }
  const { immutableDir } = await stagePluginArtifacts(options)
  const target = host(root, `public/_cognia/builtin-plugins/alpha/${CHUNK_DIGEST}.cjs`)
  const reader = t.mock.method(fs, "readFileSync")
  const held = await stagePluginArtifacts({ ...options, hold: true })
  try {
    assert.equal(reader.mock.calls.filter(({ arguments: [file] }) => file === target).length, 1)
    const before = fs.statSync(target)
    fs.writeFileSync(target, CHUNK.replace("1", "2"))
    fs.utimesSync(target, before.atime, before.mtime)
    await assert.rejects(stagePluginArtifacts(options), /artifact_in_use/)
  } finally {
    held.release()
  }
  const repaired = await stagePluginArtifacts(options)
  assert.deepEqual(repaired.changed, ["builtinChunks"])
  assert.equal(fs.readFileSync(target, "utf8"), CHUNK)
  fs.writeFileSync(path.join(immutableDir, CHUNK_PATH), CHUNK.replace("1", "2"))
  await assert.rejects(stagePluginArtifacts(options), /digest|modified/)
})

test("dev rechecks secondary entry exports against the current host even for a previously admitted set", async (t) => {
  const root = tempDir(t, "dev-exports-host-")
  const index = JSON.parse(SET_FILES["browser-builtin-assets.json"])
  const entry = "dist/extension.js"
  const code = 'const L = require("lucide-react"); module.exports = L.AlertCircle;'
  index.entries.alpha.asset.sharedModules = ["lucide-react"]
  index.entries.alpha.asset.entryHashes = { [entry]: createHash("sha256").update(code).digest("hex") }
  const from = writeSet(tempDir(t, "dev-exports-set-"), {
    "browser-builtin-assets.json": JSON.stringify(index),
    [`builtin-plugins/alpha/resources/${entry}`]: code,
  })
  const symbols = new Set(["AlertCircle"])
  const hostExports = new Map([["lucide-react", symbols]])
  const options = { root, from, env: {}, development: true, hostExports }
  await stagePluginArtifacts(options)
  symbols.clear()
  await assert.rejects(
    stagePluginArtifacts(options),
    /missing host export alpha\/dist\/extension\.js\/lucide-react#AlertCircle/
  )
})

test("a changed desktop section replaces the whole staged tree", async (t) => {
  const root = tempDir(t, "host-")
  await stagePluginArtifacts({ root, from: writeSet(tempDir(t, "set-")), env: {} })
  const nextProfile = { ...PROFILE, desktop: { ...PROFILE.desktop, gamma: { id: "gamma" } } }
  const next = writeSet(
    tempDir(t, "set-"),
    {
      "desktop-plugins/beta/main.py": null,
      "desktop-plugins/beta/plugin.json": JSON.stringify({ ...BETA, pythonMain: "renamed.py" }),
      "desktop-plugins/beta/renamed.py": "print('renamed beta')",
      "desktop-plugins/gamma/plugin.json":
        '{"id":"gamma","version":"1.0.0","type":"python","pythonMain":"main.py"}',
      "desktop-plugins/gamma/main.py": "print('gamma')",
    },
    { profile: nextProfile }
  )
  const result = await stagePluginArtifacts({ root, from: next, env: {}, profile: nextProfile })
  assert.ok(result.changed.includes("desktopPlugins"))
  assert.deepEqual(fs.readdirSync(host(root, "src-tauri/resources/plugins")).sort(), [
    "beta",
    "gamma",
  ])
  assert.equal(fs.existsSync(host(root, "src-tauri/resources/plugins/beta/main.py")), false)
})

test("web-only staging leaves the installer section alone but still verifies it", async (t) => {
  assert.equal(WEB_SECTIONS.includes("desktopPlugins"), false)
  const root = tempDir(t, "host-")
  const set = writeSet(tempDir(t, "set-"))
  const result = await stagePluginArtifacts({ root, from: set, env: {}, sections: WEB_SECTIONS })
  assert.equal(result.changed.includes("desktopPlugins"), false)
  assert.equal(fs.existsSync(host(root, "src-tauri")), false)
  assert.ok(fs.existsSync(host(root, PLUGIN_ARTIFACT_SECTIONS.desktopCatalog.host)))

  fs.writeFileSync(path.join(set, "desktop-plugins/beta/main.py"), "tampered")
  await assert.rejects(
    stagePluginArtifacts({ root, from: set, env: {}, sections: WEB_SECTIONS }),
    /does not match/
  )
})

test("readPluginArtifactSet groups files by section", (t) => {
  const sections = readPluginArtifactSet(writeSet(tempDir(t, "set-")))
  assert.deepEqual([...sections.builtinChunks.keys()].sort(), [
    `_shared/pdf.worker.${WORKER_DIGEST}.mjs`,
    `alpha/${CHUNK_DIGEST}.cjs`,
    "alpha/resources/dist/index.js",
    "alpha/resources/plugin.json",
  ])
  assert.deepEqual([...sections.desktopCatalog.keys()], [""])
})

test("an artifact lease protects compilation and final copying from a second valid artifact", async (t) => {
  const root = tempDir(t, "leased-host-")
  const first = writeSet(tempDir(t, "leased-set-a-"))
  const held = await stagePluginArtifacts({ root, from: first, env: {}, hold: true })
  t.after(() => held.release?.())
  const before = fs.readFileSync(host(root, "src-tauri/resources/plugins/beta/main.py"), "utf8")
  const second = writeSet(tempDir(t, "leased-set-b-"), {
    "desktop-plugins/beta/main.py": "print('new valid artifact')",
  })
  await assert.rejects(stagePluginArtifacts({ root, from: second, env: {} }), /artifact_in_use/)
  assert.equal(
    fs.readFileSync(host(root, "src-tauri/resources/plugins/beta/main.py"), "utf8"),
    before
  )
  assert.equal(typeof held.release, "function")
  const shared = await stagePluginArtifacts({ root, from: first, env: {}, hold: true })
  shared.release()
  held.release()
  await stagePluginArtifacts({ root, from: second, env: {} })
  assert.equal(
    fs.readFileSync(host(root, "src-tauri/resources/plugins/beta/main.py"), "utf8"),
    "print('new valid artifact')"
  )
})

test("staging deduplicates byte-identical main resource copies and mobile prunes blocked built-ins", async () => {
  const { filterHostBuiltinChunks } = await import("./stage-plugin-artifacts.mjs")
  const chunks = new Map([
    [`alpha/${CHUNK_DIGEST}.cjs`, Buffer.from(CHUNK)],
    ["alpha/resources/dist/index.js", Buffer.from(CHUNK)],
    ["alpha/resources/plugin.json", Buffer.from(JSON.stringify(ALPHA))],
    ["alpha/resources/dist/secondary.cjs", Buffer.from("module.exports = 2")],
    [`desktop-only/${CHUNK_DIGEST}.cjs`, Buffer.from(CHUNK)],
    ["desktop-only/resources/assets/icon.svg", Buffer.from("<svg/>")],
    [WORKER_PATH.replace(/^builtin-plugins\//, ""), Buffer.from(WORKER)],
  ])
  const indexBytes = Buffer.from(
    JSON.stringify({
      version: 1,
      entries: {
        alpha: {
          manifest: {
            ...ALPHA,
            runtimeCompatibility: {
              browser: { availability: "supported" },
              mobile: { availability: "supported" },
            },
          },
          asset: { sha256: CHUNK_DIGEST },
        },
        "desktop-only": {
          manifest: {
            id: "desktop-only",
            version: "1.0.0",
            type: "frontend",
            main: "dist/index.js",
            runtimeCompatibility: {
              browser: { availability: "supported" },
              mobile: { availability: "blocked" },
            },
          },
          asset: { sha256: CHUNK_DIGEST },
        },
      },
    })
  )

  const desktopStaged = filterHostBuiltinChunks(chunks, indexBytes, { mobile: false })
  assert.equal(desktopStaged.has(`alpha/${CHUNK_DIGEST}.cjs`), true)
  assert.equal(desktopStaged.has("alpha/resources/dist/index.js"), false)
  assert.equal(desktopStaged.has("alpha/resources/dist/secondary.cjs"), true)
  assert.equal(desktopStaged.has("alpha/resources/plugin.json"), true)
  assert.equal(desktopStaged.has(`desktop-only/${CHUNK_DIGEST}.cjs`), true)

  const mobileStaged = filterHostBuiltinChunks(chunks, indexBytes, { mobile: true })
  assert.equal(mobileStaged.has(`alpha/${CHUNK_DIGEST}.cjs`), true)
  assert.equal(mobileStaged.has(`desktop-only/${CHUNK_DIGEST}.cjs`), false)
  assert.equal(mobileStaged.has("desktop-only/resources/assets/icon.svg"), false)
})

/** Every host-visible file staging owns, without the immutable cache and the mutex database. */
function snapshotHost(root) {
  const files = {}
  const walk = (directory) => {
    if (!fs.existsSync(directory)) return
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      const relative = path.relative(root, absolute).replaceAll(path.sep, "/")
      if (relative === ".cache/plugin-artifact-sets" || /writer\.sqlite/.test(entry.name)) continue
      if (entry.isDirectory()) walk(absolute)
      else files[relative] = fs.readFileSync(absolute, "utf8")
    }
  }
  walk(root)
  return files
}

const SET_B_CHANGES = {
  "plugin-icons/alpha/assets/icon.png": "png b",
  "desktop-plugins/beta/main.py": "print('beta b')",
}

test("a write failure while preparing a new set leaves the complete previous version", async (t) => {
  const root = tempDir(t, "host-")
  await stagePluginArtifacts({ root, from: writeSet(tempDir(t, "set-a-")), env: {} })
  const before = snapshotHost(root)
  const b = writeSet(tempDir(t, "set-b-"), SET_B_CHANGES)
  const writeFileSync = fs.writeFileSync
  t.after(() => {
    fs.writeFileSync = writeFileSync
  })
  fs.writeFileSync = (file, ...rest) => {
    if (typeof file === "string" && file.includes("src-tauri") && file.endsWith(`${path.sep}main.py`))
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })
    return writeFileSync(file, ...rest)
  }
  await assert.rejects(stagePluginArtifacts({ root, from: b, env: {} }), /ENOSPC/)
  fs.writeFileSync = writeFileSync
  assert.deepEqual(snapshotHost(root), before)

  // A normal retry stages B completely; a file B did not change keeps its inode.
  const unchanged = host(root, "src-tauri/resources/plugins/beta/plugin.json")
  const inode = fs.statSync(unchanged).ino
  const result = await stagePluginArtifacts({ root, from: b, env: {} })
  for (const name of ["pluginIcons", "desktopPlugins", "desktopCatalog"]) assert.ok(result.changed.includes(name), name)
  assert.equal(fs.readFileSync(host(root, "public/_cognia/plugin-icons/alpha/assets/icon.png"), "utf8"), "png b")
  assert.equal(fs.readFileSync(host(root, "src-tauri/resources/plugins/beta/main.py"), "utf8"), "print('beta b')")
  if (process.platform !== "win32") assert.equal(fs.statSync(unchanged).ino, inode)
  assert.deepEqual(Object.keys(snapshotHost(root)).filter((file) => /cognia-(staging|previous)|staging-journal/.test(file)), [])
})

test("a failed swap restores every section and the receipt to the previous version", async (t) => {
  const root = tempDir(t, "host-")
  await stagePluginArtifacts({ root, from: writeSet(tempDir(t, "set-a-")), env: {} })
  const before = snapshotHost(root)
  const renameSync = fs.renameSync
  t.after(() => {
    fs.renameSync = renameSync
  })
  fs.renameSync = (from, to) => {
    if (String(from).endsWith(`plugins.cognia-staging`))
      throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" })
    return renameSync(from, to)
  }
  await assert.rejects(
    stagePluginArtifacts({ root, from: writeSet(tempDir(t, "set-b-"), SET_B_CHANGES), env: {} }),
    /EIO/
  )
  fs.renameSync = renameSync
  assert.deepEqual(snapshotHost(root), before)
})

test("a swap interrupted beyond in-process rollback is restored by the next staging run", async (t) => {
  const root = tempDir(t, "host-")
  const a = writeSet(tempDir(t, "set-a-"))
  await stagePluginArtifacts({ root, from: a, env: {} })
  const before = snapshotHost(root)
  const renameSync = fs.renameSync
  t.after(() => {
    fs.renameSync = renameSync
  })
  // The desktop swap fails half way and so does every rename after it, as if
  // the process died: icons are already B, the desktop copy is parked aside.
  let failing = false
  fs.renameSync = (from, to) => {
    if (String(from).endsWith(`plugins.cognia-staging`)) failing = true
    if (failing) throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" })
    return renameSync(from, to)
  }
  await assert.rejects(
    stagePluginArtifacts({ root, from: writeSet(tempDir(t, "set-b-"), SET_B_CHANGES), env: {} }),
    /next staging run restores them/
  )
  fs.renameSync = renameSync
  assert.ok(fs.existsSync(host(root, ".cache/plugin-artifact-access/staging-journal.json")))
  assert.equal(fs.existsSync(host(root, "src-tauri/resources/plugins")), false)

  const again = await stagePluginArtifacts({ root, from: a, env: {} })
  assert.deepEqual(again.changed, [])
  assert.deepEqual(snapshotHost(root), before)
})

// The pinned release, the default (docs/plans/2026-12-04-plugins-p4-host-adoption.md
// §3.5): fetched through the real fetcher from a release mirror on this machine.

/** A release mirror serving `<tag>/<asset>` from `releases`, which a test may change. */
async function mirror(t) {
  const requests = []
  const releases = {}
  const server = http.createServer((request, response) => {
    requests.push(request.url)
    const [, tag, name] = /^\/([^/]+)\/(.+)$/.exec(request.url) ?? []
    const bytes = releases[tag]?.[decodeURIComponent(name ?? "")]
    if (!bytes) return response.writeHead(404).end()
    response.writeHead(200, { "content-length": bytes.length }).end(bytes)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))))
  return { requests, releases, env: { [PLUGIN_ARTIFACTS_MIRROR_ENV]: `http://127.0.0.1:${server.address().port}` } }
}

/** Publish the set in `setDir` as `tag` on `server`; returns its pin. */
function publish(server, setDir, tag) {
  const { archive, pin } = releaseOfSet(setDir, { tag })
  server.releases[tag] = { [pin.archive.name]: archive }
  return pin
}

function pinRelease(root, pin) {
  fs.mkdirSync(path.join(root, path.dirname(PLUGIN_RELEASE_PIN)), { recursive: true })
  fs.writeFileSync(path.join(root, PLUGIN_RELEASE_PIN), JSON.stringify(pin))
}

const quietLog = () => {}
const offlineFetch = (options) => fetchPluginArtifacts({ ...options, fetchImpl: () => assert.fail("fetched") })

/** Set B: alpha's chunk is `module.exports = 2`. */
function writeSetB(dir) {
  const code = "module.exports = 2"
  const digest = createHash("sha256").update(code).digest("hex")
  const index = JSON.parse(SET_FILES["browser-builtin-assets.json"])
  index.entries.alpha.asset.sha256 = digest
  index.entries.alpha.asset.url = `/_cognia/builtin-plugins/alpha/${digest}.cjs`
  writeSet(dir, {
    [CHUNK_PATH]: null,
    [`builtin-plugins/alpha/${digest}.cjs`]: code,
    "builtin-plugins/alpha/resources/dist/index.js": code,
    "browser-builtin-assets.json": JSON.stringify(index),
  })
  return { dir, digest, code }
}

/** What a CLI build prepares: the pinned set, staged and held. */
const preparePinned = (root, server, options = {}) =>
  prepareBuiltinPluginAssets({
    root,
    env: server.env,
    profile: PROFILE,
    authoring: AUTHORING,
    contractCatalog: { pathFields: [] },
    log: quietLog,
    ...options,
  })

/**
 * Compile the generated catalog with esbuild, as the CLI bundle does, and copy
 * the chunks into a layout: the digest compiled in, the receipt, every chunk
 * of alpha in the layout and the bytes of the one the catalog names.
 */
async function compileAndCopy(root, outDir, artifactSha256) {
  const compiled = await build({
    absWorkingDir: root,
    stdin: {
      contents: `import catalog from './${PLUGIN_ARTIFACT_SECTIONS.builtinIndex.host}'; export default catalog`,
      resolveDir: root,
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
  })
  const cliModule = { exports: {} }
  new Function("module", "exports", compiled.outputFiles[0].text)(cliModule, cliModule.exports)
  const asset = cliModule.exports.default.entries.alpha.asset
  stageBuiltinPluginAssets({ root, outDir, artifactSha256 })
  return {
    catalog: asset.sha256,
    receipt: JSON.parse(fs.readFileSync(host(root, ".cache/plugin-artifact-access/receipt.json"), "utf8")).artifactSha256,
    chunks: fs.readdirSync(path.join(outDir, "_cognia/builtin-plugins/alpha")).filter((name) => name.endsWith(".cjs")),
    chunk: fs.readFileSync(path.join(outDir, ...asset.url.slice(1).split("/")), "utf8"),
  }
}

const shipsA = (pin) => ({ catalog: CHUNK_DIGEST, receipt: pin.set.manifestSha256, chunks: [`${CHUNK_DIGEST}.cjs`], chunk: CHUNK })
const shipsB = (b, pin) => ({ catalog: b.digest, receipt: pin.set.manifestSha256, chunks: [`${b.digest}.cjs`], chunk: b.code })

test("by default the pinned release is fetched once, verified and staged, then used offline from the cache", async (t) => {
  const root = tempDir(t, "host-pinned-")
  fs.mkdirSync(path.join(root, "plugins"))
  const server = await mirror(t)
  const pin = publish(server, writeSet(tempDir(t, "set-")), "v1.0.0")
  pinRelease(root, pin)
  const messages = []
  const first = await stagePluginArtifacts({ root, env: server.env, produce: noProduce, log: (message) => messages.push(message) })
  // plugins/ outside a git work tree cannot be compared with the release's sources.
  assert.match(messages[0], /^could not compare plugins\/ with the sources of cognia-labs\/cognia-plugins@v1\.0\.0: /)
  assert.equal(first.source, "pinned")
  assert.deepEqual(first.pin, pin)
  assert.equal(first.dir, path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "plugin-artifacts"))
  assert.equal(first.artifactSha256, pin.set.manifestSha256)
  assert.equal(fs.readFileSync(host(root, `public/_cognia/builtin-plugins/alpha/${CHUNK_DIGEST}.cjs`), "utf8"), CHUNK)
  assert.deepEqual(server.requests, ["/v1.0.0/cognia-plugin-artifacts-v1.0.0.tar.gz"])

  fs.rmSync(host(root, PLUGIN_ARTIFACT_SECTIONS.builtinIndex.host))
  const again = await stagePluginArtifacts({ root, env: {}, produce: noProduce, fetchRelease: offlineFetch, log: quietLog })
  assert.deepEqual(again.changed, ["builtinIndex"])
  assert.equal(server.requests.length, 1)
})

test("the fetch command downloads, verifies and prints the pinned set", async (t) => {
  // The real command in a copy of the build scripts: run as the main module,
  // it imports the staging module for its set reader, which must not import
  // it back and leave its top-level await unsettled. Inside the checkout's
  // .cache so the scripts' packages resolve from its node_modules.
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
  fs.mkdirSync(path.join(repo, ".cache"), { recursive: true })
  const root = fs.mkdtempSync(path.join(repo, ".cache", "fetch-command-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.cpSync(path.join(repo, "scripts/build"), path.join(root, "scripts/build"), { recursive: true })
  const server = await mirror(t)
  const pin = publish(server, writeSet(tempDir(t, "set-")), "v1.0.0")
  pinRelease(root, pin)
  const run = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(root, "scripts/build/fetch-plugin-artifacts.mjs"), ...args], {
        cwd: root,
        env: { ...process.env, ...server.env },
      })
      let output = ""
      let stderr = ""
      child.stdout.on("data", (chunk) => (output += chunk))
      child.stderr.on("data", (chunk) => (stderr += chunk))
      child.once("exit", (code) => resolve({ code, output: output + stderr, stdout: output }))
    })
  const dir = path.join(root, PLUGIN_RELEASE_CACHE, pin.archive.sha256, "plugin-artifacts")
  const done = (source) => `[plugin-artifacts] cognia-labs/cognia-plugins@v1.0.0 (${pin.archive.sha256.slice(0, 12)}) from ${source}: ${dir}\n`
  const downloaded = await run()
  assert.equal(downloaded.code, 0, downloaded.output)
  const [downloading, ...rest] = downloaded.output.split(/(?<=\n)/)
  assert.match(downloading, /^\[plugin-artifacts\] downloading cognia-labs\/cognia-plugins@v1\.0\.0 \(0\.0 MB\) from http:\/\/127\.0\.0\.1:\d+\n$/)
  assert.deepEqual(rest, [done("download")])
  const cached = await run()
  assert.deepEqual(cached, { code: 0, output: done("cache"), stdout: done("cache") })
  // For scripts: the directory alone on stdout.
  assert.deepEqual(await run("--print-dir"), { code: 0, output: `${dir}\n`, stdout: `${dir}\n` })
  assert.equal(server.requests.length, 1)
})

test("a cached-only build of a pin that is not in the cache downloads nothing and stages nothing", async (t) => {
  const root = tempDir(t, "host-cached-only-")
  const server = await mirror(t)
  pinRelease(root, publish(server, writeSet(tempDir(t, "set-")), "v1.0.0"))
  await assert.rejects(
    preparePinned(root, server, { cachedOnly: true }),
    /cognia-labs\/cognia-plugins@v1\.0\.0 is not in \.cache\/plugin-artifact-releases\/[a-f0-9]{64}; run `pnpm plugin:artifacts:fetch`/
  )
  assert.deepEqual(server.requests, [])
  for (const generated of ["public", "lib", "src-tauri", ".cache/plugin-artifact-access"])
    assert.equal(fs.existsSync(host(root, generated)), false, generated)

  // Once fetched, the same cached-only build stages it.
  ;(await preparePinned(root, server)).release()
  const lease = await preparePinned(root, server, { cachedOnly: true })
  lease.release()
  assert.equal(lease.source, "pinned")
  assert.equal(server.requests.length, 1)
})

test("plugin sources that differ from the pinned release's are reported, and the release is what is staged", async (t) => {
  const root = tempDir(t, "host-divergent-")
  execFileSync("git", ["init", "--quiet", root])
  fs.mkdirSync(path.join(root, "plugins/alpha"), { recursive: true })
  fs.writeFileSync(path.join(root, "plugins/alpha/plugin.json"), JSON.stringify(ALPHA))
  const tree = pluginSourceTreeSha256(path.join(root, "plugins"))
  const server = await mirror(t)
  pinRelease(root, publish(server, writeSet(tempDir(t, "set-"), {}, { source: { ...SOURCE, sourceTreeSha256: tree } }), "v1.0.0"))
  const messages = []
  await stagePluginArtifacts({ root, env: server.env, produce: noProduce, log: (message) => messages.push(message) })
  assert.deepEqual(messages.filter((message) => message.includes("plugins/")), [], "the frozen copy matches")

  fs.writeFileSync(path.join(root, "plugins/alpha/plugin.json"), JSON.stringify({ ...ALPHA, version: "9.9.9" }))
  const result = await stagePluginArtifacts({ root, env: server.env, produce: noProduce, log: (message) => messages.push(message) })
  assert.equal(result.source, "pinned")
  assert.match(
    messages.join("\n"),
    /plugins\/ differs from the sources of cognia-labs\/cognia-plugins@v1\.0\.0; this build uses the release, not those edits\. .*set COGNIA_PLUGIN_ARTIFACTS_SOURCE=1/
  )
})

test("comparing the plugin sources leaves this process's module loader alone", (t) => {
  const root = tempDir(t, "host-digest-")
  execFileSync("git", ["init", "--quiet", root])
  const plugins = path.join(root, "plugins")
  fs.mkdirSync(path.join(plugins, "alpha"), { recursive: true })
  fs.writeFileSync(path.join(plugins, "alpha/plugin.json"), JSON.stringify(ALPHA))
  // In a process of its own: this file loads the producer itself.
  const script = `import Module from "node:module"
const { isolatedPluginSourceTree } = await import(${JSON.stringify(new URL("./stage-plugin-artifacts.mjs", import.meta.url).href)})
const hooks = () => [Module._resolveFilename, Module._extensions[".ts"], Module._extensions[".js"]]
const before = hooks()
const tree = isolatedPluginSourceTree(${JSON.stringify(plugins)})
console.log(JSON.stringify({ tree, untouched: hooks().every((hook, index) => hook === before[index]) }))`
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })
  assert.deepEqual(JSON.parse(output), { tree: pluginSourceTreeSha256(plugins), untouched: true })
})

// The four regressions of docs/plans/2026-10-30-plugins-repository-extraction.md
// §9, through the pin: the catalog esbuild compiles in, the receipt and every
// chunk in the final layout must be the pinned set's.
for (const state of ["cold", "warm"])
  test(`${state} pinned A is replaced by pinned B before real compilation and final layout copy`, async (t) => {
    const root = tempDir(t, "pin-a-to-b-"),
      outDir = tempDir(t, "pin-layout-")
    const server = await mirror(t)
    const pinA = publish(server, writeSet(tempDir(t, "set-a-")), "v1.0.0")
    const b = writeSetB(tempDir(t, "set-b-"))
    const pinB = publish(server, b.dir, "v1.1.0")
    pinRelease(root, pinA)
    if (state === "warm") (await preparePinned(root, server)).release()
    else {
      // A checkout whose committed catalog is A's, with nothing staged yet.
      const catalog = host(root, PLUGIN_ARTIFACT_SECTIONS.builtinIndex.host)
      fs.mkdirSync(path.dirname(catalog), { recursive: true })
      fs.writeFileSync(catalog, SET_FILES["browser-builtin-assets.json"])
    }
    pinRelease(root, pinB)
    const lease = await preparePinned(root, server)
    try {
      assert.deepEqual(await compileAndCopy(root, outDir, lease.artifactSha256), shipsB(b, pinB))
    } finally {
      lease.release()
    }
  })

test("warm pinned A with a damaged pinned B keeps compiling, staging and copying A", async (t) => {
  const root = tempDir(t, "pin-damaged-b-"),
    outDir = tempDir(t, "pin-layout-")
  const server = await mirror(t)
  const pinA = publish(server, writeSet(tempDir(t, "set-a-")), "v1.0.0")
  const pinB = publish(server, writeSetB(tempDir(t, "set-b-")).dir, "v1.1.0")
  const damaged = Buffer.from(server.releases["v1.1.0"][pinB.archive.name])
  damaged[damaged.length - 1] ^= 0xff
  server.releases["v1.1.0"][pinB.archive.name] = damaged
  pinRelease(root, pinA)
  ;(await preparePinned(root, server)).release()
  pinRelease(root, pinB)
  await assert.rejects(preparePinned(root, server), /does not match the pinned SHA-256/)
  assert.deepEqual(await compileAndCopy(root, outDir, pinA.set.manifestSha256), shipsA(pinA))
  assert.equal(fs.existsSync(path.join(root, PLUGIN_RELEASE_CACHE, pinB.archive.sha256, "plugin-artifacts")), false)
  assert.ok(fs.existsSync(path.join(root, PLUGIN_RELEASE_CACHE, pinA.archive.sha256, "plugin-artifacts")))
})

test("after the cache is cleaned, pinning A again over staged B downloads and ships A", async (t) => {
  const root = tempDir(t, "pin-clean-"),
    outDir = tempDir(t, "pin-layout-")
  const server = await mirror(t)
  const pinA = publish(server, writeSet(tempDir(t, "set-a-")), "v1.0.0")
  const b = writeSetB(tempDir(t, "set-b-"))
  const pinB = publish(server, b.dir, "v1.1.0")
  pinRelease(root, pinA)
  ;(await preparePinned(root, server)).release()
  pinRelease(root, pinB)
  const leaseB = await preparePinned(root, server)
  try {
    assert.deepEqual(await compileAndCopy(root, outDir, leaseB.artifactSha256), shipsB(b, pinB))
  } finally {
    leaseB.release()
  }
  fs.rmSync(path.join(root, ".cache"), { recursive: true })
  pinRelease(root, pinA)
  const lease = await preparePinned(root, server)
  try {
    assert.deepEqual(await compileAndCopy(root, outDir, lease.artifactSha256), shipsA(pinA))
  } finally {
    lease.release()
  }
  assert.deepEqual(server.requests, [
    "/v1.0.0/cognia-plugin-artifacts-v1.0.0.tar.gz",
    "/v1.1.0/cognia-plugin-artifacts-v1.1.0.tar.gz",
    "/v1.0.0/cognia-plugin-artifacts-v1.0.0.tar.gz",
  ])
})

test("a set that is not the pinned release is labelled with its sources, and refused when the build requires the release", async (t) => {
  const root = tempDir(t, "host-unreleased-")
  const pinnedSet = writeSet(tempDir(t, "set-pinned-"))
  const { pin } = releaseOfSet(pinnedSet, { tag: "v1.0.0" })
  pinRelease(root, pin)
  const receipt = () => JSON.parse(fs.readFileSync(host(root, ".cache/plugin-artifact-access/receipt.json"), "utf8"))
  const messages = []
  const log = (message) => messages.push(message)

  // The pinned release given explicitly (a Docker context, a CI artifact) is that release.
  const pinned = await stagePluginArtifacts({ root, from: pinnedSet, env: { [PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV]: "1" }, log })
  assert.equal(pinned.releaseTag, "v1.0.0")
  assert.deepEqual(messages, [])
  assert.equal(receipt().release, "v1.0.0")
  assert.deepEqual(receipt().source, { repository: SOURCE.repository, revision: SOURCE.revision, sourceTreeSha256: SOURCE.sourceTreeSha256 })

  // Another set, built from other sources: labelled, staged, and recorded as unreleased.
  const tree = "a".repeat(64)
  const other = writeSet(tempDir(t, "set-other-"), SET_B_CHANGES, { source: { ...SOURCE, revision: "2".repeat(40), sourceTreeSha256: tree } })
  const staged = await stagePluginArtifacts({ root, from: other, env: {}, log })
  assert.equal(staged.releaseTag, null)
  assert.deepEqual(messages, [
    `unreleased plugin set: the set at ${fs.realpathSync(other)} is not the pinned release cognia-labs/cognia-plugins@v1.0.0: built from test/plugins@2222222222, source tree aaaaaaaaaaaa`,
  ])
  assert.equal(receipt().release, null)
  assert.equal(receipt().source.sourceTreeSha256, tree)

  // A release build refuses it before changing anything.
  await stagePluginArtifacts({ root, from: pinnedSet, env: {}, log })
  const before = snapshotHost(root)
  await assert.rejects(
    stagePluginArtifacts({ root, from: other, env: { [PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV]: "1" }, log }),
    /the set at .* is not the pinned release cognia-labs\/cognia-plugins@v1\.0\.0: built from test\/plugins@2222222222, source tree aaaaaaaaaaaa\. This build ships only the pinned release \(COGNIA_PLUGIN_ARTIFACTS_REQUIRE_RELEASE=1\)\./
  )
  assert.deepEqual(snapshotHost(root), before)
  assert.equal(receipt().release, "v1.0.0")
  // So does it refuse the source lane's set, unless that is byte for byte the
  // release, and any set when there is no pin to compare with.
  fs.mkdirSync(path.join(root, "plugins"))
  const required = { [PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV]: "1" }
  await assert.rejects(
    resolvePluginArtifactSet({ root, source: true, env: required, produce: async (options) => writeSet(options.outDir, {}, { source: { ...SOURCE, sourceTreeSha256: tree } }), log }),
    /the set produced from plugins\/ is not the pinned release .*This build ships only the pinned release/
  )
  const same = await resolvePluginArtifactSet({ root, source: true, env: required, produce: async (options) => writeSet(options.outDir), log })
  assert.equal(same.release, "v1.0.0")
  fs.rmSync(path.join(root, PLUGIN_RELEASE_PIN))
  await assert.rejects(
    resolvePluginArtifactSet({ root, from: pinnedSet, env: { [PLUGIN_ARTIFACTS_REQUIRE_RELEASE_ENV]: "1" }, log }),
    /is not a pinned release \(No plugin release pin: integrations\/cognia-plugins\.json does not exist\)/
  )
})

test("mobile aliases only byte-identical read-only assets to staged owners", async () => {
  const { filterHostBuiltinChunks } = await import("./stage-plugin-artifacts.mjs")
  const chunk = "dist/chunks/zip.cjs"
  const js = Buffer.from("module.exports = 1")
  const css = Buffer.from("a {color:red}")
  const svg = Buffer.from("<svg/>")
  const png = Buffer.from("icon")
  const digest = createHash("sha256").update(js).digest("hex")
  const entries = Object.fromEntries(
    ["blocked", "a", "b", "c"].map((id) => [
      id,
      {
        manifest: {
          id,
          icon: "assets/icon.png",
          styles: "dist/plugin.css",
          ...(id === "blocked"
            ? { runtimeCompatibility: { mobile: { availability: "blocked" } } }
            : {}),
        },
        asset: { entryHashes: { [chunk]: digest } },
      },
    ])
  )
  const index = Buffer.from(JSON.stringify({ entries }))
  const chunks = new Map()
  for (const id of Object.keys(entries)) {
    chunks.set(`${id}/resources/${chunk}`, id === "c" ? Buffer.from("module.exports = 2") : js)
    chunks.set(
      `${id}/resources/dist/plugin.css`,
      id === "c" ? Buffer.from("body {background:url(./bg.jpg)}") : css
    )
    chunks.set(`${id}/resources/assets/icon.png`, png)
    chunks.set(`${id}/resources/notes.bin`, png)
  }
  chunks.set("a/resources/icons/one.clone.svg", svg)
  chunks.set("a/resources/icons/two.clone.svg", svg)
  chunks.set("b/resources/icons/three.clone.svg", svg)
  const pluginIcons = new Map([
    ["a/assets/icon.png", png],
    ["b/assets/icon.png", Buffer.from("different")],
  ])
  const aliases = { icons: [], files: {} }
  const staged = filterHostBuiltinChunks(chunks, index, { mobile: true, pluginIcons, aliases })
  assert.equal(staged.has("blocked/resources/" + chunk), false)
  assert.equal(staged.has("a/resources/" + chunk), true)
  assert.equal(staged.has("b/resources/" + chunk), false)
  assert.equal(staged.has("c/resources/" + chunk), true)
  assert.equal(staged.has("a/resources/assets/icon.png"), false)
  assert.equal(staged.has("b/resources/assets/icon.png"), true)
  assert.equal(staged.has("c/resources/assets/icon.png"), true)
  assert.equal(staged.has("b/resources/notes.bin"), true)
  assert.equal(staged.has("b/resources/icons/three.clone.svg"), true)
  assert.deepEqual(aliases, {
    icons: ["a"],
    files: {
      ["b/resources/" + chunk]: "a/resources/" + chunk,
      "b/resources/dist/plugin.css": "a/resources/dist/plugin.css",
      "a/resources/icons/two.clone.svg": "a/resources/icons/one.clone.svg",
    },
  })
  for (const [logical, target] of Object.entries(aliases.files)) {
    assert.equal(staged.has(logical), false)
    assert.deepEqual(staged.get(target), chunks.get(logical))
  }
  assert.deepEqual(filterHostBuiltinChunks(chunks, index, { pluginIcons }), chunks)
})

test("mobile aliases reach the receipt and lease without altering the admitted catalog or desktop staging", async (t) => {
  const root = tempDir(t, "stage-mobile-icons-")
  const from = tempDir(t, "stage-mobile-input-")
  const index = JSON.parse(SET_FILES["browser-builtin-assets.json"])
  const manifest = { ...ALPHA, icon: "assets/icon.png" }
  index.entries.alpha.manifest = manifest
  writeSet(from, {
    "browser-builtin-assets.json": JSON.stringify(index),
    "builtin-plugins/alpha/resources/plugin.json": JSON.stringify(manifest),
    "builtin-plugins/alpha/resources/assets/icon.png": "png",
  })
  const direct = () => host(root, "public/_cognia/builtin-plugins/alpha/resources/assets/icon.png")
  const receipt = () =>
    JSON.parse(fs.readFileSync(host(root, ".cache/plugin-artifact-access/receipt.json")))
  const staged = await stagePluginArtifacts({ root, from, sections: WEB_SECTIONS, mobile: true })
  assert.equal(fs.existsSync(direct()), false)
  assert.equal(
    fs.readFileSync(host(root, "public/_cognia/plugin-icons/alpha/assets/icon.png"), "utf8"),
    "png"
  )
  assert.deepEqual(staged.mobileResources, { icons: ["alpha"], files: {} })
  assert.deepEqual(receipt().mobileResources, staged.mobileResources)
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(host(root, "lib/plugin/core/browser-builtin-assets.generated.json"))
    ),
    index
  )
  const desktop = await stagePluginArtifacts({ root, from })
  assert.equal(fs.readFileSync(direct(), "utf8"), "png")
  assert.equal(desktop.mobileResources, undefined)
  assert.equal(receipt().mobileResources, undefined)
})
