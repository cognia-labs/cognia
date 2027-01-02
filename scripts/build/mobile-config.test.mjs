import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import vm from "node:vm"
import ts from "typescript"
import { frontendAssets } from "./prepare-frontend.mjs"
import devPageSsrLoader from "./dev-page-ssr-loader.mjs"

const configUrl = new URL("../../next.config.ts",import.meta.url)
const require = createRequire(configUrl)

test("production type checking preserves the root workspace and generated-output exclusions", () => {
  const readConfig = (file) => {
    const result = ts.readConfigFile(file, ts.sys.readFile)
    assert.equal(result.error, undefined)
    return result.config
  }
  const root = readConfig("tsconfig.json")
  const build = readConfig("tsconfig.build.json")
  // `exclude` replaces the inherited array. Dropping a root exclusion pulls
  // other apps and bundled TypeScript into the mobile production program.
  assert.ok(root.exclude.includes("out-profile"))
  for (const excluded of root.exclude) {
    assert.ok(build.exclude.includes(excluded), `Build config must exclude ${excluded}`)
  }
})

function config(env, observeSerwist = () => {}) {
  const source = readFileSync(configUrl, "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText
  const exports = {}
  let loadedRspack = false
  function loadPlugin(name) {
    assert.equal(name, "next-rspack")
    loadedRspack = true
    return (value) => ({ ...value, rspackSelected: true })
  }
  loadPlugin.resolve = require.resolve
  vm.runInNewContext(compiled, {
    exports,
    require: (name) => {
      if (name === "node:module") return { createRequire: () => loadPlugin }
      if (name === "next-rspack") return loadPlugin(name)
      if (name === "next-intl/plugin") return () => (value) => ({
        ...value,
        intlSawRspack: value.rspackSelected === true,
        loadedRspack,
      })
      if (name === "@serwist/next")
        return (options) => {
          observeSerwist(options)
          return (value) => value
        }
      return require(name)
    },
    process: { env: { NEXT_PUBLIC_GIT_COMMIT: "test", ...env }, cwd: () => process.cwd() },
    __dirname: process.cwd(),
  })
  return exports.default
}

test("local E2E static generation has the same single-worker limit as CI", () => {
  const prod = { NODE_ENV: "production" }
  for (const flags of [{ CI: "true" }, { NEXT_PUBLIC_E2E: "1" }]) {
    const { experimental } = config({ ...prod, ...flags })
    assert.equal(experimental.cpus, 1)
    assert.equal(experimental.staticGenerationMaxConcurrency, 1)
  }
  assert.equal(config(prod).experimental.cpus, undefined)
  assert.equal(config({ NODE_ENV: "development", NEXT_PUBLIC_E2E: "1" }).experimental.cpus, undefined)
})

test("automated dev windows leave the Settings button clear of the Next.js indicator", () => {
  const dev = { NODE_ENV: "development" }
  assert.equal(config({ ...dev, NEXT_PUBLIC_E2E: "1" }).devIndicators, false)
  assert.equal(config({ ...dev, COGNIA_AGENT_DEBUG_SANDBOX: "/isolated" }).devIndicators, false)
  assert.equal(config(dev).devIndicators, undefined)
  assert.equal(config({ ...dev, TAURI_ENV_PLATFORM: "darwin" }).devIndicators, undefined)
  assert.equal(config({ NODE_ENV: "production", NEXT_PUBLIC_E2E: "1" }).devIndicators, undefined)
})

test("mobile dev uses isolated output and same-origin assets for both bundlers", () => {
  const mobile = config({
    NODE_ENV: "development",
    NEXT_PUBLIC_PLATFORM: "mobile",
    COGNIA_NEXT_DIST_DIR: ".next-mobile-dev",
    TAURI_DEV_HOST: "10.0.0.1",
  })
  assert.equal(mobile.distDir, ".next-mobile-dev")
  assert.equal(mobile.assetPrefix, undefined)
  assert.equal(mobile.output, undefined)
  assert.deepEqual(Array.from(mobile.turbopack.resolveExtensions), [
    ".mobile.tsx",
    ".mobile.ts",
    ".mdx",
    ".tsx",
    ".ts",
    ".jsx",
    ".js",
    ".mjs",
    ".json",
  ])
  const webpack = mobile.webpack(
    { resolve: { extensions: [".tsx", ".js"] }, plugins: [] },
    { isServer: true }
  )
  assert.deepEqual(Array.from(webpack.resolve.extensions), [
    ".mobile.tsx",
    ".mobile.ts",
    ".tsx",
    ".js",
  ])
})

test("web/desktop defaults and mobile static export are preserved", () => {
  const desktop = config({ NODE_ENV: "development", TAURI_DEV_HOST: "10.0.0.1" })
  assert.equal(desktop.distDir, ".next")
  assert.equal(desktop.assetPrefix, "http://10.0.0.1:3000")
  assert.equal(desktop.turbopack.resolveExtensions, undefined)
  assert.equal(config({ NODE_ENV: "production", NEXT_PUBLIC_PLATFORM: "mobile" }).output, "export")
  assert.throws(
    () => config({ NODE_ENV: "production", COGNIA_NEXT_DIST_DIR: ".next-mobile-dev" }),
    /COGNIA_NEXT_DIST_DIR/
  )
})

test("output directory override cannot escape or overwrite project sources", () => {
  for (const value of ["../out", "/tmp/build", "app", "", ".", ".next/../../app", "C:\\build"]) {
    assert.throws(() => config({ COGNIA_NEXT_DIST_DIR: value }), /COGNIA_NEXT_DIST_DIR/)
  }
})

test("mobile production disables the service worker before export pruning", () => {
  let serwist
  config({ NODE_ENV: "production", NEXT_PUBLIC_PLATFORM: "mobile" }, (options) => {
    serwist = options
  })
  assert.equal(serwist.disable, true)
})

test("shared web/desktop export defers service-worker registration and online reload to the web runtime", () => {
  let serwist
  config({ NODE_ENV: "production" }, (options) => {
    serwist = options
  })
  assert.equal(serwist.disable, false, "the web PWA still receives its worker")
  assert.equal(serwist.register, false, "Tauri must not auto-register a network worker")
  assert.equal(serwist.reloadOnOnline, false, "native windows must not reload on connectivity changes")
})

test("bundle analysis is opt-in and preserves the mobile webpack configuration", () => {
  for (const analyze of [undefined, "true"]) {
    const next = config({
      NODE_ENV: "production",
      NEXT_PUBLIC_PLATFORM: "mobile",
      ANALYZE: analyze,
    })
    const webpack = next.webpack(
      { resolve: { extensions: [".tsx", ".js"] }, plugins: [] },
      { isServer: true, nextRuntime: "nodejs" }
    )
    assert.equal(webpack.resolve.extensions[0], ".mobile.tsx")
    assert.equal(webpack.plugins.length, analyze === "true" ? 1 : 0)
    if (analyze === "true") {
      assert.equal(webpack.plugins[0].opts.analyzerMode, "static")
      assert.equal(webpack.plugins[0].opts.openAnalyzer, false)
    }
  }
})

test("development avoids unsafe lazy compilation across native windows", () => {
  for (const platform of [undefined, "mobile"]) {
    const next = config({ NODE_ENV: "development", NEXT_PUBLIC_PLATFORM: platform })
    assert.notEqual(next.experimental.turbopackLazyDynamicImports, true)
    assert.notEqual(next.experimental.turbopackLazyDynamicImportsSSR, true)
  }
})

test("local desktop debug compiles optional imports on demand with the main web profile", () => {
  const dev = {
    NODE_ENV: "development",
    COGNIA_DEV_BUNDLER: "rspack",
    TAURI_ENV_PLATFORM: "darwin",
  }
  for (const extra of [{}, { COGNIA_AGENT_DEBUG: "1", COGNIA_DISABLE_WEBPACK_CACHE: "1" }]) {
    const next = config({ ...dev, ...extra })
    assert.equal(typeof next.rewrites, "function")
    assert.equal(next.env.NEXT_PUBLIC_COGNIA_LAZY_COMPILATION, "1")
    const client = next.webpack(
      {
        module: { rules: [] },
        optimization: {},
        output: { filename: "static/chunks/[name].js", chunkFilename: "static/chunks/[name].js" },
        resolve: {},
        plugins: [],
      },
      { dev: true, isServer: false, webpack: { NormalModuleReplacementPlugin: class {} } }
    )
    assert.equal(client.lazyCompilation.entries, false)
    assert.ok(client.lazyCompilation.test.test("/repo/components/workflow/editor/editor.tsx"))
    const { importHelpers } = client.optimization.splitChunks.cacheGroups
    assert.equal(client.optimization.splitChunks.chunks, "async")
    assert.ok(importHelpers.test.test("/repo/scripts/build/dev-import-loader.mjs"))
    assert.ok(importHelpers.test.test("C:\\repo\\scripts\\build\\dev-import-loader.mjs"))
    assert.equal(importHelpers.test.test("/repo/lib/chat/models.ts"), false)
    assert.equal(importHelpers.name, "dev-import-helpers")
    assert.equal(importHelpers.enforce, true)
    // A window opened before the new route exists only knows its numeric chunk IDs.
    assert.equal(client.output.filename, "static/chunks/[name].js")
    assert.equal(client.output.chunkFilename, "static/chunks/[id].js")
  }
})

test("desktop Rspack replaces the actual stylesheet link on hot updates", () => {
  const { CssExtractRspackPlugin } = require("next-rspack/rspack-core")
  const { devWebviewCss } = require("./scripts/build/dev-async-chunks.mjs")
  for (const [env, desktop] of [
    [{}, false],
    [{ TAURI_ENV_PLATFORM: "darwin" }, true],
    [{ TAURI_ENV_PLATFORM: "darwin", TAURI_DEV_HOST: "10.0.0.1" }, false],
  ]) {
    const next = config({
      NODE_ENV: "development",
      COGNIA_DEV_BUNDLER: "rspack",
      ...env,
    })
    const insert = () => {}
    const css = new CssExtractRspackPlugin({ insert, filename: "static/css/[name].css" })
    const output = {
      filename: "static/chunks/fallback/[name].js",
      chunkFilename: "static/chunks/fallback/[name].js",
    }
    const { plugins } = next.webpack(
      { module: { rules: [] }, optimization: {}, output, resolve: {}, plugins: [css] },
      { dev: true, isServer: false, webpack: { NormalModuleReplacementPlugin: class {} } }
    )
    assert.equal(plugins.includes(devWebviewCss), desktop)
    assert.equal(css.options.insert, desktop ? undefined : insert)
    assert.equal(css.options.filename, "static/css/[name].css")
    assert.equal(output.chunkFilename, "static/chunks/fallback/[name].js")
  }
})

test("every Rspack dev client requests async chunks by ID", () => {
  // An open page knows a newly compiled route only by its chunk IDs.
  for (const env of [
    {},
    { NEXT_PUBLIC_E2E: "1" },
    { TAURI_ENV_PLATFORM: "darwin" },
    { TAURI_ENV_PLATFORM: "darwin", TAURI_DEV_HOST: "10.0.0.1" },
  ]) {
    const next = config({ NODE_ENV: "development", COGNIA_DEV_BUNDLER: "rspack", ...env })
    const output = {
      filename: "static/chunks/[name].js",
      chunkFilename: "static/chunks/[name].js",
    }
    next.webpack(
      { module: { rules: [] }, optimization: {}, output, resolve: {}, plugins: [] },
      { dev: true, isServer: false, webpack: { NormalModuleReplacementPlugin: class {} } }
    )
    assert.equal(output.filename, "static/chunks/[name].js")
    assert.equal(output.chunkFilename, "static/chunks/[id].js")
  }
})

test("every Rspack dev compiler retires its previous build", () => {
  const { devRetiredBuild } = require("./scripts/build/dev-async-chunks.mjs")
  const plugins = (env, isServer) =>
    config({ NODE_ENV: "development", ...env }).webpack(
      { module: { rules: [] }, optimization: {}, output: {}, resolve: {}, plugins: [] },
      { dev: true, isServer, webpack: { NormalModuleReplacementPlugin: class {} } }
    ).plugins
  for (const isServer of [false, true]) {
    assert.ok(plugins({ COGNIA_DEV_BUNDLER: "rspack" }, isServer).includes(devRetiredBuild))
    assert.ok(!plugins({ COGNIA_DEV_BUNDLER: "webpack" }, isServer).includes(devRetiredBuild))
  }
})

test("desktop CSS hot updates keep a loaded sheet active through the swap", async (t) => {
  const rspack = require("next-rspack/rspack-core")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-webview-css-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "index.js"), "globalThis.runtime = __webpack_require__")
  const next = config({
    NODE_ENV: "development",
    COGNIA_DEV_BUNDLER: "rspack",
    TAURI_ENV_PLATFORM: "darwin",
    NEXT_PUBLIC_COGNIA_BOOT_PROFILE: "eager",
  })
  const { plugins } = next.webpack(
    {
      module: { rules: [] },
      optimization: {},
      output: {},
      resolve: {},
      plugins: [new rspack.CssExtractRspackPlugin({ filename: "[name].css" })],
    },
    { dev: true, isServer: false, webpack: rspack }
  )
  await new Promise((resolve, reject) => {
    rspack(
      {
        context: root,
        entry: "./index.js",
        mode: "development",
        devtool: false,
        output: { path: root, publicPath: "/" },
        plugins: [new rspack.HotModuleReplacementPlugin(), ...plugins],
      },
      (error, stats) => {
        if (error || stats.hasErrors()) reject(error ?? Error(stats.toString()))
        else resolve()
      }
    )
  })

  // Run the installed compiler's HMR handler. Changing link attributes
  // after loading can invalidate the sheet in WKWebView until a second load.
  const links = []
  const parentNode = {
    insertBefore: (link, next) => links.splice(next ? links.indexOf(next) : links.length, 0, link),
    removeChild(link) {
      assert.ok(links.includes(link))
      links.splice(links.indexOf(link), 1)
      link.parentNode = null
    },
  }
  const document = {
    createElement: () => ({
      parentNode,
      dataset: {},
      getAttribute(key) {
        return this[key]
      },
      get nextSibling() {
        return links[links.indexOf(this) + 1]
      },
    }),
    getElementsByTagName: (name) => (name === "link" ? links : []),
  }
  // CSS and script loaders share the same Promise constructor in a WebView.
  const context = { document, self: {}, Promise, queueMicrotask }
  vm.runInNewContext(readFileSync(join(root, "main.js"), "utf8"), context)
  const previous = { rel: "stylesheet", parentNode, getAttribute: () => "/app/layout.css?v=1" }
  links.push(previous)
  const pending = []
  const handlers = []
  context.runtime.hmrC.miniCss(["app/layout"], [], [], pending, handlers, [])
  const replacement = links[1]
  assert.equal(replacement.rel, "stylesheet")
  assert.match(replacement.href, /^\/app\/layout\.css\?\d+$/)
  const sheet = { disabled: false }
  replacement.sheet = sheet
  replacement.onload({ type: "load" })
  await Promise.all(pending)
  assert.equal(links[0], previous)
  assert.equal(replacement.rel, "stylesheet")
  assert.equal(replacement.media, undefined)
  assert.equal(replacement.as, undefined)
  assert.equal(sheet.disabled, true)
  const update = handlers[0]()
  update.dispose()
  update.apply()
  assert.deepEqual(links, [replacement])
  assert.equal(replacement.rel, "stylesheet")
  assert.equal(replacement.media, undefined)
  assert.equal(sheet.disabled, false)

  // Next reinserts its versioned link before Rspack's replacement on refresh.
  // The next update must retire the previously applied copy as well.
  const unrelated = document.createElement()
  unrelated.rel = "stylesheet"
  unrelated.href = "/other.css"
  links.push(unrelated)
  let active = replacement
  for (let version = 2; version <= 5; version++) {
    const managed = document.createElement()
    managed.rel = "stylesheet"
    managed.href = `/app/layout.css?v=${version}`
    links.unshift(managed)
    const loads = []
    const swaps = []
    context.runtime.hmrC.miniCss(["app/layout"], [], [], loads, swaps, [])
    const incoming = links[1]
    incoming.sheet = { disabled: false }
    incoming.onload({ type: "load" })
    await Promise.all(loads)
    assert.equal(active.sheet.disabled, false)
    assert.ok(links.includes(active))
    const swap = swaps[0]()
    swap.dispose()
    swap.apply()
    assert.deepEqual(links, [incoming, unrelated])
    assert.equal(incoming.sheet.disabled, false)
    active = incoming
  }

  // Rspack skips dispose/apply when any chunk in the batch fails. Neither a
  // loaded sibling nor a pending one should survive or affect a later swap.
  for (const loaded of [true, false]) {
    const loads = []
    context.runtime.hmrC.miniCss(["app/layout", "other"], [], [], loads, [], [])
    const [, sibling, , failed] = links
    if (loaded) {
      sibling.sheet = { disabled: false }
      sibling.onload({ type: "load" })
    }
    const batch = Promise.all(loads)
    failed.onerror({ type: "error", target: failed })
    await assert.rejects(batch, { code: "CSS_CHUNK_LOAD_FAILED", type: "error" })
    assert.deepEqual(links, [active, unrelated])
    assert.equal(active.sheet.disabled, false)
    assert.equal(sibling.onload, null)
    assert.equal(sibling.onerror, null)
    await Promise.allSettled(loads)
  }

  // The script loader can append a failing request after the CSS handler.
  const mixed = []
  context.runtime.hmrC.miniCss(["app/layout"], [], [], mixed, [], [])
  links[1].sheet = { disabled: false }
  links[1].onload({ type: "load" })
  mixed.push(Promise.reject(new Error("script failed")))
  await assert.rejects(Promise.all(mixed), /script failed/)
  assert.deepEqual(links, [active, unrelated])

  const retry = []
  const swaps = []
  context.runtime.hmrC.miniCss(["app/layout"], [], [], retry, swaps, [])
  const recovered = links[1]
  recovered.sheet = { disabled: false }
  recovered.onload({ type: "load" })
  await Promise.all(retry)
  const swap = swaps[0]()
  swap.dispose()
  swap.apply()
  assert.deepEqual(links, [recovered, unrelated])
  assert.equal(recovered.sheet.disabled, false)
})

