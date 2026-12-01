import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import JSZip from "jszip"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { buildFrontendPlugin, writeFrontendPackage } from "./build-frontend-plugins.mjs"

test("a long-lived builder refreshes helper metadata and runtime after owning source changes", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-helper-refresh-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const helper = "packages/github-bot-kit"
  const manifest = { id: "example", version: "1.0.0", type: "frontend", main: "src/index.ts" }
  const files = {
    "package.json": '{"type":"commonjs"}',
    [`${helper}/package.json`]: JSON.stringify({
      name: "@cognia/github-bot-kit",
      type: "module",
      exports: { ".": { import: "./dist/index.js", require: "./dist/index.cjs" } },
      scripts: { build: "node build.cjs" },
    }),
    [`${helper}/tsup.config.ts`]: "export default {}",
    [`${helper}/src/index.js`]: "export const value = 'A'",
    [`${helper}/build.cjs`]: `const fs=require('node:fs');const source=fs.readFileSync('src/index.js','utf8');fs.mkdirSync('dist',{recursive:true});for(const entry of ['index','testing']){fs.writeFileSync('dist/'+entry+'.js',source);fs.writeFileSync('dist/'+entry+'.cjs',source.replace('export const value =','exports.value ='));fs.writeFileSync('dist/'+entry+'.d.ts','export declare const value: string')}`,
    "plugins/example/plugin.json": JSON.stringify(manifest),
    "plugins/example/src/index.ts": `import {value} from '@cognia/github-bot-kit'; export const runtimeName=value;export default {manifest:{...${JSON.stringify(manifest)},name:value}}`,
    "check.mjs": `import assert from 'node:assert/strict';import fs from 'node:fs';import {buildFrontendPlugin} from ${JSON.stringify(new URL("./build-frontend-plugins.mjs", import.meta.url).href)};for(const value of ['A','B']){fs.writeFileSync('${helper}/src/index.js',"export const value = '"+value+"'");const result=await buildFrontendPlugin({root:process.cwd(),directory:'example'});const m={exports:{}};new Function('module','exports',result.files.get('dist/index.js').toString())(m,m.exports);assert.equal(result.manifest.name,value);assert.equal(m.exports.runtimeName,value)}`,
  }
  for (const [file, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await writeFile(path.join(root, file), bytes)
  }
  await mkdir(path.join(root, "node_modules/@cognia"), { recursive: true })
  await symlink(
    path.join(root, helper),
    path.join(root, "node_modules/@cognia/github-bot-kit"),
    "junction"
  )
  execFileSync(process.execPath, ["check.mjs"], { cwd: root, stdio: "pipe" })
})

test("declared release entries build from an explicit source map in a clean checkout", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-entry-map-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "dist/index.js",
    externalAgentAdapters: [{ id: "demo", entry: "dist/adapter.js", export: "create" }],
  }
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(pluginRoot, "build-entries.json"),
    JSON.stringify({ "dist/adapter.js": "src/adapter.ts" })
  )
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `export default {manifest:${JSON.stringify(manifest)}}`
  )
  await writeFile(path.join(pluginRoot, "src/adapter.ts"), "export const create = () => 42")
  const result = await buildFrontendPlugin({ root, directory: "example" })
  assert.equal(result.manifest.externalAgentAdapters[0].entry, "dist/adapter.js")
  const pluginModule = { exports: {} }
  new Function("module", "exports", result.files.get("dist/adapter.js").toString())(
    pluginModule,
    pluginModule.exports
  )
  assert.equal(pluginModule.exports.create(), 42)
  assert.ok(result.inputs.includes(path.join(pluginRoot, "build-entries.json")))
})

