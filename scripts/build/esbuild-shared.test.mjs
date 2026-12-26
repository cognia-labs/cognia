import assert from "node:assert/strict"
import test from "node:test"
import path from "node:path"
import fs from "node:fs"
import os from "node:os"
import { pathToFileURL } from "node:url"

import {
  CLI_UNAVAILABLE_PACKAGES,
  cliEsbuildOptions,
  cliRuntimeDependencies,
  createCliEsbuildPlugins,
  loadEsbuild,
  remoteCliDependencies,
  undeclaredCliRuntimeDependencies,
} from "./esbuild-shared.mjs"

const root = path.resolve(import.meta.dirname, "../..")

test("Knip sees each package used by the shipped CLI, including lazy chunks", () => {
  const metafile = {
    outputs: {
      "cli.mjs": { imports: [
        { path: "node:fs", external: true },
        { path: "fs/promises", external: true },
        { path: "react/jsx-runtime", external: true },
        { path: "./chunk.mjs", external: false },
      ] },
      "chunk.mjs": { imports: [
        { path: "@scope/adapter/compat", external: true },
        { path: "@scope/adapter", external: true },
        { path: "react", external: true },
        { path: "bundled", external: false },
      ] },
    },
  }
  assert.deepEqual(cliRuntimeDependencies(metafile), ["@scope/adapter", "react"])
})

test("shipped CLI declares the legacy and current OpenCode SDK runtime imports", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8"))
  const metafile = { outputs: { "cli.mjs": { imports: [
    { path: "@opencode-ai/sdk/client", external: true },
    { path: "@opencode/client", external: true },
  ] } } }
  assert.deepEqual(undeclaredCliRuntimeDependencies(metafile, manifest), [])
})

test("CLI runtime checks require an own declaration for prototype-named packages", () => {
  const metafile = {
    outputs: { "cli.mjs": { imports: [{ path: "constructor", external: true }] } },
  }
  assert.deepEqual(undeclaredCliRuntimeDependencies(metafile, {}), ["constructor"])
  assert.deepEqual(
    undeclaredCliRuntimeDependencies(metafile, { dependencies: { constructor: "1.0.0" } }),
    []
  )
})

test("CLI runtime checks reject external packages supplied only by the build environment", () => {
  const metafile = { outputs: { "cli.mjs": { imports: [
    { path: "fake-indexeddb/auto", external: true },
    { path: "@scope/client/http", external: true },
    { path: "@scope/client", external: true },
    { path: "chalk", external: true },
    { path: "node:fs", external: true },
    { path: "fs/promises", external: true },
    { path: "./chunks/local.mjs", external: false },
  ] } } }
  assert.deepEqual(undeclaredCliRuntimeDependencies(metafile, {
    dependencies: { chalk: "6.0.1" },
    devDependencies: { "fake-indexeddb": "6.2.6", "@scope/client": "1.0.0" },
  }), ["@scope/client", "fake-indexeddb"])
})

test("CLI runtime checks accept production, peer and optional package contracts", () => {
  const metafile = { outputs: { "cli.mjs": { imports: [
    { path: "fake-indexeddb/auto", external: true },
    { path: "react/jsx-runtime", external: true },
    { path: "node-pty", external: true },
  ] } } }
  assert.deepEqual(undeclaredCliRuntimeDependencies(metafile, {
    dependencies: { "fake-indexeddb": "6.2.6" },
    peerDependencies: { react: "^19.0.0" },
    optionalDependencies: { "node-pty": "1.1.0" },
  }), [])
})

test("the option set is the shipped CLI configuration", () => {
  const options = cliEsbuildOptions({
    root,
    entry: "/x/entry.ts",
    outdir: "/x/out",
    entryNames: "cognia-agent",
  })
  assert.equal(options.format, "esm")
  assert.equal(options.platform, "node")
  assert.equal(options.splitting, true)
  assert.equal(options.packages, "external")
  assert.deepEqual(options.outExtension, { ".js": ".mjs" })
  assert.equal(options.banner.js, "#!/usr/bin/env node")
  assert.equal(options.tsconfig, path.join(root, "tsconfig.json"))
  assert.deepEqual(
    options.plugins.map((p) => p.name),
    createCliEsbuildPlugins(root).map((p) => p.name)
  )
})

