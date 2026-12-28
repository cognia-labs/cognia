import assert from "node:assert/strict"
import { availableParallelism } from "node:os"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { loadBindings } from "next/dist/build/swc/index.js"
import webpackSources from "next/dist/compiled/webpack-sources3/index.js"
import { NextMinifyPlugin } from "./next-minify-plugin.mjs"

const { RawSource } = webpackSources

async function run(files, { onRead, onWrite, ...options } = { isServer: false }) {
  await loadBindings()
  const assets = Object.fromEntries(
    Object.entries(files).map(([file, code]) => {
      const source = new RawSource(code)
      const read = () => (onRead?.(), code)
      return [file, onRead ? { source: read } : source]
    })
  )
  const info = { "done.js": { minimized: true } }
  let optimize
  const compilation = {
    hooks: { processAssets: { tapPromise: (tap, fn) => (optimize = { ...tap, fn }) } },
    getAsset: (file) => ({ info: info[file] ?? {} }),
    updateAsset: (file, source, next) => {
      onWrite?.()
      assets[file] = source
      info[file] = next
    },
  }
  new NextMinifyPlugin(options).apply({
    webpack: { Compilation: { PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE: 400 }, sources: { RawSource } },
    hooks: { thisCompilation: { tap: (_name, fn) => fn(compilation) } },
  })
  assert.equal(optimize.stage, 400)
  await optimize.fn(assets)
  return { code: (file) => assets[file].source(), info }
}

test("template literals keep the characters that Rspack's minifier changes", async () => {
  // A NUL before a digit, and a backslash and x after a hex escape.
  for (const template of ["`\\x000`", "`\\x14\\\\x41`"]) {
    const source = `self.wasm = ${template}`
    const { code } = await run({ "a.js": source })
    const value = (script) => runInNewContext(`${script};self.wasm`, { self: {} })
    assert.equal(value(code("a.js")), value(source))
  }
})

test("only scripts that are not minified yet are minified", async () => {
  const long = "/* note */ function f(argument) { return argument + 1 }; self.f = f"
  const { code, info } = await run({ "a.js": long, "done.js": long, "a.css": "a { color: red }" })
  assert.ok(code("a.js").length < long.length / 1.5)
  assert.deepEqual(info["a.js"], { minimized: true })
  assert.equal(code("done.js"), long)
  assert.equal(code("a.css"), "a { color: red }")
})

test("scripts are read a few at a time", async () => {
  let open = 0
  let most = 0
  const files = Object.fromEntries(
    Array.from({ length: availableParallelism() * 3 }, (_, i) => [`${i}.js`, `self.n = ${i}`])
  )
  const { code } = await run(files, {
    isServer: false,
    onRead: () => (most = Math.max(most, ++open)),
    onWrite: () => (open -= 1),
  })
  assert.ok(most <= availableParallelism(), `${most} at once`)
  for (const [i, file] of Object.keys(files).entries()) assert.match(code(file), RegExp(`=${i};?$`))
})

test("a script that does not parse fails the build", async () => {
  await assert.rejects(run({ "a.js": "const = 1" }))
})