test("the ZIP owns responsive utility CSS and authored CSS in the same release stylesheet", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-release-styles-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    styles: "styles.css",
  }
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(path.join(pluginRoot, "styles.css"), ".authored { color: red }")
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `export const classes = "sm:px-2 focus-visible:underline animate-spin"; export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`
  )
  const result = await buildFrontendPlugin({ root, directory: "example" })
  const css = result.files.get(result.manifest.styles).toString()
  assert.match(css, /\.sm\\:px-2/)
  assert.match(css, /focus-visible/)
  assert.match(css, /@keyframes spin/)
  assert.ok(css.indexOf(".authored") > css.indexOf(".sm\\:px-2"))
  const zip = await JSZip.loadAsync(
    await readFile(await writeFrontendPackage(result, path.join(root, "out")))
  )
  assert.equal(await zip.file(result.manifest.styles).async("string"), css)
})

test("packages legacy runtime paths from plugin-owned resources without a Host public mirror", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "owned-plugin-resources-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    vscodeIconThemes: [{ id: "theme", path: "dist/icons.json" }],
  }
  for (const [file, content] of Object.entries({
    "plugin.json": JSON.stringify(manifest),
    "src/index.ts": `export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`,
    "resources/dist/icons.json": '{"iconDefinitions":{}}',
    "resources/assets/preview.png": "preview",
  })) {
    await mkdir(path.dirname(path.join(pluginRoot, file)), { recursive: true })
    await writeFile(path.join(pluginRoot, file), content)
  }
  const result = await buildFrontendPlugin({ root, directory: "example" })
  assert.equal(result.files.get("dist/icons.json").toString(), '{"iconDefinitions":{}}')
  assert.equal(result.files.get("assets/preview.png").toString(), "preview")
  assert.ok(!result.inputs.some((file) => file.includes("public/plugins")))
})

test("an explicit shipping allowlist excludes local vendor toolchains from both packages", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-shipping-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    bundle_include: ["vendor/source.mjs"],
  }
  for (const [file, content] of Object.entries({
    "plugin.json": JSON.stringify(manifest),
    "src/index.ts": `export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`,
    "vendor/source.mjs": "export const value = 42",
    "vendor/runtime/toolchain/bundle.tar": "LOCAL TOOLCHAIN MUST NOT SHIP",
    "vendor/runtime/render/helper": "LOCAL RENDER MUST NOT SHIP",
    "vendor/.venv/secret.txt": "LOCAL ENVIRONMENT MUST NOT SHIP",
  })) {
    await mkdir(path.dirname(path.join(pluginRoot, file)), { recursive: true })
    await writeFile(path.join(pluginRoot, file), content)
  }
  const result = await buildFrontendPlugin({ root, directory: "example" })
  assert.equal(result.files.get("vendor/source.mjs").toString(), "export const value = 42")
  assert.ok(![...result.files.keys()].some((file) => /toolchain|runtime\/render|\.venv/.test(file)))
  const archive = await JSZip.loadAsync(
    await readFile(await writeFrontendPackage(result, path.join(root, "out")))
  )
  assert.ok(archive.file("vendor/source.mjs"))
  assert.ok(
    !Object.keys(archive.files).some((file) => /toolchain|runtime\/render|\.venv/.test(file))
  )
})