test("only App Router Rspack dev avoids Pages Router filter invalidations", () => {
  const dev = { NODE_ENV: "development", COGNIA_DEV_BUNDLER: "rspack" }
  assert.equal(config(dev).experimental.clientRouterFilter, false)
  for (const override of [
    { NODE_ENV: "production" },
    { NEXT_PUBLIC_PLATFORM: "mobile" },
    { COGNIA_DEV_BUNDLER: "webpack" },
    { COGNIA_DEV_BUNDLER: "turbopack" },
  ]) {
    assert.equal(config({ ...dev, ...override }).experimental.clientRouterFilter, undefined)
  }
})

test("only main local Rspack development uses on-demand compilation", () => {
  const dev = { NODE_ENV: "development", COGNIA_DEV_BUNDLER: "rspack" }
  assert.equal(typeof config(dev).rewrites, "function")
  assert.equal(config(dev).env.NEXT_PUBLIC_COGNIA_LAZY_COMPILATION, "1")
  for (const override of [
    { NODE_ENV: "production" },
    { COGNIA_DEV_BUNDLER: "webpack" },
    { COGNIA_DEV_BUNDLER: "turbopack" },
    { NEXT_PUBLIC_PLATFORM: "mobile" },
    { TAURI_ENV_PLATFORM: "darwin", TAURI_DEV_HOST: "10.0.0.1" },
    { TAURI_ENV_PLATFORM: "darwin", NEXT_PUBLIC_COGNIA_BOOT_PROFILE: "eager" },
    { TAURI_ENV_PLATFORM: "darwin", NEXT_PUBLIC_E2E: "1" },
    { TAURI_DEV_HOST: "localhost" },
    { NEXT_PUBLIC_COGNIA_BOOT_PROFILE: "eager" },
    { NEXT_PUBLIC_E2E: "1" },
  ]) {
    assert.equal(config({ ...dev, ...override }).rewrites, undefined)
    assert.equal(config({ ...dev, ...override }).env.NEXT_PUBLIC_COGNIA_LAZY_COMPILATION, "0")
  }
  const next = config(dev)
  for (const fallback of [false, true]) {
    const options = next.webpack(
      {
        module: { rules: [] },
        optimization: {},
        output: { filename: fallback ? "static/chunks/fallback/[name].js" : "static/chunks/[name].js" },
        resolve: {},
        plugins: [],
      },
      { dev: true, isServer: false, webpack: { NormalModuleReplacementPlugin: class {} } }
    )
    if (fallback) {
      assert.equal(options.lazyCompilation, undefined)
    } else {
      const { common, vendor } = options.optimization.splitChunks.cacheGroups
      const { importHelpers } = options.optimization.splitChunks.cacheGroups
      assert.equal(importHelpers.name, "dev-import-helpers")
      assert.ok(importHelpers.test.test("/repo/scripts/build/dev-import-loader.mjs"))
      assert.ok(!importHelpers.test.test("/repo/components/global-search/global-search-dialog-content.tsx"))
      for (const dependency of ["/src/node_modules/demo/lib/file.js", "C:\\src\\node_modules\\demo\\components\\file.js"]) {
        assert.equal(common.test.test(dependency), false)
        assert.ok(vendor.test.test(dependency))
      }
      assert.ok(common.test.test("/src/components/chat/composer.tsx"))
      assert.ok(common.minChunks < vendor.minChunks)
      assert.equal(common.minChunks, 1)
      const chunk = (file) => common.name({ nameForCondition: () => join(process.cwd(), file) })
      assert.equal(chunk("components/ui/input-group.tsx"), chunk("components/ui/button.tsx"))
      assert.equal(chunk("hooks/chat/actions/open.ts"), chunk("hooks/chat/queries/find.ts"))
      assert.notEqual(chunk("components/chat/composer/input.tsx"), chunk("components/chat/renderers/view.tsx"))
      assert.notEqual(chunk("hooks/ui/index.ts"), chunk("components/ui/button.tsx"))
      // An async import into a directory with startup code must not turn
      // into a download of the unopened panel in that directory's chunk.
      for (const file of [
        "chat/composer/attachment-preview",
        "global-search/global-search-dialog-content",
        "chat/session-settings-sheet",
        "settings/project-environment-manager",
        "artifact-app/publish-dialog",
        "agent/external-agent/manager",
      ]) {
        const dir = file.slice(0, file.lastIndexOf("/"))
        assert.notEqual(chunk(`components/${file}.tsx`), chunk(`components/${dir}/index.ts`))
      }
      // Opening Settings in another tab must not move modules out of the
      // already-mounted loading entry, which cannot accept that hot update.
      const { icons, routeShell } = options.optimization.splitChunks.cacheGroups
      assert.equal(routeShell.chunks, "all")
      assert.equal(routeShell.enforce, true)
      assert.ok(routeShell.priority > vendor.priority)
      assert.ok(routeShell.priority > common.priority)
      assert.ok(routeShell.test.test("/src/node_modules/next-themes/dist/index.mjs"))
      assert.ok(routeShell.test.test("C:\\src\\lib\\platform\\window-routes.ts"))
      assert.ok(!routeShell.test.test("/src/components/runtime/lightweight-route-shell.tsx"))
      assert.ok(!routeShell.test.test("/src/lib/platform/window-routes.test.ts"))
      assert.equal(icons.chunks, "all")
      assert.ok(icons.test.test("/src/lib/icons/lucide-catalog.generated.json"))
      assert.ok(icons.test.test("C:\\src\\lib\\icons\\lucide-icon-names.generated.json"))
      assert.equal(icons.test.test("/src/components/ui/button.tsx"), false)
      assert.equal(options.lazyCompilation.entries, false)
      assert.equal(options.lazyCompilation.imports, true)
      assert.ok(options.lazyCompilation.test.test("C:\\src\\lib\\plugin\\core\\manager.ts"))
      assert.ok(options.lazyCompilation.test.test("/src/components/chat/message-list.tsx"))
      for (const file of ["conversation-header", "history-load-earlier", "notices/notice-area"]) {
        assert.ok(options.lazyCompilation.test.test(`/src/components/inbox/${file}.tsx`))
      }
      assert.ok(options.lazyCompilation.test.test("/src/components/a2ui/a2ui-renderer.tsx"))
      assert.ok(!options.lazyCompilation.test.test("/src/components/inbox/platform-conversation-context.tsx"))
      assert.ok(!options.lazyCompilation.test.test("/src/components/chat/composer.tsx"))
      for (const file of [
        "components/app-shell-mobile.tsx",
        "lib/ai/eval/service.ts",
        "lib/voice/live/controller.ts",
        "lib/plugin/wasm-bridge/index.ts",
        "lib/retrieval/ingest/chunk.ts",
        "node_modules/ai/dist/index.js",
        "lib/ai/provider-consumption.ts",
        "lib/ai/operations/index.ts",
        "lib/ai/tokens/fallback-estimator.ts",
        "lib/chat/attachments/media-extraction.ts",
        "components/organization/organization-people-section.tsx",
      ]) {
        assert.ok(options.lazyCompilation.test.test("/src/" + file), file)
      }
      for (const file of [
        "lib/chat/attachments/dispatch.ts",
        "components/chat/composer/attachment-preview.tsx",
        "components/global-search/global-search-dialog-content.tsx",
        "packages/provider-embedding/src/embedding.ts",
        "node_modules/@ai-sdk/openai/dist/index.js",
      ]) {
        assert.equal(options.lazyCompilation.test.test("/src/" + file), false, file)
      }
      assert.ok(!options.lazyCompilation.test.test("/src/components/connectors/inbound-notification-bridge.tsx"))
      assert.ok(!options.lazyCompilation.test.test("/src/components/desktop/desktop-chat-workspace.tsx"))
      assert.ok(!options.lazyCompilation.test.test("/src/node_modules/next/dist/client/app.js"))
      // The audio worker cannot activate a lazy chunk through Next's HMR client.
      assert.ok(!options.lazyCompilation.test.test("/src/lib/audio/aac.ts"))
      assert.ok(!options.lazyCompilation.test.test("/src/node_modules/mediabunny/dist/index.js"))
    }
  }
})

