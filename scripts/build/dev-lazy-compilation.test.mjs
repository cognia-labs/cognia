import assert from "node:assert/strict"
import { channel } from "node:diagnostics_channel"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createDevLazyCompilation } from "./dev-lazy-compilation.mjs"

const { rspack } = createRequire(import.meta.url)("next-rspack/rspack-core")

test(
  "a real client import compiles on activation and the endpoint closes with the watcher",
  {
    timeout: 15000,
  },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cognia-lazy-")))
    const lazy = createDevLazyCompilation()
    const [{ destination }] = await lazy.rewrites()
    assert.equal((await lazy.rewrites())[0].destination, destination)
    assert.equal(new URL(destination).hostname, "127.0.0.1")
    const post = (body) => fetch(destination, { method: "POST", body })
    assert.equal((await post("before boot")).status, 503)
    mkdirSync(join(root, "components/chat"), { recursive: true })
    mkdirSync(join(root, "components/ai-elements"), { recursive: true })
    const search = join(root, "components/global-search/global-search-dialog-content.tsx")
    mkdirSync(join(root, "components/global-search"), { recursive: true })
    writeFileSync(search, 'export const render = () => "first-search-body"')
    const persona = join(root, "components/ai-elements/persona.tsx")
    const engine = join(root, "components/ai-elements/engine.js")
    writeFileSync(persona, 'export { render } from "./engine.js"')
    writeFileSync(engine, 'export const render = () => "avatar"')
    writeFileSync(
      join(root, "index.js"),
      'export const open = () => import("./components/chat/message-list.js");' +
        'export const find = () => import("./components/global-search/global-search-dialog-content.tsx");' +
        'export const voice = () => import("./components/ai-elements/persona.tsx")'
    )
    writeFileSync(
      join(root, "components/chat/message-list.js"),
      'export const value = "transcript"'
    )
    const config = {
      context: root,
      target: "web",
      mode: "development",
      entry: "./index.js",
      plugins: [new rspack.HotModuleReplacementPlugin()],
      output: { path: join(root, "dist"), filename: "main.js" },
    }
    lazy.configure(config)
    const compiler = rspack(config)
    let build = Promise.withResolvers()
    // The fixture is immutable. Watch only for explicit invalidation so a
    // delayed filesystem event from writing index.js cannot settle the probe.
    const watcher = compiler.watch({ ignored: /./ }, (error, stats) => {
      if (error || stats.hasErrors()) return build.reject(error ?? Error(stats.toString()))
      build.resolve([...stats.compilation.modules].map((module) => module.identifier()))
    })
    const close = () => new Promise((resolve) => watcher.close(resolve))
    t.after(async () => {
      await new Promise((resolve) => compiler.close(resolve))
      rmSync(root, { recursive: true, force: true })
    })
    const initial = await build.promise
    // A first search must need only an async chunk request, never a compiler
    // activation. It must not execute or download as part of the entry.
    assert.ok(initial.includes(search))
    assert.ok(!initial.includes("lazy-compilation-proxy|" + search))
    const entry = readFileSync(join(root, "dist/main.js"), "utf8")
    assert.ok(!entry.includes("first-search-body"))
    const renderer = join(root, "components/chat/message-list.js")
    const proxy = initial.find((id) => id === "lazy-compilation-proxy|" + renderer)
    assert.ok(proxy)
    assert.ok(!initial.includes(renderer))
    const voiceProxy = initial.find((id) => id === "lazy-compilation-proxy|" + persona)
    assert.ok(voiceProxy)
    assert.ok(!initial.includes(engine))
    assert.equal((await fetch(destination)).status, 403)
    assert.equal((await post("x".repeat(2 ** 20 + 1))).status, 413)
    build = Promise.withResolvers()
    assert.equal((await post(proxy)).status, 200)
    const chat = await build.promise
    assert.ok(chat.includes(renderer))
    assert.ok(!chat.includes(engine))
    build = Promise.withResolvers()
    assert.equal((await post(voiceProxy)).status, 200)
    const voice = await build.promise
    assert.ok(voice.includes(persona))
    assert.ok(voice.includes(engine))
    await close()
    await assert.rejects(fetch(destination))
  }
)