test("packages keyed library entries as independent CJS bundles with transitive state", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "library-plugin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    library: { modules: { utils: { entry: "src/utils.cjs" } } },
  }
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`
  )
  await writeFile(path.join(pluginRoot, "src/state.cjs"), "let count=0; exports.next=()=>++count")
  await writeFile(
    path.join(pluginRoot, "src/utils.cjs"),
    "const {next}=require('./state.cjs'); module.exports = (ctx) => ({exports: { next, id: ctx.pluginId }})"
  )
  const result = await buildFrontendPlugin({ root, directory: "example" })
  const entry = result.manifest.library.modules.utils.entry
  assert.equal(entry, "dist/entries/src/utils.cjs")
  const evaluate = () => {
    const cjsModule = { exports: {} }
    new Function("module", "exports", result.files.get(entry).toString())(
      cjsModule,
      cjsModule.exports
    )
    return cjsModule.exports({ pluginId: "consumer" }).exports
  }
  const first = evaluate(),
    second = evaluate()
  assert.equal(first.next(), 1)
  assert.equal(first.next(), 2)
  assert.equal(second.next(), 1)
  const archive = await JSZip.loadAsync(
    await readFile(await writeFrontendPackage(result, path.join(root, "out")))
  )
  assert.ok(archive.file(entry))
  assert.ok(result.inputs.includes(path.join(pluginRoot, "src/state.cjs")))
  manifest.library.modules.utils.entry = "../outside.cjs"
  await assert.rejects(
    buildFrontendPlugin({ root, directory: "example", moduleManifest: manifest }),
    /Unsafe plugin path/
  )
})

test("a misspelled plugin selection fails instead of reporting an empty successful build", () => {
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL("./build-frontend-plugins.mjs", import.meta.url)),
          "missing-plugin-test-selection",
        ],
        { stdio: "pipe" }
      ),
    /Unknown frontend plugins: missing-plugin-test-selection/
  )
})

test("packages a source entry, named contribution and assets without modifying source", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "standalone-plugin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  await mkdir(path.join(pluginRoot, "assets"))
  const manifest = {
    id: "example",
    name: "Example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    styles: "styles.css",
    icon: "assets/icon.svg",
    capabilities: ["tools"],
  }
  const source = `export const widget = () => 42; export default { manifest: ${JSON.stringify({ ...manifest, extensions: [{ entry: "src/index.ts", export: "widget", point: "chat.input.effort" }] })}, activate() {} }`
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(path.join(pluginRoot, "src/index.ts"), source)
  await writeFile(path.join(pluginRoot, "styles.css"), ".widget { color: red }")
  await writeFile(path.join(pluginRoot, "assets/icon.svg"), "<svg/>")
  const result = await buildFrontendPlugin({ root, directory: "example" })
  assert.equal(await readFile(path.join(pluginRoot, "src/index.ts"), "utf8"), source)
  assert.equal(result.manifest.main, "dist/index.js")
  assert.equal(result.manifest.extensions[0].entry, "dist/index.js")
  assert.equal(result.files.get("styles.css").toString(), ".widget { color: red }")
  assert.equal(result.files.get("assets/icon.svg").toString(), "<svg/>")
  const pluginModule = { exports: {} }
  new Function("module", "exports", result.files.get("dist/index.js").toString())(
    pluginModule,
    pluginModule.exports
  )
  assert.equal(pluginModule.exports.widget(), 42)
  assert.deepEqual(pluginModule.exports.default.manifest, result.manifest)
})

test("rejects escaping resource paths before producing a package", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "standalone-plugin-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    styles: "../secret.css",
  }
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`
  )
  await assert.rejects(buildFrontendPlugin({ root, directory: "example" }), /Unsafe plugin path/)
})

test("links imported CSS and combines it with authored styles in the release manifest", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "standalone-css-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    styles: "styles.css",
  }
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `import "./entry.css"; export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`
  )
  await writeFile(path.join(pluginRoot, "src/entry.css"), ".imported { color: blue }")
  await writeFile(path.join(pluginRoot, "styles.css"), ".authored { color: red }")
  const result = await buildFrontendPlugin({ root, directory: "example", moduleManifest: manifest })
  const styles = result.files.get(result.manifest.styles).toString()
  assert.match(styles, /\.imported/)
  assert.match(styles, /\.authored/)
  const pluginModule = { exports: {} }
  new Function("module", "exports", result.files.get(result.manifest.main).toString())(
    pluginModule,
    pluginModule.exports
  )
  assert.equal(pluginModule.exports.default.manifest.styles, result.manifest.styles)
})

