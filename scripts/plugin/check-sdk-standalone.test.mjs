// `node --test scripts/plugin/check-sdk-standalone.test.mjs`

import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  SDK_STANDALONE_BASELINE,
  checkSdkStandalone,
  findHostReferences,
  hostReferences,
  reachablePackages,
  writeSdkStandaloneBaseline,
} from "./check-sdk-standalone.mjs"

function repo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-standalone-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, ...relative.split("/"))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  fs.mkdirSync(path.join(root, "scripts/plugin"), { recursive: true })
  return root
}

const PKG = '{"name":"x"}'

test("host references are @/ specifiers and relative paths leaving the package", () => {
  const root = "/r/packages/plugin-sdk"
  const file = `${root}/src/api/x.ts`
  const source = `
    import type { A } from "@/types/plugin"
    export { b } from "@/lib/plugin/b"
    type C = import("@/lib/plugin/api/c").C
    jest.mock("@/stores/settings")
    import { d } from "../define/d"
    import catalog from "../../contract/catalog.json"
    import { e } from "../../../../scripts/e"
    import { f } from "@cognia/provider-types"
    // import { g } from "@/lib/commented-out"
  `
  assert.deepEqual(findHostReferences(source, file, root), [
    "@/types/plugin",
    "@/lib/plugin/b",
    "@/lib/plugin/api/c",
    "@/stores/settings",
    "../../../../scripts/e",
  ])
})

test("follows @cognia packages the roots reach, transitively", (t) => {
  const root = repo(t, {
    "packages/plugin-sdk/package.json": PKG,
    "packages/plugin-sdk/src/index.ts": 'export * from "@cognia/plugin-contract/types"',
    "packages/plugin-contract/package.json": PKG,
    "packages/plugin-contract/src/types.ts": 'import type { P } from "@cognia/provider-types"',
    "packages/provider-types/package.json": PKG,
    "packages/provider-types/src/index.ts": "export type P = 1",
    "packages/unrelated/package.json": PKG,
    "packages/unrelated/src/index.ts": 'import "@/lib/anything"',
  })
  assert.deepEqual(reachablePackages(root), [
    "packages/plugin-contract",
    "packages/plugin-sdk",
    "packages/provider-types",
  ])
  assert.deepEqual(hostReferences(root), [])
})

test("a reachable package's host references are listed once per occurrence", (t) => {
  const root = repo(t, {
    "packages/plugin-sdk/package.json": PKG,
    "packages/plugin-sdk/src/index.ts":
      'import type { A } from "@cognia/agent-config-types"\nimport type { B } from "@/types/b"',
    "packages/agent-config-types/package.json": PKG,
    "packages/agent-config-types/src/index.ts":
      'type M = import("@/types/memory").M\ntype N = import("@/types/n").N\ntype O = import("@/types/n").O',
  })
  assert.deepEqual(hostReferences(root), [
    "packages/agent-config-types/src/index.ts -> @/types/memory",
    "packages/agent-config-types/src/index.ts -> @/types/n",
    "packages/agent-config-types/src/index.ts -> @/types/n",
    "packages/plugin-sdk/src/index.ts -> @/types/b",
  ])
})

test("the baseline may only shrink, and a shrunk file must be recorded", (t) => {
  const root = repo(t, {
    "packages/plugin-sdk/package.json": PKG,
    "packages/plugin-sdk/src/a.ts": 'import "@/lib/a"\nimport "@/lib/b"',
    "packages/plugin-sdk/src/b.ts": 'import "@/lib/c"',
  })
  writeSdkStandaloneBaseline(root)
  assert.deepEqual(checkSdkStandalone(root), { regressed: [], stale: [], total: 3, files: 2 })

  fs.writeFileSync(path.join(root, "packages/plugin-sdk/src/c.ts"), 'import "@/lib/new"')
  assert.deepEqual(checkSdkStandalone(root).regressed, [
    "packages/plugin-sdk/src/c.ts -> @/lib/new: 1 occurrence(s), baseline 0",
  ])
  fs.rmSync(path.join(root, "packages/plugin-sdk/src/c.ts"))

  fs.writeFileSync(path.join(root, "packages/plugin-sdk/src/a.ts"), 'import "@/lib/a"')
  assert.deepEqual(checkSdkStandalone(root).stale, [
    "packages/plugin-sdk/src/a.ts -> @/lib/b: 0 occurrence(s), baseline 1",
  ])
  writeSdkStandaloneBaseline(root)
  const recorded = JSON.parse(fs.readFileSync(path.join(root, SDK_STANDALONE_BASELINE), "utf8"))
  assert.deepEqual(recorded.references, [
    "packages/plugin-sdk/src/a.ts -> @/lib/a",
    "packages/plugin-sdk/src/b.ts -> @/lib/c",
  ])
})

test("a file that swaps a baselined reference for another fails at the same count", (t) => {
  const root = repo(t, {
    "packages/plugin-sdk/package.json": PKG,
    "packages/plugin-sdk/src/a.ts": 'import "@/lib/a"\nimport "@/lib/a"',
  })
  writeSdkStandaloneBaseline(root)

  fs.writeFileSync(
    path.join(root, "packages/plugin-sdk/src/a.ts"),
    'import "@/lib/a"\nimport "@/lib/other"'
  )
  assert.deepEqual(checkSdkStandalone(root), {
    regressed: ["packages/plugin-sdk/src/a.ts -> @/lib/other: 1 occurrence(s), baseline 0"],
    stale: ["packages/plugin-sdk/src/a.ts -> @/lib/a: 1 occurrence(s), baseline 2"],
    total: 2,
    files: 1,
  })
})

test("a baseline that is not a list of references is refused", (t) => {
  const root = repo(t, {
    "packages/plugin-sdk/package.json": PKG,
    "packages/plugin-sdk/src/a.ts": 'import "@/lib/a"',
  })
  fs.writeFileSync(
    path.join(root, SDK_STANDALONE_BASELINE),
    JSON.stringify({ files: { "packages/plugin-sdk/src/a.ts": 1 } })
  )
  assert.throws(() => checkSdkStandalone(root), /"references" must be a list/)
})

test("dist and node_modules are not scanned", (t) => {
  const root = repo(t, {
    "packages/plugin-sdk/package.json": PKG,
    "packages/plugin-sdk/src/index.ts": "export const ok = 1",
    "packages/plugin-sdk/src/node_modules/x/index.js": 'require("@/lib/x")',
    "packages/plugin-sdk/dist/index.js": 'require("@/lib/x")',
  })
  assert.deepEqual(hostReferences(root), [])
})
