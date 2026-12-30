import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  MOBILE_ASSET_EXCLUSIONS,
  isExcludedMobileAsset,
  pruneMobileAssets,
} from "./mobile-assets.mjs"
import { sourceFingerprint, stampArtifact, verifyArtifact } from "./android-artifact.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))

async function put(directory, relative, contents = "fixture") {
  const file = path.join(directory, relative)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, contents)
}

test("only explicit authoring paths and unused alternate formats are excluded", () => {
  for (const relative of [
    "icons/cognia-mobile-spots/raw/expansion/templates.png",
    "icons/cognia-mobile-spots/qa/index.html",
    "icons/cognia-mobile-spots/png/chat.png",
    "icons/cognia-mobile-spots/png/templates.png",
    "icons/cognia-agent-team/raw/concept-sheet.png",
    "icons/cognia-agent-team/qa/contact-sheet-magenta.png",
    "icons/cognia-agent-team/png/coder.png",
    "icons/cognia-agent-team/contact-sheet-transparent.png",
    "sw.js",
    "sw.js.map",
  ])
    assert.equal(isExcludedMobileAsset(relative), true, relative)
  for (const relative of [
    "icons/cognia-mobile-spots/webp/chat.webp",
    "icons/cognia-mobile-spots/webp/templates.webp",
    "icons/cognia-agent-team/webp/coder.webp",
    "icons/cognia-mobile-spots/icon-manifest.json",
    "icons/cognia-mobile-spots/style-spec.json",
    "icons/cognia-agent-team/contact-sheet-transparent.png.backup",
    "icons/cognia-agent-team/raw-future/icon.png",
    "icons/icon-512.png",
    "plugins/cognia-material-icon-theme/icons/qa.svg",
    "plugins/__next._tree.txt",
    "monaco/vs/editor.js",
    "plugins/custom-sw.js",
    "sw.js.backup",
  ])
    assert.equal(isExcludedMobileAsset(relative), false, relative)
  for (const relative of ["", "/icons/file", "../file", "a/../file", "a\\file", "a//file"])
    assert.throws(() => isExcludedMobileAsset(relative), /Invalid/)
})

test("every current mobile icon and agent avatar runtime asset remains available", async () => {
  const manifest = JSON.parse(
    await readFile(path.join(root, "public/icons/cognia-mobile-spots/icon-manifest.json"), "utf8")
  )
  // Counts come from the manifest, not from literals that every new icon
  // breaks; what must hold is that the manifest is coherent and every icon it
  // selects ships (checked file by file below).
  const names = manifest.icons.map(({ name }) => name)
  assert.ok(names.length > 0)
  assert.equal(new Set(names).size, names.length, "icon names are unique")
  assert.equal(new Set(manifest.runtimeFormats.webp).size, manifest.runtimeFormats.webp.length)
  for (const name of manifest.runtimeFormats.webp)
    assert.ok(names.includes(name), `webp runtime format names a listed icon: ${name}`)
  for (const { name } of manifest.icons) {
    const format = manifest.runtimeFormats.webp.includes(name)
      ? "webp"
      : manifest.runtimeFormats.default
    const relative = `icons/cognia-mobile-spots/${format}/${name}.${format}`
    assert.equal(isExcludedMobileAsset(relative), false, relative)
    assert.ok((await stat(path.join(root, "public", relative))).isFile(), relative)
    assert.equal(
      isExcludedMobileAsset(`icons/cognia-mobile-spots/png/${name}.png`),
      format === "webp"
    )
  }
  const cases = [
    ["lib/squads/avatar.ts", "AGENT_TEAM_AVATAR_IDS", "icons/cognia-agent-team/webp", "webp"],
  ]
  for (const [sourceFile, constant, prefix, extension] of cases) {
    const source = await readFile(path.join(root, sourceFile), "utf8")
    const list = source.match(new RegExp(`export const ${constant} = \\[([\\s\\S]*?)\\] as const`))
    assert.ok(list, `runtime inventory ${constant}`)
    assert.ok(source.includes(`/${prefix}/`), "review policy if runtime format changes")
    const names = [...list[1].matchAll(/"([a-z-]+)"/g)].map((match) => match[1])
    assert.ok(names.length > 0)
    for (const name of names) {
      const relative = `${prefix}/${name}.${extension}`
      assert.equal(isExcludedMobileAsset(relative), false)
      assert.ok((await stat(path.join(root, "public", relative))).isFile(), relative)
    }
    for (const name of await readdir(path.join(root, "public", prefix)))
      assert.equal(isExcludedMobileAsset(`${prefix}/${name}`), false)
  }
})

