/** @jest-environment node */
// `.test.mjs` files are discovered by the jsdom project, but esbuild's
// TextEncoder realm invariant cannot hold there — pin this suite to node.
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "@jest/globals"
import JSZip from "jszip"
import { buildPlugin, evaluateBundle } from "./build.mjs"

const pluginRoot = dirname(fileURLToPath(import.meta.url))

test("the install ZIP carries a CommonJS entry that only needs host-shared modules", async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), "cognia-delivery-plugin-"))
  try {
    const { archivePath, entryPath, manifestPath } = await buildPlugin({
      outputDirectory,
      pack: true,
    })
    const archiveBytes = await readFile(archivePath)
    const archive = await JSZip.loadAsync(archiveBytes)
    assert.deepEqual(Object.keys(archive.files).sort(), [
      "README.md",
      "dist/index.js",
      "plugin.json",
    ])

    const manifest = JSON.parse(await archive.file("plugin.json").async("string"))
    assert.deepEqual(manifest, JSON.parse(await readFile(manifestPath, "utf8")))
    // The regenerated manifest is the committed one: the build is a fixed point.
    assert.deepEqual(manifest, JSON.parse(await readFile(join(pluginRoot, "plugin.json"), "utf8")))
    for (const runtime of Object.values(manifest.runtimeCompatibility)) {
      if (runtime.availability === "supported") assert.ok(archive.file(runtime.entrypoint))
    }

    const entry = await archive.file(manifest.main).async("string")
    assert.equal(entry, await readFile(entryPath, "utf8"))
    assert.ok(!entry.includes(pluginRoot), "install bundle must not embed the checkout path")
    // evaluateBundle throws for any require outside the host-shared set.
    const required = new Set()
    const pluginModule = evaluateBundle(entry, required)
    assert.deepEqual([...required].sort(), [
      "@cognia/plugin-sdk",
      "@cognia/plugin-sdk/api/i18n",
      "@cognia/plugin-ui",
      "react",
      "react/jsx-runtime",
    ])
    assert.deepEqual(JSON.parse(JSON.stringify(pluginModule.default.manifest)), manifest)
    assert.equal(typeof pluginModule.agenticDelivery, "function")
    assert.equal(typeof pluginModule.default.activate, "function")
    // Every view and slot contribution names an export of the one entry.
    for (const contribution of [...manifest.views, ...manifest.extensions]) {
      assert.equal(contribution.entry, manifest.main)
      assert.equal(typeof pluginModule[contribution.export], "function", contribution.export)
    }

    await buildPlugin({ outputDirectory, pack: true })
    assert.deepEqual(await readFile(archivePath), archiveBytes)
  } finally {
    await rm(outputDirectory, { recursive: true, force: true })
  }
})