test("the Ink bundle ignores CSS module assets in lazy renderer imports", async (t) => {
  const esbuild = await loadEsbuild()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-module-css-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const entry = path.join(dir, "entry.mjs")
  fs.writeFileSync(entry, 'export const load = () => import("./renderer.mjs")')
  fs.writeFileSync(path.join(dir, "renderer.mjs"), 'import "./renderer.module.css"')
  fs.writeFileSync(path.join(dir, "renderer.module.css"), '.image { background: url("/pets/probe.webp") }')
  const result = await esbuild.build({
    ...cliEsbuildOptions({ root, entry, outdir: path.join(dir, "out"), entryNames: "entry" }),
    write: false,
    logLevel: "silent",
  })
  assert.ok(result.outputFiles.every((file) => !file.path.endsWith(".css")))
})

test("the fixture variant drops the shebang and keeps every plugin", () => {
  const options = cliEsbuildOptions({
    root,
    entry: "/x/fixture.tsx",
    outdir: "/x/out",
    entryNames: "tui-app-fixture",
    banner: false,
  })
  assert.equal(options.banner, undefined)
  assert.deepEqual(
    options.plugins.map((plugin) => plugin.name),
    createCliEsbuildPlugins(root).map((plugin) => plugin.name)
  )
  assert.ok(options.plugins.some((p) => p.name === "stub-next-runtime"))
  assert.ok(options.plugins.some((p) => p.name === "stub-cli-unavailable-packages"))
  assert.ok(options.plugins.some((p) => p.name === "json-default-only-messages"))
  assert.ok(options.plugins.some((p) => p.name === "bundle-sheetjs"))
})

test("a package the CLI stubs is never one it declares", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8"))
  const declared = { ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies }
  assert.deepEqual(
    Object.keys(CLI_UNAVAILABLE_PACKAGES).filter((name) => Object.hasOwn(declared, name)),
    []
  )
})

test("unavailable packages leave no external import and fail only when loaded", async () => {
  const esbuild = await loadEsbuild()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-unavailable-"))
  try {
    const entry = path.join(dir, "entry.mjs")
    fs.writeFileSync(
      entry,
      [
        'export const loaded = true',
        'export const loadRenderer = () => import("pixi.js")',
        'export const loadEngine = () => import("untitled-pixi-live2d-engine/cubism")',
        'export const loadUpdater = () => import("@tauri-apps/plugin-updater")',
      ].join("\n")
    )
    const result = await esbuild.build({
      ...cliEsbuildOptions({ root, entry, outdir: path.join(dir, "out"), entryNames: "entry", banner: false }),
      metafile: true,
      logLevel: "silent",
    })
    const externals = Object.values(result.metafile.outputs).flatMap((output) =>
      output.imports.filter((entry) => entry.external).map((entry) => entry.path)
    )
    assert.deepEqual(externals, [])
    assert.deepEqual(undeclaredCliRuntimeDependencies(result.metafile, {}), [])

    const mod = await import(pathToFileURL(path.join(dir, "out", "entry.mjs")).href)
    assert.equal(mod.loaded, true)
    await assert.rejects(mod.loadRenderer(), /pixi\.js is not available in the CLI \(the pet's Live2D renderer/)
    await assert.rejects(mod.loadEngine(), /untitled-pixi-live2d-engine\/cubism is not available in the CLI/)
    await assert.rejects(mod.loadUpdater(), /@tauri-apps\/plugin-updater is not available in the CLI \(the desktop updater/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the shipped CLI installs from the registry alone", async () => {
  // npm 12 refuses a dependency that is a URL or a git repository by default.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8"))
  assert.deepEqual(remoteCliDependencies(manifest), [])
  assert.deepEqual(
    remoteCliDependencies({
      dependencies: { a: "^1.0.0", b: "catalog:", c: "https://example.com/c.tgz", d: "npm:e@1" },
      optionalDependencies: { f: "git+https://example.com/f.git", g: "owner/repo" },
    }),
    ["c", "f", "g"]
  )

  const esbuild = await loadEsbuild()
  const result = await esbuild.build({
    stdin: { contents: 'export const load = () => import("xlsx")', resolveDir: root },
    bundle: true, write: false, metafile: true, platform: "node", format: "esm",
    packages: "external", plugins: createCliEsbuildPlugins(root), logLevel: "silent",
  })
  assert.deepEqual(cliRuntimeDependencies(result.metafile), [])
})
