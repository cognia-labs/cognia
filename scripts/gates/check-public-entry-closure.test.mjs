import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { createContext } from "./convergence/counter.mjs"
import {
  closureViolations,
  FORBIDDEN,
  forbiddenRule,
  publicEntries,
  staticClosure,
  WINDOW_FORBIDDEN,
  windowEntries,
} from "./check-public-entry-closure.mjs"

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), "public-entry-closure-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source)
  }
  return createContext(root)
}

test("names the forbidden modules, with the one initializer a public page may load", () => {
  assert.equal(
    forbiddenRule("components/runtime/app-runtime.tsx")?.reason,
    "the application runtime"
  )
  assert.equal(forbiddenRule("components/shell/platform-shell.tsx")?.reason, "the platform chrome")
  assert.equal(forbiddenRule("lib/db/schema.ts")?.reason, "the app database")
  assert.ok(forbiddenRule("stores/settings/settings-store.ts"))
  assert.ok(forbiddenRule("components/providers/initializers/plugin-initializer.tsx"))
  assert.equal(forbiddenRule("components/providers/initializers/web-vitals-reporter.tsx"), null)
  assert.equal(forbiddenRule("components/providers/full-messages-gate.tsx"), null)
  assert.equal(forbiddenRule("components/runtime/lightweight-route-shell.tsx"), null)
})

test("collects the root files and every route file of the public groups", (t) => {
  const ctx = fixture(t, {
    "app/layout.tsx": "export default function L() { return null }",
    "app/not-found.tsx": "export default function N() { return null }",
    "app/(public)/layout.tsx": "export default function P() { return null }",
    "app/(public)/status/page.tsx": "export default function S() { return null }",
    "app/(public)/status/page.test.tsx": "",
    "app/(public)/status/status-view.tsx": "export function V() { return null }",
    "app/(app)/settings/page.tsx": "export default function A() { return null }",
  })
  assert.deepEqual(publicEntries(ctx), [
    "app/layout.tsx",
    "app/not-found.tsx",
    "app/(public)/layout.tsx",
    "app/(public)/status/page.tsx",
  ])
})

test("each secondary WebView has its own route outside the main application layout", () => {
  const ctx = createContext()
  const entries = windowEntries(ctx)
  assert.ok(entries.includes("app/(window)/layout.tsx"))
  for (const route of [
    "chat-copilot",
    "island",
    "pet-overlay",
    "pet-popup",
    "recorder-controller",
    "selection-toolbar",
    "selection-toolbar/region-picker",
    "tray-panel",
    "usage-dock",
  ]) {
    assert.ok(entries.includes(`app/(window)/${route}/page.tsx`), route)
    assert.equal(ctx.exists(`app/(app)/${route}/page.tsx`), false, route)
    assert.ok(ctx.exists(`app/(window)/${route}/route-body.mobile.tsx`), route)
  }
  assert.deepEqual(closureViolations(ctx, entries, WINDOW_FORBIDDEN), [])
})

test("window entries hydrate settings without pulling in the main development frame", (t) => {
  const ctx = fixture(t, {
    "app/(window)/layout.tsx": [
      'import "@/stores/settings/settings-store"',
      'import "../(app)/app-frame.dev"',
    ].join("\n"),
    "stores/settings/settings-store.ts": 'import "@/lib/db/schema"',
    "lib/db/schema.ts": "export const getDb = () => null",
    "app/(app)/app-frame.dev.tsx": 'export const Frame = () => import("./app-frame")',
  })
  const violations = closureViolations(ctx, windowEntries(ctx), WINDOW_FORBIDDEN)
  assert.deepEqual(
    violations.map((v) => v.file),
    ["app/(app)/app-frame.dev.tsx"]
  )
  assert.ok(forbiddenRule("components/shell/platform-shell.tsx", WINDOW_FORBIDDEN))
  assert.ok(
    forbiddenRule(
      "components/providers/initializers/plugin-runtime-initializer.tsx",
      WINDOW_FORBIDDEN
    )
  )
  assert.ok(forbiddenRule("components/shell/navigation-icon.tsx", FORBIDDEN))
})