test("publishes executable resources and removes stale files when replacing a generated directory", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "standalone-publish-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const result = {
    manifest: { id: "example", version: "1.0.0" },
    files: new Map([
      ["bin/server.mjs", Buffer.from("#!/usr/bin/env node\n")],
      ["obsolete.txt", Buffer.from("old")],
    ]),
    fileModes: new Map([["bin/server.mjs", 0o755]]),
  }
  await writeFrontendPackage(result, root)
  result.files.delete("obsolete.txt")
  const archivePath = await writeFrontendPackage(result, root)
  await assert.rejects(stat(path.join(root, "example/obsolete.txt")), { code: "ENOENT" })
  const archive = await JSZip.loadAsync(await readFile(archivePath))
  assert.equal(Number(archive.file("bin/server.mjs").unixPermissions) & 0o777, 0o755)
  if (process.platform !== "win32")
    assert.equal((await stat(path.join(root, "example/bin/server.mjs"))).mode & 0o777, 0o755)
  await assert.rejects(
    writeFrontendPackage({ ...result, manifest: { id: "../outside", version: "1.0.0" } }, root),
    /Invalid plugin id/
  )
})

test("node runtime shipping inputs are bounded and cannot smuggle installed assets", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-node-runtime-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/example")
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  await mkdir(path.join(pluginRoot, "runtime/node_modules"), { recursive: true })
  const manifest = {
    id: "example",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
    bundle_include: ["runtime"],
    nodeRuntime: { directory: "runtime", entry: "probe.mjs" },
  }
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `export default {manifest:${JSON.stringify(manifest)},activate(){}}`
  )
  for (const [name, text] of Object.entries({
    "package.json": '{"private":true,"dependencies":{"@deepseek-ai/libreoffice-kit":"0.1.5"}}',
    "pnpm-lock.yaml": 'lockfileVersion: "9.0"',
    "pnpm-workspace.yaml": "packages: []",
    "probe.mjs": 'console.log("ready")',
    "node_modules/engine.wasm": "DO NOT SHIP",
    "random-engine.bin": "DO NOT SHIP",
  }))
    await writeFile(path.join(pluginRoot, "runtime", name), text)
  const built = await buildFrontendPlugin({ root, directory: "example" })
  assert.deepEqual([...built.files.keys()].filter((name) => name.startsWith("runtime/")).sort(), [
    "runtime/package.json",
    "runtime/pnpm-lock.yaml",
    "runtime/pnpm-workspace.yaml",
    "runtime/probe.mjs",
  ])
  assert.ok(!built.files.get("dist/index.js").toString().includes("DO NOT SHIP"))
  assert.ok(built.inputs.includes(path.join(pluginRoot, "runtime/pnpm-lock.yaml")))
  await writeFile(path.join(pluginRoot, "runtime/probe.mjs"), "x".repeat(1024 * 1024))
  await assert.rejects(
    buildFrontendPlugin({ root, directory: "example" }),
    /nodeRuntime sources exceed/
  )
})

test("node runtime source collection rejects traversal and symlinked files or directories", async (t) => {
  const { collectNodeRuntimeSources } = await import("./build-frontend-plugins.mjs")
  const { symlink } = await import("node:fs/promises")
  const root = await mkdtemp(path.join(tmpdir(), "plugin-node-runtime-paths-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, "runtime"))
  for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "probe.mjs"])
    await writeFile(path.join(root, "runtime", name), "safe")
  for (const declaration of [
    { directory: "../outside", entry: "probe.mjs" },
    { directory: "runtime", entry: "../probe.mjs" },
    { directory: "runtime", entry: "node_modules/probe.mjs" },
    { directory: "runtime", entry: "probe.ts" },
  ])
    await assert.rejects(collectNodeRuntimeSources(root, declaration), /Unsafe|JavaScript/)
  await rm(path.join(root, "runtime/probe.mjs"))
  await symlink(path.join(root, "runtime/package.json"), path.join(root, "runtime/probe.mjs"))
  await assert.rejects(
    collectNodeRuntimeSources(root, { directory: "runtime", entry: "probe.mjs" }),
    /symlink/
  )
  await symlink(path.join(root, "runtime"), path.join(root, "linked-runtime"))
  await assert.rejects(
    collectNodeRuntimeSources(root, { directory: "linked-runtime", entry: "probe.mjs" }),
    /symlink/
  )
})

