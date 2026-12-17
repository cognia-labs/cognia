import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { test } from "node:test"
import loader, { pitch } from "./dev-import-loader.mjs"

const require = createRequire(import.meta.url)

function transform(source, map, resourcePath = "/workspace/entry.tsx", catalog = false) {
  let result
  loader.call(
    {
      resourcePath,
      getOptions: () => ({ catalog }),
      callback(error, code, mapped) {
        assert.ifError(error)
        result = { code, mapped }
      },
    },
    source,
    map
  )
  return result
}

test("only root aliases share a hot boundary across importers", () => {
  const from = (dir, request) =>
    transform(`import("${request}")`, null, `/workspace/${dir}/entry.tsx`).code
  assert.equal(from("a", "@/lib/session"), from("b", "@/lib/session"))
  assert.notEqual(from("a", "@/lib/session"), from("a", "@/lib/settings"))
  for (const request of ["./session", "../session", "local-package"]) {
    assert.notEqual(from("a", request), from("b", request))
  }
})

test("only plain imports get a live lookup, preserving the original source map", () => {
  const source = [
    'import data from "./a.json" with {type:"json"}',
    "const text = 'import(\"not-a-module\")'",
    'const load = () => import("./a!b?x#y")',
    "const ignored = () => import(/* webpackIgnore: true */ 'node:fs')",
    'const attributes = () => import("./b.json", {with:{type:"json"}})',
    "const context = name => import(name)",
    'const annotated = () => import("./lazy" /* webpackChunkName: "chunk" */)',
  ].join("\n")
  const map = {
    version: 3,
    sources: ["entry.tsx"],
    sourcesContent: [source],
    names: [],
    mappings: "AAAA;AACA;AACA;AACA;AACA;AACA",
  }
  const { code, mapped } = transform(source, map)
  assert.deepEqual(mapped.sourcesContent, [source])
  const spec = code.match(/require\(("[^"]+")\)\.default\(\)/)
  assert.ok(spec)
  assert.equal(code.replace(spec[0], 'import("./a!b?x#y")'), source)
  const query = /\?[^!]+/.exec(JSON.parse(spec[1]))[0]
  assert.match(pitch.call({ query }), /import\("\.\/a!b\?x#y"\)/)
  assert.match(pitch.call({ query }), /webpackHot\.accept\(\)/)
  assert.equal(pitch.call({ query: {} }), undefined)
  assert.equal(transform("import(name)", map).mapped, map)
})

test("Rspack loads relative imports on demand and shares their transitive dependency", async (t) => {
  const { rspack } = require("next-rspack/rspack-core")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-import-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (file, source) => writeFileSync(join(root, file), source)
  put("index.js", 'module.exports = [() => import("./one"), () => import("./two")]')
  put("one.js", 'export { value } from "./shared"')
  put("two.js", 'export { value } from "./shared"')
  put("shared.js", 'export const value = { name: "shared" }')
  const stats = await new Promise((resolve, reject) => {
    rspack(
      {
        context: root,
        mode: "development",
        entry: "./index.js",
        target: "node",
        devtool: "eval-source-map",
        module: {
          rules: [
            { test: /\.js$/, enforce: "post", loader: require.resolve("./dev-import-loader.mjs") },
          ],
        },
        optimization: {
          splitChunks: {
            chunks: "async",
            cacheGroups: { shared: { minChunks: 2, enforce: true, reuseExistingChunk: true } },
          },
        },
        plugins: [new rspack.HotModuleReplacementPlugin()],
        output: { path: join(root, "dist"), library: { type: "commonjs2" } },
      },
      (error, result) => (error ? reject(error) : resolve(result))
    )
  })
  assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }))
  const { modules } = stats.toJson({ all: false, modules: true, ids: true })
  const shared = modules.find((m) => m.name === "./shared.js")
  assert.equal(shared.chunks.length, 1)
  assert.notEqual(shared.chunks[0], "main")
  assert.equal(modules.filter((m) => m.identifier?.includes("dev-import-loader.mjs?")).length, 2)
  const [one, two] = require(join(root, "dist/main.js"))
  assert.equal((await one()).value.name, "shared")
  assert.equal((await one()).value, (await two()).value)
})

test("another tab syncing a completed lazy build keeps the draft, a changed server reloads", () => {
  const file = require.resolve("next/dist/client/dev/hot-reloader/app/web-socket.js")
  const { code } = transform(readFileSync(file, "utf8"), null, file)
  const exports = {}
  let reloads = 0
  const received = []
  runInNewContext(code, {
    exports,
    TextDecoder,
    process: { env: {} },
    self: { __next_r: "one" },
    document: { addEventListener() {} },
    window: { WebSocket: class {}, addEventListener() {}, location: { reload: () => reloads++ } },
    require: (name) => {
      if (name.endsWith("hot-reloader-types"))
        return require("next/dist/server/dev/hot-reloader-types")
      if (name.endsWith("get-socket-url")) return { getSocketUrl: () => "ws://localhost" }
      if (name === "./hot-reloader-app") return { processMessage: (m) => received.push(m.type) }
      return {}
    },
  })
  const socket = exports.createWebSocket({})
  const send = (type, hash) => socket.onmessage({ data: JSON.stringify({ type, hash }) })
  send("sync", "first")
  // Rspack's previous stats lose their hash when a new compilation starts.
  // Another window joining during this interval broadcasts the placeholder.
  send("building")
  send("sync", "XXXX")
  assert.equal(reloads, 0)
  assert.deepEqual(received.splice(1), ["building", "sync"])
  send("built", "with-search")
  send("sync", "with-search")
  assert.equal(reloads, 0)
  assert.deepEqual(received, ["sync", "built", "sync"])
  send("sync", "different-server")
  assert.equal(reloads, 1)
})

test("only named icon barrels in browser dev use the shared catalog", () => {
  const stmt = 'import { History as Old, BotIcon } from "__barrel_optimize__?names=History,BotIcon!=!lucide-react"'
  const run = (s) => transform(s, undefined, undefined, true).code
  assert.equal(transform(stmt).code, stmt)
  assert.equal(run(stmt), 'import { History as Old, BotIcon } from "@/scripts/build/dev-lucide-icons.cjs"')
  for (const other of [stmt.replaceAll("History", "Icon"), stmt.replaceAll("BotIcon", "UnknownIcon"), stmt.replace("lucide-react", "other"), 'import * as icons from "lucide-react"']) {
    assert.equal(run(other), other)
  }
})

test("an import during refresh waits for Rspack to finish preparing before apply", async () => {
  const file = require.resolve("next/dist/client/dev/hot-reloader/app/hot-reloader-app.js")
  const source = readFileSync(file, "utf8")
  const { code } = transform(source, null, file)
  assert.notEqual(code, source)
  const before = code.indexOf("// https://webpack.js.org/api/hot-module-replacement/#apply")
  const after = code.indexOf("}).then((updatedModules)", before)
  assert.ok(before > 0 && after > before)
  let state = "prepare"
  const handlers = new Set()
  const hot = {
    status: () => state,
    addStatusHandler: (fn) => handlers.add(fn),
    removeStatusHandler: (fn) => handlers.delete(fn),
    apply: () => {
      assert.equal(state, "ready")
      return Promise.resolve(["active"])
    },
  }
  const apply = runInNewContext("(function() {" + code.slice(before,after) + "})", {module:{hot}})
  const result = apply()
  assert.equal(handlers.size,1)
  state="ready"
  for (const handler of handlers) handler(state)
  assert.deepEqual(await result, ["active"])
  assert.equal(handlers.size,0)
  assert.deepEqual(await apply(), ["active"])
})