test("the Mistral browser bundle resolves LiveKit only in an async chunk", async (t) => {
  const { webpack } = require("next/dist/compiled/webpack/webpack")
  const root = mkdtempSync(join(tmpdir(), "cognia-mistral-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stats = await new Promise((resolve, reject) => {
    webpack(
      {
        mode: "production",
        target: "web",
        entry: require.resolve("@ai-sdk/mistral"),
        output: { path: root, library: { type: "commonjs2" } },
        optimization: { minimize: false, concatenateModules: false },
        performance: false,
      },
      (error, result) => (error ? reject(error) : resolve(result))
    )
  })
  assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }))
  assert.equal(stats.hasWarnings(), false, stats.toString({ all: false, warnings: true }))
  const { chunks, modules } = stats.toJson({ all: false, chunks: true, modules: true, ids: true })
  const liveKit = modules.filter((mod) => /[/\\]livekit-client[/\\]/.test(mod.nameForCondition))
  const initial = new Set(chunks.filter((chunk) => chunk.initial).map((chunk) => chunk.id))
  assert.ok(liveKit.some((mod) => mod.chunks.length > 0))
  assert.ok(liveKit.every((mod) => mod.chunks.every((id) => !initial.has(id))))
})

test("bundled web dev dependencies expose the same exports as the production imports", async () => {
  for (const name of ["motion/react", "culori"]) {
    assert.deepEqual(Object.keys(require(name)).sort(), Object.keys(await import(name)).sort())
  }
})

