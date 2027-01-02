import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkDesktopImports } from "./check-desktop-imports.mjs"

test("checks the exported chunks, including lazy desktop imports in nested paths", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cognia-imports-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const chunks = join(root, "_next/static/chunks/app")
  mkdirSync(chunks, { recursive: true })
  assert.throws(() => checkDesktopImports(root), /No JavaScript chunks/)
  writeFileSync(
    join(chunks, "page.js"),
    'const example = `import("@tauri-apps/api/event")`;import("./desktop.js")'
  )
  writeFileSync(join(chunks, "page.js.map"), 'import("@tauri-apps/api/event")')
  assert.equal(checkDesktopImports(root), 1)
  writeFileSync(
    join(chunks, "desktop.js"),
    "void import(/* webpackIgnore: true */ '@tauri-apps/api/event')"
  )
  assert.throws(() => checkDesktopImports(root), /desktop\.js.*@tauri-apps\/api\/event/)
  writeFileSync(join(chunks, "desktop.js"), 'import { invoke } from "@tauri-apps/api/core"')
  assert.throws(() => checkDesktopImports(root), /desktop\.js.*@tauri-apps\/api\/core/)
  writeFileSync(
    join(chunks, "desktop.js"),
    'const moduleId = "@tauri-apps/api/event"; void import(/* webpackIgnore: true */ moduleId)'
  )
  assert.throws(() => checkDesktopImports(root), /desktop\.js.*@tauri-apps\/api\/event/)
  writeFileSync(
    join(chunks, "desktop.js"),
    'const moduleId = "@tauri-apps/api/event"; function load(moduleId) { return import(moduleId) }'
  )
  assert.equal(checkDesktopImports(root), 2)
})