test("only defer optional feature entrypoints, leaving worker and bootstrap imports eager", () => {
  const config = { output: {}, plugins: [] }
  createDevLazyCompilation().configure(config)
  const { test: matches } = config.lazyCompilation
  for (const [file, expected] of [
    ["components/ai-elements/persona.tsx", true],
    ["lib/plugin/vscode-shim/openvsx-install-flow.ts", true],
    ["generated/built-in-skills/resources/diagram-design.generated.ts", true],
    ["generated/built-in-skills/built-in-resource-loader.generated.ts", false],
    ["lib/plugin/vscode-shim/permission-inference.ts", false],
    ["lib/ai/eval/browser-execution.ts", true],
    ["lib/ai/eval/service.ts", true],
    ["lib/ai/media/provider-generation.ts", true],
    ["lib/ai/provider-resolution.ts", false],
    ["lib/provider-diagnostics/companion.ts", true],
    ["packages/vector/src/embedding.ts", false],
    ["packages/provider-embedding/src/embedding.ts", false],
    ["packages/provider-embedding/src/embedding-utils.ts", true],
    ["node_modules/@ai-sdk/openai/dist/index.js", false],
    ["node_modules/@ai-sdk/anthropic/dist/index.js", true],
    ["components/chat/composer/attachment-preview.tsx", false],
    ["lib/chat/attachments/dispatch.ts", false],
    ["lib/chat/attachments/media-extraction.ts", true],
    ["lib/audio/transcode.ts", true],
    ["lib/audio/formats.ts", false],
    ["lib/audio/aac.ts", false],
    ["lib/audio/transcode-worker.ts", false],
    ["components/ai-elements/conversation.tsx", false],
  ]) {
    assert.equal(matches.test("/app/" + file), expected, file)
    assert.equal(matches.test("C:\\app\\" + file.replaceAll("/", "\\")), expected, file)
  }
})

test("batch only live tabs' imports after a rebuild", { timeout: 5000 }, async (t) => {
  const lazy = createDevLazyCompilation()
  const [{ destination }] = await lazy.rewrites()
  const config = { output: {}, plugins: [] }
  lazy.configure(config)
  const events = {}
  const hooks = Object.fromEntries(["watchRun", "afterDone", "failed", "watchClose", "shutdown"].map((name) => [name, {
    tap(_, run) { events[name] = run },
  }]))
  const batches = []
  config.plugins[0].apply({
    hooks,
    webpack: {
      lazyCompilationMiddleware: () => (req, res) => {
        batches.push(req.body)
        res.writeHead(200).end()
      },
    },
  })
  t.after(() => events.shutdown())
  events.watchRun()
  // Close one tab with all three requests queued. Synchronize with the
  // loopback server so the test cannot pass by aborting before delivery.
  const requests = channel("http.server.request.start")
  const received = Promise.withResolvers()
  const closed = Promise.withResolvers()
  let remaining = 3
  const observe = ({ request, response }) => {
    if (request.headers.host !== new URL(destination).host) return
    request.once("end", () => {
      if (--remaining === 0) received.resolve()
    })
    response.once("close", closed.resolve)
  }
  requests.subscribe(observe)
  t.after(() => requests.unsubscribe(observe))
  const controller = new AbortController()
  const post = (body, signal = t.signal) => fetch(destination, { method: "POST", body, signal })
  const responses = Promise.all([post("search\ncommon"), post("common\nhistory")])
  const abandoned = post("abandoned\ncommon", controller.signal)
  await received.promise
  controller.abort()
  await assert.rejects(abandoned, { name: "AbortError" })
  await closed.promise
  assert.deepEqual(batches, [])
  events.afterDone()
  assert.deepEqual((await responses).map((r) => r.status), [200, 200])
  assert.equal(batches.length, 1)
  assert.deepEqual(batches[0].sort(), ["common", "history", "search"])
})