test("the dev launcher selects Rspack before next-intl and isolates its client loader", () => {
  const env = { NODE_ENV: "development", COGNIA_DEV_BUNDLER: "rspack" }
  const next = config(env)
  assert.equal(next.intlSawRspack, true)
  class SourceMapDevToolPlugin {
    constructor(options) {
      this.options = options
    }
  }
  for (const isServer of [false, true]) {
    const inline = { name: "EvalSourceMapDevToolPlugin" }
    const options = next.webpack(
      {
        module: { rules: [] },
        optimization: {},
        output: { devtoolModuleFilenameTemplate: "[absolute-resource-path]" },
        resolve: {},
        plugins: [inline],
      },
      { dev: true, isServer, webpack: { NormalModuleReplacementPlugin: class {}, SourceMapDevToolPlugin } }
    )
    assert.equal(options.cache, true)
    assert.equal(options.optimization.splitChunks.chunks, isServer ? "all" : "async")
    if (isServer) {
      assert.equal(options.lazyCompilation, undefined)
      assert.equal(options.plugins[0], inline)
      assert.equal(options.module.rules.length, 3)
      const [frame, rule, windowRule] = options.module.rules
      assert.equal(windowRule.enforce, "pre")
      assert.equal(windowRule.issuerLayer, "ssr")
      assert.equal(windowRule.loader, rule.loader)
      assert.ok(windowRule.test.test(join(process.cwd(), "app/(window)/selection-toolbar/region-picker/page.tsx")))
      assert.ok(windowRule.test.test("C:\\src\\app\\(window)\\usage-dock\\page.tsx"))
      assert.ok(windowRule.test.test(join(process.cwd(), "components/providers/lightweight-providers.tsx")))
      assert.ok(!windowRule.test.test(join(process.cwd(), "app/(window)/layout.tsx")))
      assert.ok(!windowRule.test.test(join(process.cwd(), "app/(public)/status/page.tsx")))
      assert.ok(!windowRule.test.test(join(process.cwd(), "app/(app)/settings/page.tsx")))
      assert.ok(frame.test.test(join(process.cwd(), "app/(app)/layout.tsx")))
      assert.ok(!frame.test.test(join(process.cwd(), "app/(public)/layout.tsx")))
      assert.ok(!frame.test.test(join(process.cwd(), "app/(app)/app-frame.dev.tsx")))
      assert.equal(frame.resolve.alias["./app-frame$"], join(process.cwd(), "app/(app)/app-frame.dev.tsx"))
      assert.equal(rule.issuerLayer, "ssr")
      assert.equal(rule.enforce, "pre")
      assert.match(rule.loader, /dev-page-ssr-loader\.mjs$/)
      assert.ok(join(process.cwd(), "app/(app)/settings/page.tsx").startsWith(rule.include))
      assert.ok(!join(process.cwd(), "app/(public)/status/page.tsx").startsWith(rule.include))
      assert.ok(rule.test.test("/settings/page.tsx"))
      assert.ok(rule.test.test("/plugins/route-body.tsx"))
      assert.ok(rule.test.test("C:\\app\\(app)\\plugins\\route-body.tsx"))
      assert.ok(!rule.test.test("/plugins/other-route-body.tsx"))
      assert.ok(!rule.test.test("/settings/layout.tsx"))
      assert.equal(options.resolve.alias.tone$, undefined)
    } else {
      assert.equal(options.resolve.alias["motion/react$"], require.resolve("motion/react"))
      assert.equal(options.resolve.alias.culori$, require.resolve("culori"))
      const catalog = options.module.rules[6]
      assert.match(catalog.loader, /dev-catalog-loader\.mjs$/)
      assert.equal(catalog.type, "javascript/auto")
      assert.ok(catalog.test.test("/src/lib/icons/lucide-catalog.generated.json"))
      assert.ok(catalog.test.test("C:\\src\\protocol\\companion-commands.json"))
      assert.ok(!catalog.test.test("/src/protocol/other.json"))
      assert.ok(catalog.issuer.test("/src/lib/tauri/command-descriptors.ts"))
      assert.ok(catalog.issuer.test("/src/lib/icons/lucide-catalog.tsx"))
      assert.ok(!catalog.issuer.test("/src/lib/other.ts"))
      assert.equal(options.module.rules.length, 8)
      const chips = options.module.rules[7]
      const views = join(process.cwd(), "components/chat/composer/context-chips.dev.tsx")
      assert.ok(chips.test.test("/src/components/chat/composer/context-chip-bar.tsx"))
      assert.ok(!chips.test.test(views))
      assert.equal(chips.resolve.alias["./attachment-preview$"], views)
      assert.equal(chips.resolve.alias["./artifact-selection-chips$"], views)
      const [, , , , surface, platform] = options.module.rules
      const renderer = join(process.cwd(), "components/a2ui/a2ui-renderer.dev.tsx")
      assert.ok(surface.test.test(join(process.cwd(), "components/a2ui/a2ui-surface.tsx")))
      assert.ok(!surface.test.test(renderer))
      assert.equal(surface.resolve.alias["./a2ui-renderer$"], renderer)
      const controls = join(process.cwd(), "components/inbox/platform-controls.dev.ts")
      assert.ok(platform.test.test(join(process.cwd(), "components/inbox/platform-conversation-context.tsx")))
      assert.ok(!platform.test.test(controls))
      for (const request of ["./conversation-header$", "./history-load-earlier$", "./notices/notice-area$"]) {
        assert.equal(platform.resolve.alias[request], controls)
      }
      const socket = options.module.rules[2]
      assert.ok(socket.test.test(require.resolve("next/dist/client/dev/hot-reloader/app/web-socket.js")))
      assert.equal(socket.loader, options.module.rules[0].loader)
      const transcript = options.module.rules[3]
      assert.ok(transcript.test.test(join(process.cwd(), "components/chat/chat-view.tsx")))
      const lazy = join(process.cwd(), "components/chat/transcripts.dev.ts")
      assert.equal(transcript.test.test(lazy), false)
      assert.equal(transcript.resolve.alias["./message-list$"], lazy)
      assert.equal(transcript.resolve.alias["./companion-transcript-messages$"], lazy)
      assert.equal(options.module.rules[0].enforce, "post")
      assert.match(options.module.rules[0].loader, /dev-import-loader\.mjs$/)
      assert.equal(options.optimization.moduleIds, undefined)
      assert.equal(options.optimization.chunkIds, "deterministic")
      assert.ok(options.plugins[0] instanceof SourceMapDevToolPlugin)
      assert.equal(options.plugins[0].options.filename, "[file].map")
      assert.equal(options.plugins[0].options.moduleFilenameTemplate, "[absolute-resource-path]")
      const tone = options.resolve.alias.tone$
      assert.equal(realpathSync(tone), realpathSync(require.resolve("tone/build/Tone.js")))
      assert.ok(options.module.rules[1].test.test(tone))
      assert.equal(options.module.rules[1].type, "javascript/auto")
    }
  }
  const prod = config({ ...env, NODE_ENV: "production" })
  assert.equal(prod.output, "export")
  assert.equal(prod.intlSawRspack, false)
  assert.equal(prod.loadedRspack, false)
  assert.equal(config({ ...env, NEXT_PUBLIC_PLATFORM: "mobile" }).loadedRspack, false)
  assert.equal(config({ ...env, NEXT_PUBLIC_PLATFORM: "mobile" }).intlSawRspack, false)
})

