import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test } from "node:test"
import { compileFunction } from "node:vm"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import devCatalogLoader from "./dev-catalog-loader.mjs"

const root = new URL("../../", import.meta.url)
const require = createRequire(import.meta.url)
const read = (file) => readFileSync(new URL(file, root), "utf8")

// Use the actual consumers and count their JSON decodes. The loader only
// applies in dev, so a normal Jest import exercises the unprojected branch.
function consumer(file, jsonPath, data) {
  const { outputText } = ts.transpileModule(read(file), {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  })
  const exports = {}
  let decoded = 0
  compileFunction(outputText, ["exports", "require", "JSON"])(
    exports,
    (id) => (id === jsonPath ? data : require(id)),
    {
      parse: (text) => {
        decoded++
        return JSON.parse(text)
      },
    }
  )
  return { ...exports, decoded: () => decoded }
}

async function project(resourcePath, source = read(resourcePath)) {
  const code = devCatalogLoader.call({ resourcePath }, source)
  assert.ok(code.length < source.length)
  const { default: projected } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  )
  return projected
}

test("all generated icons retain SVG geometry and classes, decoded only on first lookup", async () => {
  const resource = "lib/icons/lucide-catalog.generated.json"
  const original = JSON.parse(read(resource))
  const load = (data) =>
    consumer("lib/icons/lucide-catalog.tsx", "./lucide-catalog.generated.json", data)
  const full = load(original)
  const dev = load(await project(resource))
  assert.equal(dev.getLucideIcon("unknown"), null)
  assert.equal(dev.decoded(), 0)
  for (const [name, entry] of Object.entries(original.entries)) {
    const count = dev.decoded()
    const icon = dev.getLucideIcon(name)
    assert.equal(icon, dev.getLucideIcon(name))
    assert.equal(dev.decoded(), count + entry.iconNode.length)
    assert.equal(
      renderToStaticMarkup(createElement(icon)),
      renderToStaticMarkup(createElement(full.getLucideIcon(name))),
      name
    )
  }
})

test("command policies decode by name and retain the complete protocol in order", async () => {
  const resource = "protocol/companion-commands.json"
  const original = JSON.parse(read(resource))
  const load = (data) =>
    consumer("lib/tauri/command-descriptors.ts", "@/protocol/companion-commands.json", data)
  const projected = await project(resource)
  const dev = load(projected)
  assert.equal(dev.COMPANION_CONTRACT_VERSION, original.contractVersion)
  assert.equal(dev.getCommandDescriptor("unknown"), undefined)
  assert.equal(dev.decoded(), 0)
  const git = original.commands.filter((command) => command.name.startsWith("git_"))
  assert.deepEqual(
    dev.getExecutionCommandNames("git_"),
    git.filter((c) => c.target === "execution").map((c) => c.name)
  )
  assert.equal(dev.decoded(), git.length)
  for (const command of original.commands) {
    const descriptor = dev.getCommandDescriptor(command.name)
    assert.deepEqual(descriptor, command)
    assert.ok(Object.isFrozen(descriptor))
    assert.equal(descriptor, dev.getCommandDescriptor(command.name))
  }
  assert.equal(dev.decoded(), original.commands.length)
  assert.deepEqual(dev.getCommandManifest(), original)
  assert.throws(
    () => load({ ...projected, rows: [...projected.rows, projected.rows[0]] }),
    /Duplicate companion command/
  )
})

test("browser icon imports keep Lucide factory data and component identity for every alias", async () => {
  const lucide = require("lucide-react")
  const resource = "lib/icons/lucide-catalog.generated.json"
  const catalog = consumer("lib/icons/lucide-catalog.tsx", "./lucide-catalog.generated.json", await project(resource))
  const adapter = { exports: {} }
  compileFunction(read("scripts/build/dev-lucide-icons.cjs"), ["module", "require"])(
    adapter,
    (id) => id === "@/lib/icons/lucide-catalog" ? catalog : require(id)
  )
  assert.equal(catalog.decoded(), 0)
  assert.equal(adapter.exports.Icon, undefined)
  const seen = new Map()
  for (const name of catalog.getLucideExportNames()) {
    const component = adapter.exports[name]
    const expected = lucide[name]
    assert.equal(component.displayName, expected.displayName, name)
    assert.deepEqual(component.render({}, null).props.icon, expected.render({}, null).props.icon, name)
    if (seen.has(expected)) assert.equal(component, seen.get(expected), name)
    seen.set(expected, component)
  }
  assert.equal(seen.size, Object.keys(lucide.icons).length)
})
