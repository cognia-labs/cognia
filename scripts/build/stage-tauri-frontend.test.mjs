import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildExclusionContext,
  isExcludedTauriFrontendPath,
  stageTauriFrontend,
} from "./stage-tauri-frontend.mjs"

function webIndexHtml(overrides = {}) {
  const identity = {
    version: "0.1.0",
    commit: "deadbeef",
    builtAt: null,
    variant: "web",
    e2e: false,
    ...overrides,
  }
  const escaped = JSON.stringify(identity).replace(/"/g, "&quot;")
  return `<!DOCTYPE html><html><head><meta name="cognia-build" content="${escaped}"/></head></html>`
}

function writeFiles(root, map) {
  for (const [rel, content] of Object.entries(map)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
}

test("stages valid web export, prunes verified duplicate plugin mirrors & PWA artifacts, and preserves /plugins route files", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage-tauri-frontend-test-"))
  try {
    const sourceDir = path.join(tmp, "out")
    const outDir = path.join(tmp, "frontend-dist")
    writeFiles(sourceDir, {
      "index.html": webIndexHtml(),
      "_next/static/chunks/app.js": "console.log(1)",
      // Next.js `/plugins` route files — MUST be preserved.
      "plugins/__next._tree.txt": "tree",
      "plugins/__next.plugins.__PAGE__.txt": "page",
      "plugins/.DS_Store": "finder",
      // Duplicated plugin mirror — has matching `_cognia/builtin-plugins/<id>/resources/`.
      "plugins/cognia-pdf/dist/index.js": "duplicate-plugin-code",
      "_cognia/builtin-plugins/cognia-pdf/resources/dist/index.js": "canonical-plugin-code",
      // Non-duplicated subdirectory under `plugins/` — MUST be preserved.
      "plugins/unmirrored-route/index.html": "<html>keep</html>",
      // PWA artifacts & build markers — excluded.
      "sw.js": "service-worker",
      "sw.js.map": "sourcemap",
      "swe-worker-abc123.js": "worker",
      "monaco/vs/.monaco-version": "0.52.0",
      "monaco/vs/editor.js": "monaco-runtime",
      // Non-runtime posters — excluded.
      "marketing/cognia-posters/01.png": "poster-bytes",
      // Legacy PNG icons excluded only when WebP exists.
      "icons/cognia-mobile-spots/png/chat.png": "legacy-png",
      "icons/cognia-mobile-spots/webp/chat.webp": "runtime-webp",
      "icons/cognia-agent-team/png/coder.png": "legacy-avatar-png",
      "icons/cognia-agent-team/webp/coder.webp": "runtime-avatar-webp",
    })

    const result = await stageTauriFrontend({ root: tmp, sourceDir, outDir, quiet: true })
    assert.deepEqual(result.duplicatePluginMirrors, ["cognia-pdf"])
    assert.ok(result.prunedFiles >= 8)

    // Preserved runtime assets and Next.js `/plugins` route payloads.
    assert.equal(fs.readFileSync(path.join(outDir, "plugins/__next._tree.txt"), "utf8"), "tree")
    assert.equal(
      fs.readFileSync(path.join(outDir, "plugins/__next.plugins.__PAGE__.txt"), "utf8"),
      "page"
    )
    assert.equal(
      fs.readFileSync(path.join(outDir, "plugins/unmirrored-route/index.html"), "utf8"),
      "<html>keep</html>"
    )
    assert.equal(
      fs.readFileSync(
        path.join(outDir, "_cognia/builtin-plugins/cognia-pdf/resources/dist/index.js"),
        "utf8"
      ),
      "canonical-plugin-code"
    )
    assert.equal(fs.readFileSync(path.join(outDir, "monaco/vs/editor.js"), "utf8"), "monaco-runtime")
    assert.equal(
      fs.readFileSync(path.join(outDir, "icons/cognia-mobile-spots/webp/chat.webp"), "utf8"),
      "runtime-webp"
    )

    // Excluded duplicates & non-desktop files.
    for (const excluded of [
      "plugins/.DS_Store",
      "plugins/cognia-pdf/dist/index.js",
      "sw.js",
      "sw.js.map",
      "swe-worker-abc123.js",
      "monaco/vs/.monaco-version",
      "marketing/cognia-posters/01.png",
      "icons/cognia-mobile-spots/png/chat.png",
      "icons/cognia-agent-team/png/coder.png",
    ]) {
      assert.equal(fs.existsSync(path.join(outDir, excluded)), false, `should exclude ${excluded}`)
    }

    // Source `out/` must remain completely untouched for Web deployments.
    assert.equal(fs.existsSync(path.join(sourceDir, "sw.js")), true)
    assert.equal(fs.existsSync(path.join(sourceDir, "plugins/cognia-pdf/dist/index.js")), true)

    // Re-staging replaces stale files cleanly.
    fs.writeFileSync(path.join(outDir, "stale.txt"), "old")
    await stageTauriFrontend({ root: tmp, sourceDir, outDir, quiet: true })
    assert.equal(fs.existsSync(path.join(outDir, "stale.txt")), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("keeps icon PNGs if their WebP replacement directory is absent", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage-tauri-frontend-keep-png-"))
  try {
    const sourceDir = path.join(tmp, "out")
    const outDir = path.join(tmp, "frontend-dist")
    writeFiles(sourceDir, {
      "index.html": webIndexHtml(),
      "icons/cognia-mobile-spots/png/chat.png": "png-only",
    })
    const ctx = buildExclusionContext(sourceDir)
    assert.equal(isExcludedTauriFrontendPath("icons/cognia-mobile-spots/png/chat.png", ctx), false)
    await stageTauriFrontend({ root: tmp, sourceDir, outDir, quiet: true })
    assert.equal(fs.existsSync(path.join(outDir, "icons/cognia-mobile-spots/png/chat.png")), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("refuses invalid, mobile, E2E, or profiling source exports", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stage-tauri-frontend-reject-"))
  try {
    const sourceDir = path.join(tmp, "out")
    const outDir = path.join(tmp, "frontend-dist")
    writeFiles(sourceDir, {
      "index.html": webIndexHtml({ variant: "mobile" }),
    })
    await assert.rejects(
      stageTauriFrontend({ root: tmp, sourceDir, outDir, quiet: true }),
      /invalid source export/
    )
    assert.equal(fs.existsSync(outDir), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("tauri.conf.json points frontendDist at resources/frontend-dist and stages it in beforeBuildCommand", () => {
  const tauriConf = JSON.parse(
    fs.readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8")
  )
  assert.equal(tauriConf.build.frontendDist, "resources/frontend-dist")
  assert.match(tauriConf.build.beforeBuildCommand, /pnpm tauri:frontend:check && pnpm tauri:frontend:stage/)
})