test("a direct next dev uses Rspack unless the command names a compiler", () => {
  const selected = (env) => config({ NODE_ENV: "development", ...env }).intlSawRspack
  assert.equal(selected({ TURBOPACK: "auto" }), true)
  // Next reads the config again after next-rspack replaced the mark.
  assert.equal(selected({ NEXT_RSPACK: "true" }), true)
  assert.equal(selected({ TURBOPACK: "1" }), false, "next dev --turbopack")
  assert.equal(selected({}), false, "next dev --webpack")
  for (const bundler of ["webpack", "turbopack"]) {
    assert.equal(selected({ COGNIA_DEV_BUNDLER: bundler, TURBOPACK: "auto" }), false)
  }
  assert.equal(selected({ TURBOPACK: "auto", NEXT_PUBLIC_PLATFORM: "mobile" }), false)
})

test("the web and desktop export uses Rspack and the mobile export keeps Webpack", () => {
  const selected = (env) => config({ NODE_ENV: "production", ...env }).intlSawRspack
  assert.equal(selected({ TURBOPACK: "auto" }), true)
  // Build workers read the config after next-rspack replaced the mark.
  assert.equal(selected({ NEXT_RSPACK: "true" }), true)
  // A compiler chosen for development must not leave a build with Turbopack.
  assert.equal(selected({ TURBOPACK: "auto", COGNIA_DEV_BUNDLER: "webpack" }), true)
  assert.equal(selected({}), false, "next build --webpack")
  assert.equal(selected({ TURBOPACK: "auto", NEXT_PUBLIC_PLATFORM: "mobile" }), false)
})

