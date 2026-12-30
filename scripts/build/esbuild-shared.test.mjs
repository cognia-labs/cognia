import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import path from "node:path"
import fs from "node:fs"
import os from "node:os"
import { pathToFileURL } from "node:url"

import {
  CLI_SCREEN_ONLY_COMPONENTS,
  CLI_UNAVAILABLE_PACKAGES,
  cliEsbuildOptions,
  cliRuntimeDependencies,
  createCliEsbuildPlugins,
  loadEsbuild,
  selfContainedCliEsbuildOptions,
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

test("every terminal package the app installs is one the CLI stubs", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  const installed = Object.keys(manifest.dependencies).filter((name) => name.startsWith("@xterm/"))
  assert.ok(installed.length > 0)
  assert.deepEqual(installed.filter((name) => !Object.hasOwn(CLI_UNAVAILABLE_PACKAGES, name)), [])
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
        'export const loadTerminal = () => import("@xterm/addon-webgl")',
        'export const loadScene = () => import("./scene.mjs")',
      ].join("\n")
    )
    fs.writeFileSync(
      path.join(dir, "scene.mjs"),
      'import { Canvas } from "@react-three/fiber"\nexport const scene = () => Canvas'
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
    await assert.rejects(mod.loadTerminal(), /@xterm\/addon-webgl is not available in the CLI \(the terminal panel/)
    await assert.rejects(mod.loadScene(), /@react-three\/fiber is not available in the CLI \(a 3D scene/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the compiled Bun CLI uses the same list", () => {
  // Bun's plugins do not come from createCliEsbuildPlugins, so the executable
  // once carried every package the published CLI leaves out.
  const source = fs.readFileSync(path.join(root, "scripts/build/build-cli-bun.mjs"), "utf8")
  const plugins = source.match(/\n  plugins: \[([^\]]*)\]/)[1]
  assert.match(plugins, /\bstubUnavailablePackagesPlugin\b/)
  assert.match(plugins, /\bstubScreenOnlyComponentsPlugin,[^\]]*createTsconfigPathsPlugin/)
})

test("UI that host code only draws is left out, and says so if it is ever loaded", async () => {
  for (const component of CLI_SCREEN_ONLY_COMPONENTS)
    assert.ok(fs.existsSync(path.join(root, "components", `${component}.tsx`)), component)

  const esbuild = await loadEsbuild()
  const build = (contents) =>
    esbuild.build({
      stdin: { contents, resolveDir: root, loader: "ts" },
      bundle: true, write: false, metafile: true, platform: "node", format: "esm",
      tsconfig: path.join(root, "tsconfig.json"),
      packages: "external", plugins: createCliEsbuildPlugins(root), logLevel: "silent",
    })
  const drawn = await build(
    'export const draw = () => import("@/components/plugins/plugin-context-panel-webview")'
  )
  assert.deepEqual(Object.keys(drawn.metafile.inputs).sort(), [
    "<stdin>",
    "cli-screen-only:@/components/plugins/plugin-context-panel-webview",
  ])
  const code = drawn.outputFiles[0].text
  const { draw } = await import(`data:text/javascript,${encodeURIComponent(code)}`)
  await assert.rejects(draw(), /plugin-context-panel-webview is not available in the CLI/)

  // The CLI runs what it imports statically, wherever that lives.
  const used = await build('export { default } from "@/components/file-viewer/html-viewer"')
  assert.ok(Object.keys(used.metafile.inputs).includes("components/file-viewer/html-viewer.tsx"))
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

test("the self-contained bundle runs where no package is installed, each one initialised", async (t) => {
  const esbuild = await loadEsbuild()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-self-contained-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  // `core` gets an initialiser because `store.mjs` is require()d, and `barrel`
  // is dropped as free of side effects: next-intl over use-intl, in small.
  const pkg = (name) => JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js", sideEffects: false })
  write("app/node_modules/core/package.json", pkg("core"))
  write("app/node_modules/core/index.js", 'const table = { greeting: "hello" }\nexport const greet = () => table.greeting')
  write("app/node_modules/barrel/package.json", pkg("barrel"))
  write("app/node_modules/barrel/index.js", 'export * from "core"')
  write("app/node_modules/native-addon/package.json", pkg("native-addon"))
  write("app/node_modules/native-addon/index.js", "export default 1")
  write("app/store.mjs", 'import { greet } from "core"\nexport const read = () => greet()')
  write("app/lazy.cjs", 'exports.load = () => require("./store.mjs")')
  write("app/chat.mjs", 'import { greet } from "barrel"\nexport const chat = () => greet()')
  write(
    "app/entry.mjs",
    [
      'export { load } from "./lazy.cjs"',
      'export const addon = () => import("native-addon")',
      'console.log((await import("./chat.mjs")).chat())',
    ].join("\n")
  )

  const result = await esbuild.build({
    ...selfContainedCliEsbuildOptions({
      root,
      entry: path.join(dir, "app/entry.mjs"),
      outdir: path.join(dir, "installed"),
      entryNames: "entry",
      external: ["native-addon"],
    }),
    metafile: true,
    logLevel: "silent",
  })

  const outside = Object.values(result.metafile.outputs).flatMap((output) =>
    output.imports.filter((entry) => entry.external).map((entry) => entry.path)
  )
  assert.deepEqual(outside.filter((name) => !name.startsWith("node:")), ["native-addon"])
  const run = spawnSync(process.execPath, [path.join(dir, "installed/entry.mjs")], { encoding: "utf8" })
  assert.equal(run.stderr, "")
  assert.equal(run.stdout, "hello\n")
})