test("authoring artwork stays outside public while provenance and QA assets resolve", async () => {
  const authoringPaths = MOBILE_ASSET_EXCLUSIONS.filter((relative) =>
    /\/(?:raw|qa)\/$|\/contact-sheet[^/]*$/.test(relative)
  )
  assert.equal(authoringPaths.length, 5)
  for (const relative of authoringPaths) {
    await assert.rejects(stat(path.join(root, "public", relative)), { code: "ENOENT" })
    await stat(path.join(root, "assets", relative))
  }
  const manifestDirectory = path.join(root, "public/icons/cognia-mobile-spots")
  const manifest = JSON.parse(await readFile(path.join(manifestDirectory, "icon-manifest.json")))
  assert.equal(manifest.sourceRoot, "../../../assets/icons/cognia-mobile-spots")
  for (const icon of manifest.icons) {
    if (icon.source)
      assert.ok(
        (await stat(path.join(manifestDirectory, manifest.sourceRoot, icon.source))).isFile()
      )
  }
  const previewDirectory = path.join(root, "assets/icons/cognia-mobile-spots/qa")
  const preview = await readFile(path.join(previewDirectory, "index.html"), "utf8")
  const images = [...preview.matchAll(/<img\s+src="([^"]+)"/g)]
  assert.equal(images.length, manifest.icons.length)
  for (const [, src] of images)
    assert.ok((await stat(path.resolve(previewDirectory, src))).isFile(), src)
})