test("the Rspack export shares code between unnamed chunks and splits only large packages", () => {
  const split = (env, isServer) => {
    const framework = {}
    const pattern = /^(?!(polyfills|main|pages\/_app)$).*$/
    const splitChunks = { chunks: pattern, cacheGroups: { framework, lib: { name: "lib" } } }
    const minimizer = ["scripts", "styles"]
    config({ NODE_ENV: "production", ...env }).webpack(
      { optimization: { splitChunks, minimizer }, resolve: {}, plugins: [] },
      { dev: false, isServer, webpack: { NormalModuleReplacementPlugin: class {} } }
    )
    assert.equal(splitChunks.cacheGroups.framework, framework)
    return { splitChunks, minimizer, untouched: splitChunks.chunks === pattern }
  }
  assert.equal(split({}, false).untouched, true, "Webpack keeps Next's rules")
  assert.deepEqual(split({}, false).minimizer, ["scripts", "styles"])
  assert.equal(split({ TURBOPACK: "auto" }, true).untouched, true, "the server keeps Next's rules")
  for (const isServer of [true, false]) {
    const [scripts, styles] = split({ TURBOPACK: "auto" }, isServer).minimizer
    assert.equal(scripts.constructor.name, "NextMinifyPlugin")
    assert.equal(scripts.options.mangle.disableCharFreq, isServer)
    assert.equal(styles, "styles")
  }
  const { chunks, minSize, cacheGroups } = split({ TURBOPACK: "auto" }, false).splitChunks
  assert.equal(minSize, 50_000)
  assert.equal(chunks({}), true, "an async chunk has no name")
  assert.equal(chunks({ name: "main-app" }), true)
  for (const name of ["polyfills", "main", "pages/_app"]) assert.equal(chunks({ name }), false)
  const source = (path, size, type = "javascript/auto") => ({
    type,
    layer: "app-pages-browser",
    size: () => size,
    nameForCondition: () => path,
    libIdent: () => `./${path}`,
  })
  const large = source("/repo/node_modules/mermaid/index.js", 200_000)
  const { lib } = cacheGroups
  assert.equal(lib.test(large), true)
  assert.equal(lib.test(source("C:\\repo\\node_modules\\a\\index.js", 200_000)), true)
  assert.equal(lib.test(source("/repo/node_modules/clsx/index.js", 400)), false)
  assert.equal(lib.test(source("/repo/lib/chat/large.ts", 200_000)), false)
  assert.equal(lib.test(source("/repo/node_modules/a/a.css", 200_000, "css/mini-extract")), false)
  assert.equal(lib.test(source(undefined, 200_000)), false)
  assert.match(lib.name(large), /^[0-9a-f]{8}$/)
  assert.notEqual(lib.name(large), lib.name(source("/repo/node_modules/elkjs/index.js", 200_000)))
})