// esbuild reports symlink-resolved importers (`/private/var/...` for macOS's
// `/var/...` temp root); comparing them with the unresolved plugin root split
// out no chunk at all, so lazy imports were bundled into the main entry.
test("splits dynamic imports when the repository root is reached through a symlink", async (t) => {
  const real = await mkdtemp(path.join(tmpdir(), "standalone-lazy-real-"))
  const linkParent = await mkdtemp(path.join(tmpdir(), "standalone-lazy-link-"))
  t.after(() =>
    Promise.all([real, linkParent].map((dir) => rm(dir, { recursive: true, force: true })))
  )
  const root = path.join(linkParent, "repo")
  await symlink(real, root)
  const pluginRoot = path.join(root, "plugins/lazy-linked")
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  const manifest = { id: "lazy-linked", version: "1.0.0", type: "frontend", main: "src/index.ts" }
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(pluginRoot, "src/heavy.ts"),
    `export const run = () => "LINKED_LAZY_PAYLOAD"`
  )
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `export async function invoke() { return (await import("./heavy")).run() }
export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`
  )
  const linked = await buildFrontendPlugin({
    root,
    directory: "lazy-linked",
    moduleManifest: manifest,
  })
  const direct = await buildFrontendPlugin({
    root: real,
    directory: "lazy-linked",
    moduleManifest: manifest,
  })
  const chunks = (result) =>
    [...result.files.keys()].filter((name) => name.startsWith("dist/chunks/"))
  assert.equal(chunks(linked).length, 1)
  assert.ok(!linked.files.get("dist/index.js").toString("utf8").includes("LINKED_LAZY_PAYLOAD"))
  // The chunk name hashes the module's repository-relative path, so the same
  // source builds the same chunk however its root was reached.
  assert.deepEqual(chunks(linked), chunks(direct))
})

test("splits plugin-authored dynamic imports into dedicated dist/chunks/*.cjs bundles", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "standalone-lazy-chunks-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const pluginRoot = path.join(root, "plugins/lazy-demo")
  await mkdir(path.join(pluginRoot, "src"), { recursive: true })
  const manifest = {
    id: "lazy-demo",
    version: "1.0.0",
    type: "frontend",
    main: "src/index.ts",
  }
  await writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(pluginRoot, "src/heavy.ts"),
    `export const HEAVY_SENTINEL = "ONLY_IN_LAZY_CHUNK_PAYLOAD"; export function run() { return HEAVY_SENTINEL }`
  )
  await writeFile(
    path.join(pluginRoot, "src/index.ts"),
    `export async function invoke() { const m = await import("./heavy"); return m.run() }
export default { manifest: ${JSON.stringify(manifest)}, activate() {} }`
  )
  const result = await buildFrontendPlugin({
    root,
    directory: "lazy-demo",
    moduleManifest: manifest,
  })
  const mainCode = result.files.get("dist/index.js").toString("utf8")
  const chunkEntries = [...result.files.entries()].filter(([name]) =>
    name.startsWith("dist/chunks/")
  )
  assert.equal(chunkEntries.length, 1)
  const [chunkPath, chunkBytes] = chunkEntries[0]
  assert.match(chunkPath, /^dist\/chunks\/heavy\.[0-9a-f]{10}\.cjs$/)
  assert.ok(
    !mainCode.includes("ONLY_IN_LAZY_CHUNK_PAYLOAD"),
    "heavy payload must not be inlined in main"
  )
  assert.ok(
    mainCode.includes(`require.__cogniaImportChunk("${chunkPath}")`),
    "main must load split chunk via require.__cogniaImportChunk"
  )
  assert.ok(chunkBytes.toString("utf8").includes("ONLY_IN_LAZY_CHUNK_PAYLOAD"))
  assert.ok(
    !result.sharedModules.some((spec) => spec.startsWith("__cognia_chunk__:")),
    "lazy chunk sentinel must not leak into sharedModules"
  )
})