test("pruning is idempotent and the filtered export passes artifact integrity verification", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cognia-mobile-assets-"))
  try {
    await put(directory, "index.html", '<img src="/icons/cognia-mobile-spots/webp/chat.webp">')
    await put(directory, "icons/cognia-mobile-spots/webp/chat.webp")
    await put(directory, "icons/cognia-agent-team/webp/coder.webp")
    await put(directory, "icons/cognia-mobile-spots/raw/concept.png", "large raw")
    await put(directory, "icons/cognia-mobile-spots/png/templates.png", "alternate")
    await put(directory, "icons/cognia-mobile-spots/webp/templates.webp", "preferred")
    await put(
      directory,
      "icons/cognia-mobile-spots/icon-manifest.json",
      '{"source":"raw/concept.png"}'
    )
    await put(
      directory,
      "icons/cognia-mobile-spots/expansion-prompts.json",
      '{"reference":"assets/icons/cognia-mobile-spots/png/templates.png"}'
    )
    await put(directory, "plugins/__next._tree.txt", "route")
    await put(directory, "sw.js", 'precache("/icons/cognia-mobile-spots/png/templates.png")')
    assert.deepEqual(await pruneMobileAssets(directory), {
      removedFiles: 3,
      removedBytes:
        18 + Buffer.byteLength('precache("/icons/cognia-mobile-spots/png/templates.png")'),
    })
    assert.deepEqual(await pruneMobileAssets(directory), { removedFiles: 0, removedBytes: 0 })
    assert.equal(await readFile(path.join(directory, "plugins/__next._tree.txt"), "utf8"), "route")
    const artifact = await stampArtifact(directory, "inputs")
    assert.equal(Object.keys(artifact.files).length, 7)
    await verifyArtifact(directory, "inputs")
    await assert.rejects(pruneMobileAssets(directory), /stamped/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a missing WebP replacement refuses pruning without deleting its PNG", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cognia-mobile-missing-webp-"))
  try {
    await put(directory, "index.html", "page")
    await put(directory, "icons/cognia-mobile-spots/png/templates.png", "original")
    await assert.rejects(pruneMobileAssets(directory), /missing replacement asset.*templates.webp/)
    assert.equal(
      await readFile(path.join(directory, "icons/cognia-mobile-spots/png/templates.png"), "utf8"),
      "original"
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("every selected runtime path survives pruning while only the PNGs replaced by WebP disappear", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cognia-mobile-icon-inventory-"))
  try {
    const manifest = JSON.parse(
      await readFile(path.join(root, "public/icons/cognia-mobile-spots/icon-manifest.json"), "utf8")
    )
    const selected = []
    for (const { name } of manifest.icons) {
      await put(directory, `icons/cognia-mobile-spots/png/${name}.png`)
      const format = manifest.runtimeFormats.webp.includes(name) ? "webp" : "png"
      if (format === "webp") await put(directory, `icons/cognia-mobile-spots/webp/${name}.webp`)
      selected.push(`icons/cognia-mobile-spots/${format}/${name}.${format}`)
    }
    await put(directory, "index.html", selected.map((file) => `<img src="/${file}">`).join(""))
    const result = await pruneMobileAssets(directory)
    assert.equal(result.removedFiles, manifest.runtimeFormats.webp.length)
    assert.equal(selected.length, manifest.icons.length)
    for (const relative of selected)
      assert.equal(await readFile(path.join(directory, relative), "utf8"), "fixture")
    await stampArtifact(directory, "inputs")
    await verifyArtifact(directory, "inputs")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

for (const [file, source] of [
  ["index.html", '<img src="/icons/cognia-mobile-spots/png/templates.png">'],
  ["_next/static/chunks/app.js", 'const base = "/icons/cognia-mobile-spots/png/"'],
  ["index.txt", '"icons\\/cognia-mobile-spots\\/png\\/templates.png"'],
  ["runtime.json", '{"image":"/icons/cognia-mobile-spots/png/templates.png"}'],
  ["_next/static/sw-registration.js", 'navigator.serviceWorker.register("/sw.js")'],
]) {
  test(`runtime references in ${file} refuse pruning before deleting any asset`, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "cognia-mobile-reference-"))
    try {
      await put(directory, "index.html", "page")
      await put(directory, "icons/cognia-mobile-spots/png/templates.png", "keep on failure")
      await put(directory, "icons/cognia-mobile-spots/webp/templates.webp", "preferred")
      await put(directory, file, source)
      await assert.rejects(pruneMobileAssets(directory), /runtime asset reference/)
      assert.equal(
        await readFile(path.join(directory, "icons/cognia-mobile-spots/png/templates.png"), "utf8"),
        "keep on failure"
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test("missing export and symlink paths fail without changing source files", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cognia-mobile-symlink-"))
  try {
    const source = path.join(directory, "public")
    const output = path.join(directory, "out")
    await mkdir(source)
    await mkdir(output)
    await assert.rejects(pruneMobileAssets(output), /missing index/)
    await put(output, "index.html")
    await put(source, "keep.png", "source")
    await symlink(source, path.join(output, "icons"), "dir")
    await assert.rejects(pruneMobileAssets(output), /symlink/)
    assert.equal(await readFile(path.join(source, "keep.png"), "utf8"), "source")
    await symlink(output, path.join(directory, "linked"), "dir")
    await assert.rejects(pruneMobileAssets(path.join(directory, "linked")), /real directory/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("source fingerprints retain relocated authoring inputs referenced by generation manifests", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cognia-mobile-input-policy-"))
  try {
    const relative = "assets/icons/cognia-mobile-spots/raw/concept.png"
    await put(directory, relative, "first")
    const run = async () => `${relative}\0`
    const before = await sourceFingerprint(directory, run, {})
    await put(directory, relative, "changed")
    assert.notEqual(await sourceFingerprint(directory, run, {}), before)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("Monaco generation marker is excluded while its runtime stays packaged", () => {
  assert.equal(isExcludedMobileAsset("monaco/vs/.monaco-version"), true)
  assert.equal(isExcludedMobileAsset("monaco/vs/loader.js"), false)
})

test("mobile removes only identical built-in mirrors and preserves plugin routes and unique assets", async (t) => {
  const output = await mkdtemp(path.join(os.tmpdir(), "mobile-plugin-copy-"))
  t.after(() => rm(output, { recursive: true, force: true }))
  await put(output, "index.html")
  await put(output, "plugins/index.html")
  const mirror = "plugins/cognia-material-icon-theme/icons"
  const canonical = "_cognia/builtin-plugins/cognia-material-icon-theme/resources/icons"
  await put(output, mirror + "/a.svg")
  await put(output, canonical + "/a.svg")
  await put(output, mirror + "/b.svg")
  await put(output, canonical + "/b.svg", "different")
  await put(output, mirror + "/c.svg")
  await pruneMobileAssets(output)
  await assert.rejects(stat(path.join(output, mirror + "/a.svg")), { code: "ENOENT" })
  for (const file of [canonical + "/a.svg", mirror + "/b.svg", mirror + "/c.svg", "plugins/index.html"])
    assert.equal(await readFile(path.join(output, file), "utf8"), "fixture")
})

test("mobile prunes legacy clones only against a byte-identical staged sibling from the same receipt", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mobile-alias-mirror-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = path.join(root, "out")
  const id = "cognia-material-icon-theme"
  const logical = `${id}/resources/icons`
  const legacy = `plugins/${id}/icons`
  await put(output, "index.html")
  await put(output, `_cognia/builtin-plugins/${logical}/original.clone.svg`)
  await put(output, `${legacy}/other.clone.svg`)
  await put(output, `${legacy}/different.clone.svg`, "different")
  await put(output, `${legacy}/unique.clone.svg`)
  await put(
    root,
    ".cache/plugin-artifact-access/receipt.json",
    JSON.stringify({
      mobile: true,
      mobileResources: {
        files: {
          [`${logical}/other.clone.svg`]: `${logical}/original.clone.svg`,
          [`${logical}/different.clone.svg`]: `${logical}/original.clone.svg`,
        },
      },
    })
  )
  assert.deepEqual(await pruneMobileAssets(output), { removedFiles: 1, removedBytes: 7 })
  await assert.rejects(stat(path.join(output, legacy, "other.clone.svg")), { code: "ENOENT" })
  assert.equal(
    await readFile(path.join(output, legacy, "different.clone.svg"), "utf8"),
    "different"
  )
  assert.equal(await readFile(path.join(output, legacy, "unique.clone.svg"), "utf8"), "fixture")
})

test("Web export shares identical files without breaking old plugin URLs", async (t) => {
  const { compactPluginMirrors } = await import("../../scripts/build/plugin-mirrors.mjs")
  const output = await mkdtemp(path.join(os.tmpdir(), "web-plugin-links-"))
  t.after(() => rm(output, { recursive: true, force: true }))
  const mirror = "plugins/cognia-material-icon-theme/icons/a.svg"
  const canonical = "_cognia/builtin-plugins/cognia-material-icon-theme/resources/icons/a.svg"
  for (const file of [mirror, canonical]) await put(output, file)
  assert.deepEqual(compactPluginMirrors(output), { files: 1, bytes: 7 })
  assert.equal((await stat(path.join(output, mirror))).ino, (await stat(path.join(output, canonical))).ino)
  assert.equal(await readFile(path.join(output, mirror), "utf8"), "fixture")
  assert.equal(compactPluginMirrors(output).files, 0)
})

test("native data files, provider adapters and selected plugin inputs invalidate mobile output", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mobile-external-inputs-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const paths = ["crates/cognia-bootstrap-agent/standalone/presets.json",
    "crates/cognia-files/fixtures/sensitive-paths.json", "src-tauri/wit/cognia-plugin.wit",
    "integrations/cognia-plugins.json", "sidecar/src/providers/siwc-fetch.ts",
    "sidecar/src/providers/siwc-language-model.ts"]
  const digest = () => sourceFingerprint(root, async () => paths.join("\0"), {})
  for (const name of paths) {
    const before = await digest()
    await put(root, name)
    assert.notEqual(await digest(), before, name)
  }
  const receipt = ".cache/plugin-artifact-access/receipt.json"
  await put(root, receipt, JSON.stringify({ mobile: true, artifactSha256: "a" }))
  const before = await digest()
  await put(root, receipt, JSON.stringify({ mobile: true, artifactSha256: "a", immutableDir: "elsewhere" }))
  assert.equal(await digest(), before)
  await put(root, receipt, JSON.stringify({ mobile: true, artifactSha256: "b" }))
  assert.notEqual(await digest(), before)
})