test("the SSR gate applies only to default-only client page entries", () => {
  for (const route of ["page.tsx", "settings/page.tsx", "plugins/route-body.tsx"]) {
    const source = readFileSync(join("app/(app)", route), "utf8")
    assert.match(devPageSsrLoader(source), /AccountLoading as default/)
  }
  for (const source of [
    'export { default } from "./route-body"',
    'export default function ServerPage() { return "use client" }',
    '"use client"\nexport default function Page() {}\nexport const extra = 1',
    '"use client"\nexport const config = {}',
    '"use client"\nexport default function Page() {} export { helper }',
  ]) {
    assert.equal(devPageSsrLoader(source), source)
  }
})

test("window SSR keeps the transparent loading state and skips browser-only provider imports", () => {
  for (const path of ["app/(window)/pet-overlay/page.tsx", "components/providers/lightweight-providers.tsx"]) {
    const source = readFileSync(path, "utf8")
    for (const resourcePath of [join(process.cwd(), path), "C:\\src\\" + path.replaceAll("/", "\\")]) {
      const result = devPageSsrLoader.call({ resourcePath }, source)
      assert.match(result, /app\/\(window\)\/loading/)
      assert.doesNotMatch(result, /AccountLoading|SettingsSyncProvider|PetOverlayView/)
      if (path.endsWith("providers.tsx")) assert.match(result, /as LightweightProviders/)
    }
  }
})

test("Webpack shares the desktop and web dev SSR boundary without changing mobile or production", () => {
  for (const [platform, dev, expected] of [
    [undefined, true, 3],
    ["mobile", true, 0],
    [undefined, false, 0],
  ]) {
    const next = config({
      NODE_ENV: dev ? "development" : "production",
      COGNIA_DEV_BUNDLER: "webpack",
      NEXT_PUBLIC_PLATFORM: platform,
    })
    const { module } = next.webpack(
      { module: { rules: [] }, resolve: {}, plugins: [], optimization: {} },
      { dev, isServer: true }
    )
    assert.equal(module.rules.length, expected)
    if (!expected) continue
    const [layout, page, windowPage] = module.rules
    assert.equal(layout.resolve.alias["./app-frame$"], join(process.cwd(), "app/(app)/app-frame.dev.tsx"))
    for (const rule of [page, windowPage]) {
      assert.equal(rule.issuerLayer, "ssr")
      assert.match(rule.loader, /dev-page-ssr-loader\.mjs$/)
    }
  }
})

test("Webpack omits browser-only imports from dev SSR but retains the browser actions", async (t) => {
  const { webpack } = require("next/dist/compiled/webpack/webpack")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-dev-ssr-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sources = [
    "app/(app)/app-frame.dev.tsx",
    "components/error/error-diagnostics-card.tsx",
    "components/error/error-report-actions.tsx",
    "lib/logging/crash-log.ts",
    "lib/perf/app-timing.ts",
    "lib/perf/web-vitals.ts",
  ]
  const entry = sources.map((fileName, i) => {
    const js = ts.transpileModule(readFileSync(fileName, "utf8"), {
      fileName,
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX,
      },
    })
    const file = join(root, `${i}.js`)
    writeFileSync(file, js.outputText)
    return file
  })
  // Resolve the actual import sites while keeping the test independent of
  // the size of their transitive dependencies.
  for (const browser of [true, false]) {
    const stats = await new Promise((resolve, reject) => {
      webpack(
        {
          mode: "development",
          context: root,
          target: browser ? "web" : "node",
          entry,
          output: { path: join(root, "dist") },
          externals: [/^(?:@|\.|[a-z][\w-]*(?:$|\/))/],
          plugins: [new webpack.DefinePlugin({ "typeof window": JSON.stringify(browser ? "object" : "undefined") })],
        },
        (error, result) => error ? reject(error) : resolve(result)
      )
    })
    assert.ok(!stats.hasErrors(), stats.toString())
    const imports = new Set(Array.from(stats.compilation.modules, (mod) => mod.request))
    for (const request of [
      "./app-frame",
      "./bootstrap",
      "@/lib/native/local-runtime",
      "@/lib/support-report/build",
      "@/lib/telemetry/events/track-event",
      "@/lib/telemetry/web-vitals",
    ]) {
      assert.equal(imports.has(request), browser, request)
    }
  }
})

test("development splits shared modules without persisting a second copy by default", () => {
  for (const platform of [undefined, "mobile"]) {
    for (const isServer of [false, true]) {
      const next = config({ NODE_ENV: "development", NEXT_PUBLIC_PLATFORM: platform })
      assert.equal(next.experimental.turbopackStaleOutputMaxAge, 0)
      const compiler = next.webpack(
        { resolve: {}, plugins: [], optimization: { splitChunks: { cacheGroups: {} } } },
        { dev: true, isServer, webpack: { NormalModuleReplacementPlugin: class {} } }
      )
      const groups = compiler.optimization.splitChunks.cacheGroups
      const shared = groups.sharedAsyncLocal
      assert.equal(shared.chunks, "async")
      assert.equal(shared.minSize, 0)
      if (!isServer) {
        assert.equal(compiler.optimization.splitChunks.maxInitialRequests, 12)
        assert.equal(groups.default, false)
        assert.equal(groups.defaultVendors, false)
        assert.equal(shared.minChunks, 1)
        const file = { nameForCondition: () => "/src/page.ts", identifier: () => "page" }
        const connections = [{ dependency: { type: "import()" } }]
        const ctx = { moduleGraph: { getIncomingConnections: () => connections } }
        assert.equal(shared.test(file, ctx), false)
        connections.push({ dependency: { type: "harmony side effect evaluation" } })
        assert.equal(shared.test(file, ctx), false, "a new route must not move a live lazy entry")
      } else {
        assert.equal(groups.sharedServerEntries.chunks, "initial")
        assert.equal(shared.minChunks, 2)
      }
      assert.equal(shared.reuseExistingChunk, true)
      assert.equal(compiler.cache, false)
      assert.equal(compiler.optimization.splitChunks.maxAsyncRequests, Infinity)
    }
  }
})

