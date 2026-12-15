import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { devAsyncChunks } from "./dev-async-chunks.mjs"

const require = createRequire(import.meta.url)
const { webpack } = require("next/dist/compiled/webpack/webpack")

test("adding a second entry changes the runtime list without rewriting the first caller", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dev-async-chunks-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries({
    home: 'require("./already"); module.exports = [() => import("./one").then((m) => m.default), require("./caller")]',
    settings:
      'module.exports = [() => import("./two").then((m) => m.default), require("./caller")]',
    caller: 'module.exports = () => import("./already").then((m) => m.value)',
    already: "export const value = 39",
    one: 'import { value } from "./shared"; export default value + 1',
    two: 'import { value } from "./shared"; export default value + 2',
    shared: "export const value = 40",
  })) {
    writeFileSync(join(root, file + ".js"), text)
  }
  let initial
  for (const multi of [false, true]) {
    if (multi) {
      // Editing above the import must not invalidate the entire runtime.
      const file = join(root, "home.js")
      writeFileSync(file, "\n" + readFileSync(file, "utf8"))
    }
    const path = join(root, multi ? "both" : "first")
    const stats = await new Promise((resolve, reject) => {
      webpack(
        {
          context: root,
          entry: multi ? { home: "./home", settings: "./settings" } : { home: "./home" },
          target: "node",
          mode: "development",
          devtool: false,
          output: { path, library: { type: "commonjs2" } },
          plugins: [devAsyncChunks],
          optimization: {
            splitChunks: {
              cacheGroups: {
                shared: { name: "common", chunks: "async", minChunks: 2, minSize: 0 },
              },
            },
          },
        },
        (error, result) => (error ? reject(error) : resolve(result))
      )
    })
    assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }))
    const home = join(path, "home.js")
    const code = readFileSync(home, "utf8")
    const callers = code.match(/__webpack_require__\.cogniaImport\("[a-f0-9]+"\)/g)
    assert.equal(callers.length, 2, "even a target already present on the first route has a key")
    initial ??= callers
    assert.deepEqual(callers, initial)
    assert.equal(code.includes('"common"'), multi)
    const [loadOne, alreadyHere] = require(home)
    assert.equal(await loadOne(), 41)
    assert.equal(await alreadyHere(), 39)
    if (multi) {
      const [loadTwo, needsChunk] = require(join(path, "settings.js"))
      assert.equal(await loadTwo(), 42)
      assert.equal(await needsChunk(), 39)
    }
  }
})