test("reports the shortest static chain from an entry to the runtime", (t) => {
  const ctx = fixture(t, {
    "app/(public)/status/page.tsx": `import { Row } from "./row"\nexport default Row`,
    "app/(public)/status/row.tsx": `import { useSettingsStore } from "@/stores/settings/settings-store"\nexport const Row = () => useSettingsStore`,
    "stores/settings/settings-store.ts": `import { getDb } from "@/lib/db/schema"\nexport const useSettingsStore = getDb`,
    "lib/db/schema.ts": "export const getDb = () => null",
  })
  const violations = closureViolations(ctx, publicEntries(ctx))
  assert.equal(violations.length, 1)
  assert.deepEqual(violations[0].chain, [
    "app/(public)/status/page.tsx",
    "app/(public)/status/row.tsx",
    "stores/settings/settings-store.ts",
  ])
  assert.match(violations[0].reason, /settings store/)
})

test("treats import() as a loading boundary and require() as static", (t) => {
  const ctx = fixture(t, {
    "app/not-found.tsx": [
      `import dynamic from "next/dynamic"`,
      `const Frame = dynamic(() => import("@/components/runtime/app-runtime"))`,
      `export default Frame`,
    ].join("\n"),
    "app/global-error.tsx": `const shell = require("@/components/shell/platform-shell")\nexport default shell`,
    "components/runtime/app-runtime.tsx": "export default function R() { return null }",
    "components/shell/platform-shell.tsx": "export default function S() { return null }",
  })
  const violations = closureViolations(ctx, publicEntries(ctx))
  assert.deepEqual(
    violations.map((violation) => [violation.entry, violation.file]),
    [["app/global-error.tsx", "components/shell/platform-shell.tsx"]]
  )
})

test("staticClosure lists every statically reached file once, stopping at import()", (t) => {
  const ctx = fixture(t, {
    "app/(public)/layout.tsx": `import { A } from "./a"\nimport { B } from "./b"\nexport { A, B }`,
    "app/(public)/a.tsx": `import { B } from "./b"\nexport const A = B`,
    "app/(public)/b.tsx": `export const B = () => import("./lazy")`,
    "app/(public)/lazy.tsx": "export default 1",
  })
  assert.deepEqual(staticClosure(ctx, ["app/(public)/layout.tsx"]), [
    "app/(public)/a.tsx",
    "app/(public)/b.tsx",
    "app/(public)/layout.tsx",
  ])
})

test("skips type-only imports, which carry no code", (t) => {
  const ctx = fixture(t, {
    "app/(public)/layout.tsx": `import type { Row } from "@/lib/db/schema"\nexport type L = Row`,
    "lib/db/schema.ts": "export type Row = { id: string }",
  })
  assert.deepEqual(closureViolations(ctx, publicEntries(ctx)), [])
})

test("the real tree: public entries exist and reach no application runtime module", () => {
  const ctx = createContext()
  const entries = publicEntries(ctx)
  for (const file of [
    "app/layout.tsx",
    "app/not-found.tsx",
    "app/(public)/layout.tsx",
    "app/(public)/share/view/page.tsx",
    "components/share/payload-view.tsx",
    "app/(public)/status/page.tsx",
    "app/(public)/logto/callback/page.tsx",
    "app/(public)/plugin-auth/callback/page.tsx",
  ]) {
    assert.ok(entries.includes(file), `${file} should be a public entry`)
  }
  const violations = closureViolations(ctx, entries, FORBIDDEN)
  assert.deepEqual(
    violations.map((violation) => violation.chain.join(" → ")),
    [],
    "a public entry imports the application runtime statically"
  )
})