test("real dev compilations share a small cyclic dependency across lazy entries", async (t) => {
  const { webpack } = require("next/dist/compiled/webpack/webpack")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-dev-chunks-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (file, text) => writeFileSync(join(root, file), text)
  put("a.js", 'import "./b.js"; console.log("shared-payload")')
  put("b.js", 'import "./a.js"')
  put("common.js", 'console.log("shared server entry payload")')
  put("settings.js", 'import "./common.js"; import("./lazy-settings.js")')
  put("lazy-settings.js", 'import "./b.js"; import "./extra.js"')
  put("extra.js", 'console.log("new dependency")')
  const next = config({ NODE_ENV: "development" })
  let browserId
  for (const [isServer, entry] of [
    [false, "a"],
    [false, "b"],
    [true, "a"],
  ]) {
    const imports = Array.from({ length: 48 }, (_, i) => {
      put(`lazy${i}.js`, `import "./${entry}.js"; import "fs"; console.log(${i})`)
      return `import("./lazy${i}.js")`
    })
    put("index.js", ['import "./common.js"', ...imports].join("\n"))
    const options = next.webpack(
      {
        context: root,
        entry:
          entry === "b" || isServer
            ? { index: "./index.js", settings: "./settings.js" }
            : { index: "./index.js" },
        mode: "development",
        target: isServer ? "node" : "web",
        devtool: "eval-source-map",
        output: { path: join(root, isServer ? "server" : "client") },
        optimization: { splitChunks: { cacheGroups: { default: false } } },
        resolve: {},
        plugins: [],
      },
      { dev: true, isServer, webpack }
    )
    // Webpack checks RegExp and Function in its own realm, outside config's VM.
    for (const group of Object.values(options.optimization.splitChunks.cacheGroups)) {
      if (!group) continue
      if (typeof group.test === "object") group.test = structuredClone(group.test)
      for (const key of ["test", "name"]) {
        const fn = group[key]
        if (typeof fn === "function") group[key] = (...args) => fn(...args)
      }
    }
    options.plugins = options.plugins.map((plugin) => ({
      apply: (compiler) => plugin.apply(compiler),
    }))
    const stats = await new Promise((resolve, reject) => {
      webpack(options, (err, result) => (err ? reject(err) : resolve(result)))
    })
    assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }))
    const { modules } = stats.toJson({ all: false, modules: true, ids: true })
    const chunks = modules.find((m) => m.name === "./a.js").chunks
    assert.equal(chunks.length, 1)
    assert.equal(
      new Set(modules.filter((m) => /^\.\/lazy\d/.test(m.name)).flatMap((m) => m.chunks)).size,
      48
    )
    if (isServer) {
      assert.equal(modules.find((m) => m.name === "./common.js").chunks.length, 1)
    } else {
      assert.deepEqual(modules.find((m) => m.name === "fs (ignored)").chunks, ["dev-browser-stubs"])
      const source = readFileSync(join(root, "client/index.js"), "utf8")
      assert.equal(source.match(/__webpack_require__\.cogniaImport\(/g)?.length, 48)
      assert.match(chunks[0], /^dev-shared-/)
      browserId ??= chunks[0]
      assert.equal(chunks[0], browserId, "changing the root of the cycle keeps the shared ID")
      const groups = stats.compilation.chunkGroups.filter((group) => !group.isInitial())
      assert.ok(groups.length >= 48)
      for (const group of groups) {
        const ids = group.chunks.map((chunk) => chunk.id)
        assert.deepEqual(ids, [...ids].sort(), "parallel import order is stable across routes")
      }
    }
  }
})

test("persistent cache opt-in keeps the compiler's settings and honors explicit disable", () => {
  const disk = { type: "filesystem" }
  const cache = (env) =>
    config(env).webpack(
      { cache: disk, optimization: { minimizer: [] }, resolve: {}, plugins: [] },
      { dev: env.NODE_ENV === "development", isServer: true }
    ).cache
  const cached = { NODE_ENV: "development", COGNIA_DEV_CACHE: "1" }
  assert.equal(cache(cached), disk)
  assert.equal(cache({ ...cached, COGNIA_DISABLE_WEBPACK_CACHE: "1" }), false)
  assert.equal(cache({ NODE_ENV: "production" }), disk)
  assert.equal(cache({ NODE_ENV: "production", TURBOPACK: "auto" }), false, "Rspack export")
  assert.equal(config(cached).experimental.turbopackFileSystemCacheForDev, true)
  assert.equal(
    config({ COGNIA_TURBOPACK_CACHE: "1" }).experimental.turbopackFileSystemCacheForDev,
    true
  )
  assert.equal(
    config({ NODE_ENV: "production" }).experimental.turbopackStaleOutputMaxAge,
    undefined
  )
  const { scripts } = require("./package.json")
  for (const cmd of ["dev:cached", "tauri:dev:cached"]) {
    assert.match(scripts[cmd], /COGNIA_DEV_CACHE=1/)
  }
})

test("dynamic compilation policy preserves the shared production static export", () => {
  for (const platform of [undefined, "mobile"]) {
    const next = config({ NODE_ENV: "production", NEXT_PUBLIC_PLATFORM: platform })
    assert.equal(next.output, "export")
    assert.notEqual(next.experimental.turbopackLazyDynamicImports, true)
    assert.notEqual(next.experimental.turbopackLazyDynamicImportsSSR, true)
  }
})

test("only a profiling export writes directly to out-profile", () => {
  const env = { NODE_ENV: "production" }
  assert.equal(config(env).distDir, ".next")
  assert.equal(config({ ...env, COGNIA_PROFILE_EXPORT: "1" }).distDir, "out-profile")
  assert.throws(() => config({ ...env, COGNIA_NEXT_DIST_DIR: "out-profile" }), /COGNIA_NEXT_DIST_DIR/)
})

test("browser builds use one plugin lease and reserve native producers for desktop", () => {
  const { scripts } = require("./package.json")
  for (const mode of ["dev", "build"]) {
    const pre = scripts["pre" + mode].replace(
      "node scripts/build/prepare-frontend.mjs",
      frontendAssets.join(" ")
    )
    assert.doesNotMatch(pre, /sidecar|native-agent|codegraph|stage-browser|stage-plugin|ensure-cognia-cli/)
    assert.match(pre, /monaco.*artifact-runtime.*ocr/)
    assert.match(scripts[mode], /with-plugin-artifacts/)
    assert.match(scripts["desktop:prepare:" + mode], /build-native-agent-bridges.*sidecar.*stage-browser/)
  }
  assert.equal(scripts["dev:webpack"], "pnpm run dev --webpack")
  // The analyzer plugin cannot read the stats of Rspack.
  assert.match(scripts["build:analyze"], /ANALYZE=true pnpm run build --webpack$/)
  assert.equal(scripts["prebuild:profile"], "pnpm run prebuild")
  assert.equal(scripts["postbuild:profile"], scripts.postbuild.replaceAll(/\bout\b/g, "out-profile"))
})
