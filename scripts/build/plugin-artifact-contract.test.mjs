import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  analyzePluginChunk,
  createProductProfile,
  readHostAuthoringAbi,
  readHostAuthoringIdentity,
  readProductProfile,
  resolveHostAuthoringIdentity,
  verifyAuthoringCompatibility,
  verifyStagedPluginArtifactContract,
  AUTHORING_KIT_PIN,
  EARLIER_WIT_CONTRACTS,
  PRODUCT_PROFILE_FILE,
  valueSha256,
} from "./plugin-artifact-contract.mjs"

test("profile export makes plugin identity explicit and detects later Host policy drift without source reads", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-profile-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const files = {
    "lib/plugin/distribution/browser-builtins.json": '["example"]',
    "lib/plugin/distribution/distribution.json": '{"bundled":{},"devOnly":{}}',
    "plugins/example/plugin.json": '{"id":"actual-id","type":"frontend"}',
  }
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), content)
  }
  const profile = createProductProfile({ root })
  assert.deepEqual(profile.browser, [{ directory: "example", id: "actual-id" }])
  fs.writeFileSync(path.join(root, PRODUCT_PROFILE_FILE), JSON.stringify(profile))
  fs.rmSync(path.join(root, "plugins"), { recursive: true })
  assert.deepEqual(readProductProfile(root), profile)
  fs.writeFileSync(path.join(root, "lib/plugin/distribution/browser-builtins.json"), "[]")
  assert.throws(() => readProductProfile(root), /Host browser profile mismatch/)
})

test("canonical identity ignores object key order while preserving ordered profile selection", () => {
  assert.equal(valueSha256({ a: 1, b: 2 }), valueSha256({ b: 2, a: 1 }))
  assert.notEqual(valueSha256(["a", "b"]), valueSha256(["b", "a"]))
})

const entry = (version) => ({ specifier: version.replace(/\(.*$/, ""), version })
/** A pnpm lock (JSON is valid YAML) for the fixture Host; `edit` adjusts it. */
function hostLock(edit = (lock) => lock) {
  return edit({
    lockfileVersion: "9.0",
    importers: {
      ".": {
        dependencies: {
          react: entry("19.3.1"),
          "lucide-react": entry("1.70.0(react@19.3.1)"),
          semver: entry("7.8.6"),
          "left-pad": entry("1.3.0"),
        },
        devDependencies: {
          esbuild: entry("0.28.2"),
          tailwindcss: entry("4.3.5"),
          "@tailwindcss/postcss": entry("4.3.5"),
          zod: entry("3.25.76"),
        },
      },
      "packages/plugin-sdk": {
        dependencies: {
          "@cognia/plugin-contract": { specifier: "workspace:*", version: "link:../plugin-contract" },
          zod: entry("4.6.7"),
        },
        devDependencies: { jest: entry("30.5.2") },
      },
      "packages/plugin-contract": { dependencies: { zustand: entry("5.1.0(react@19.3.1)") } },
      "packages/plugin-ui": { dependencies: { clsx: entry("2.1.1") } },
      "packages/github-bot-kit": { devDependencies: { tsup: entry("8.5.1") } },
      sidecar: { dependencies: { express: entry("5.2.1") } },
    },
  })
}

function authoringHost(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-authoring-abi-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (relative, value) => {
    const file = path.join(root, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, value)
  }
  for (const [file, content] of Object.entries({
    "packages/plugin-sdk/package.json": '{"version":"0.3.0","exports":{".":"./dist/index.js","./testing":"./dist/testing.js"}}',
    "packages/plugin-sdk/src/index.ts": 'export type { Context } from "@cognia/plugin-contract"\nexport { valid } from "semver"',
    "packages/plugin-sdk/src/testing/index.ts": 'export const fake = true',
    "packages/plugin-ui/package.json": '{"version":"0.1.0"}',
    "packages/plugin-ui/src/index.ts": "export {}",
    "packages/plugin-contract/package.json":
      '{"name":"@cognia/plugin-contract","exports":{".":"./src/index.ts"}}',
    "packages/plugin-contract/contract/catalog.json": '{"contractVersion":"1.0.0"}',
    "packages/plugin-contract/src/index.ts": 'export type { Context } from "./context"',
    "packages/plugin-contract/src/context.ts":
      "export interface Context { backup: { create(): void } }",
    "types/plugin/index.ts": 'export * from "@cognia/plugin-contract"',
    "plugin-sdk/python/pyproject.toml": '[project]\nname = "cognia-sdk"\nversion = "0.2.0"\n',
    "plugin-sdk/python/src/cognia/__init__.py": "def tool(fn):\n    return fn\n",
    "lib/plugin/core/shared-modules.ts": "export {}",
    "lib/plugin/core/sdk-subpath-loaders.ts": "export {}",
    "app/globals.css": "@theme inline { --color-accent: var(--accent); }\n:root { --accent: #111; }\n.unrelated-app-rule { color: red; }\n",
    "lib/plugin/styles/plugin-stylesheet.ts": "export {}",
    "src-tauri/wit/cognia-plugin.wit": "package cognia:plugin;",
    "packages/github-bot-kit/package.json": '{"version":"0.0.0"}',
    "packages/github-bot-kit/src/index.ts": "export {}",
    "packages/github-bot-kit/src/testing.ts": "export const harness = true",
    "packages/github-bot-kit/tsup.config.ts": 'import { defineConfig } from "tsup"\nexport default defineConfig({})',
    "pnpm-lock.yaml": JSON.stringify(hostLock()),
    "tsconfig.json": '{"compilerOptions":{"target":"ES2022","strict":true}}',
  })) write(file, content)
  const initial = readHostAuthoringAbi(root)
  write(AUTHORING_KIT_PIN, JSON.stringify({ schema: 1, sha256: "1".repeat(64), authoring: initial }))
  assert.equal(readHostAuthoringIdentity(root).kitSha256, "1".repeat(64))
  return { root, write, initial }
}

for (const change of [
  "edit",
  "add",
  "remove",
  "package exports",
  "python signature",
  "python pyproject",
])
  test(`rejects the pinned Kit when only contract ${change} changes, including a proof-time recheck`, (t) => {
    const { root, write, initial } = authoringHost(t)
    if (change === "edit")
      write(
        "packages/plugin-contract/src/context.ts",
        "export interface Context { backup: { create(): void; registerDestination(): void } }"
      )
    else if (change === "add")
      write("packages/plugin-contract/src/destinations.ts", "export interface Destination { id: string }")
    else if (change === "remove")
      fs.unlinkSync(path.join(root, "packages/plugin-contract/src/context.ts"))
    else if (change === "python signature")
      write(
        "plugin-sdk/python/src/cognia/__init__.py",
        "def tool(fn, *, strict: bool = True):\n    return fn\n"
      )
    else if (change === "python pyproject")
      write(
        "plugin-sdk/python/pyproject.toml",
        '[project]\nname = "cognia-sdk"\nversion = "0.2.1"\n'
      )
    else
      write(
        "packages/plugin-contract/package.json",
        '{"name":"@cognia/plugin-contract","exports":{".":"./src/context.ts"}}'
      )
    const current = readHostAuthoringAbi(root)
    assert.equal(current.catalogSha256, initial.catalogSha256)
    assert.throws(() => readHostAuthoringIdentity(root), /Host authoring kit ABI/)
    assert.notEqual(current.sdkSourceSha256, initial.sdkSourceSha256)
    assert.deepEqual({ ...current, sdkSourceSha256: initial.sdkSourceSha256 }, initial)
  })

test("contract tests, Python caches, and documentation do not invalidate the distributed SDK identity", (t) => {
  const { root, write, initial } = authoringHost(t)
  write("packages/plugin-contract/src/context.test.ts", "test('new contract check', () => {})")
  write("packages/plugin-contract/README.md", "Updated contract contributor notes")
  write("plugin-sdk/python/src/cognia/__pycache__/__init__.cpython-312.pyc", "bytecode")
  write("plugin-sdk/python/src/cognia/test_ctx.py", "def test_ctx(): pass\n")
  assert.deepEqual(readHostAuthoringAbi(root), initial)
  assert.equal(readHostAuthoringIdentity(root).kitSha256, "1".repeat(64))
})

test("contract source symlinks cannot bypass authoring identity checks", (t) => {
  const { root } = authoringHost(t)
  fs.symlinkSync(
    path.join(root, "types/plugin"),
    path.join(root, "packages/plugin-contract/src/alias"),
    "junction"
  )
  assert.throws(() => readHostAuthoringIdentity(root), /symlink in authoring source/)
})

test("a catalog and SDK change requires refreshing both parts of the kit identity", (t) => {
  const { root, write, initial } = authoringHost(t)
  write("packages/plugin-contract/contract/catalog.json", '{"contractVersion":"1.0.0","tools":[]}')
  write("packages/plugin-sdk/src/extra.ts", "export const extra = true")
  assert.throws(() => readHostAuthoringIdentity(root), /catalogSha256, sdkSourceSha256/)

  const current = readHostAuthoringAbi(root)
  const sha256 = "2".repeat(64)
  write(AUTHORING_KIT_PIN, JSON.stringify({
    schema: 1,
    sha256,
    authoring: { ...initial, catalogSha256: current.catalogSha256 },
  }))
  assert.throws(() => readHostAuthoringIdentity(root), /ABI mismatch \(sdkSourceSha256\)/)
  write(AUTHORING_KIT_PIN, JSON.stringify({ schema: 1, sha256, authoring: current }))
  assert.equal(readHostAuthoringIdentity(root).kitSha256, sha256)
})

test("the authoring dependencies include only direct kit runtime deps, imported runtime packages, toolchain and shared modules", (t) => {
  const { initial } = authoringHost(t)
  assert.deepEqual(initial.dependencies, {
    "@tailwindcss/postcss": "4.3.5",
    clsx: "2.1.1",
    esbuild: "0.28.2",
    "lucide-react": "1.70.0",
    react: "19.3.1",
    semver: "7.8.6",
    tailwindcss: "4.3.5",
    zod: "4.6.7",
  })
  assert.equal("lockfileSha256" in initial, false)
  assert.equal("zustand" in initial.dependencies, false, "unrelated workspace link deps stay out")
  assert.equal("tsup" in initial.dependencies, false, "devDependencies stay out")
  assert.equal(initial.sharedModules.includes("@cognia/plugin-sdk/testing"), false)
})

test("a lock change outside the kit's dependencies keeps the pin; one inside rejects it and names the package", (t) => {
  const { root, write, initial } = authoringHost(t)
  write(
    "pnpm-lock.yaml",
    JSON.stringify(
      hostLock((lock) => {
        lock.importers.sidecar.dependencies.express = entry("5.3.0")
        lock.importers["."].dependencies["left-pad"] = entry("1.3.1")
        lock.importers["packages/plugin-sdk"].devDependencies.jest = entry("30.6.0")
        // The root's zod is not what the SDK resolves.
        lock.importers["."].devDependencies.zod = entry("3.25.80")
        return lock
      })
    )
  )
  assert.deepEqual(readHostAuthoringAbi(root), initial)
  assert.equal(readHostAuthoringIdentity(root).kitSha256, "1".repeat(64))

  for (const [label, edit, expected] of [
    ["kit direct dependency", (lock) => void (lock.importers["packages/plugin-sdk"].dependencies.zod = entry("4.6.8")), "zod 4.6.7 → 4.6.8"],
    ["imported by sdk source", (lock) => void (lock.importers["."].dependencies.semver = entry("7.8.7")), "semver 7.8.6 → 7.8.7"],
    ["toolchain", (lock) => void (lock.importers["."].devDependencies.tailwindcss = entry("4.3.6")), "tailwindcss 4.3.5 → 4.3.6"],
    ["shared module", (lock) => void (lock.importers["."].dependencies["lucide-react"] = entry("1.71.0")), "lucide-react 1.70.0 → 1.71.0"],
  ]) {
    write("pnpm-lock.yaml", JSON.stringify(hostLock((lock) => (edit(lock), lock))))
    assert.throws(
      () => readHostAuthoringIdentity(root),
      (error) => error.message.includes(`Host authoring kit ABI mismatch (${expected})`),
      label
    )
  }
})

test("an authoring source that imports a package the Host lock does not resolve is refused", (t) => {
  const { root, write } = authoringHost(t)
  write("packages/plugin-sdk/src/extra.ts", 'export type { Thing } from "not-installed"')
  assert.throws(
    () => readHostAuthoringAbi(root),
    /authoring source packages\/plugin-sdk\/src\/extra\.ts imports not-installed, which the Host lock does not resolve/
  )
  write("packages/plugin-sdk/src/extra.ts", 'import fs from "node:fs"\nexport const read = fs.readFileSync')
  assert.ok(readHostAuthoringAbi(root).dependencies)
})

test("the dev verification process re-reads the live ABI and propagates invalid imports", async (t) => {
  const { root, write } = authoringHost(t)
  write("packages/plugin-sdk/src/extra.ts", 'import type { Thing } from "not-installed"')
  await assert.rejects(
    verifyStagedPluginArtifactContract({
      root,
      development: true,
      profile: {},
      sections: { builtinIndex: new Map([["", Buffer.from('{"entries":{}}')]]) },
    }),
    /authoring source packages\/plugin-sdk\/src\/extra\.ts imports not-installed/
  )
})

test("unrelated app/globals.css selectors, testing subpaths, and tsup config do not churn ABI", (t) => {
  const { root, write, initial } = authoringHost(t)
  write(
    "app/globals.css",
    "@theme inline { --color-accent: var(--accent); }\n:root { --accent: #111; }\n.unrelated-app-rule { padding: 24px; }\n"
  )
  write("packages/plugin-sdk/src/testing/index.ts", "export const fake = false")
  write("packages/github-bot-kit/src/testing.ts", "export const harness = false")
  write("packages/github-bot-kit/tsup.config.ts", "export default { minify: true }")
  assert.deepEqual(readHostAuthoringAbi(root), initial)
  assert.equal(resolveHostAuthoringIdentity(root).kitSha256, "1".repeat(64))

  // Changing a real CSS token DOES update styleContractSha256, and resolveHostAuthoringIdentity never forges the old pin.
  write(
    "app/globals.css",
    "@theme inline { --color-accent: var(--accent); }\n:root { --accent: #111; --new-token: 1px; }\n"
  )
  const next = readHostAuthoringAbi(root)
  assert.notEqual(next.styleContractSha256, initial.styleContractSha256)
  assert.equal(resolveHostAuthoringIdentity(root).kitSha256, valueSha256(next))
})

test("analyzePluginChunk handles shadowed local vars and extracts real external requires + consumed symbols", () => {
  const code = `
    var P = __toESM(require("lucide-react"));
    const { Button, Badge: B } = require("@cognia/plugin-ui");
    function render(items) {
      return items.map((P) => P.map((x) => x));
    }
    module.exports = [P.AlertCircle, Button, B, require("@cognia/plugin-sdk").definePlugin];
  `
  const { requires, consumed } = analyzePluginChunk(code)
  assert.deepEqual(requires, ["@cognia/plugin-sdk", "@cognia/plugin-ui", "lucide-react"])
  assert.deepEqual([...consumed.get("lucide-react")], ["AlertCircle"])
  assert.deepEqual([...consumed.get("@cognia/plugin-ui")].sort(), ["Badge", "Button"])
  assert.deepEqual([...consumed.get("@cognia/plugin-sdk")], ["definePlugin"])
})

test("verifyAuthoringCompatibility enforces hard ABI invariants while allowing additive minor/patch evolution", () => {
  const base = {
    witSha256: "a".repeat(64),
    compilerContractSha256: "b".repeat(64),
    contractVersion: "1.7.0",
    dependencies: { react: "19.3.0" },
  }
  const host = {
    witSha256: "a".repeat(64),
    compilerContractSha256: "b".repeat(64),
    contractVersion: "1.8.0",
    dependencies: { react: "19.3.1" },
  }
  verifyAuthoringCompatibility({ manifestAuthoring: base, hostAuthoring: host })
  assert.throws(
    () => verifyAuthoringCompatibility({ manifestAuthoring: { ...base, witSha256: "c".repeat(64) }, hostAuthoring: host }),
    /witSha256/
  )
  assert.throws(
    () => verifyAuthoringCompatibility({ manifestAuthoring: { ...base, compilerContractSha256: "c".repeat(64) }, hostAuthoring: host }),
    /compilerContractSha256/
  )
  assert.throws(
    () => verifyAuthoringCompatibility({ manifestAuthoring: { ...base, contractVersion: "2.0.0" }, hostAuthoring: host }),
    /contractVersion 2.0.0 → 1.8.0/
  )
  assert.throws(
    () => verifyAuthoringCompatibility({ manifestAuthoring: { ...base, dependencies: { react: "19.2.0" } }, hostAuthoring: host }),
    /react 19.2.0 → 19.3.1/
  )
})

/** Each interface's and the world's items, without comments and layout. */
function witItems(text) {
  const source = text.replace(/\/\/.*$/gm, "").replace(/\s+/g, " ")
  const [, version] = /package cognia:plugin@(\d+\.\d+\.\d+);/.exec(source)
  const blocks = new Map()
  for (const { 1: name, index, 0: head } of source.matchAll(/(?:interface|world) ([\w-]+) \{/g)) {
    const items = new Set()
    let depth = 0
    let item = ""
    for (const char of source.slice(index + head.length)) {
      if (char === "}" && depth === 0) break
      item += char
      if (char === "{") depth += 1
      if (char === "}") depth -= 1
      if (depth === 0 && (char === ";" || char === "}")) {
        items.add(item.trim())
        item = ""
      }
    }
    blocks.set(name, items)
  }
  return { version, blocks }
}

/** What `newer` changed or dropped of `older`, or asks of a guest beyond it. */
function witBreaks(older, newer) {
  const breaks = []
  for (const [name, items] of older.blocks)
    for (const item of items) if (!newer.blocks.get(name)?.has(item)) breaks.push(`${name}: ${item}`)
  const known = older.blocks.get("cognia-plugin")
  for (const item of newer.blocks.get("cognia-plugin") ?? [])
    if (item.startsWith("export ") && !known?.has(item)) breaks.push(`new guest export: ${item}`)
  return breaks
}

const REPOSITORY = path.join(import.meta.dirname, "../..")
const currentWit = () => fs.readFileSync(path.join(REPOSITORY, "src-tauri/wit/cognia-plugin.wit"), "utf8")

test("an artifact set built against an earlier patch of the WASM contract stays usable", () => {
  const host = { witSha256: "a".repeat(64), compilerContractSha256: "b".repeat(64), contractVersion: "1.8.0" }
  for (const witSha256 of Object.values(EARLIER_WIT_CONTRACTS))
    verifyAuthoringCompatibility({ manifestAuthoring: { ...host, witSha256 }, hostAuthoring: host })
})

test("the current WASM contract only adds to every earlier patch it accepts", () => {
  const current = witItems(currentWit())
  const [major, minor, patch] = current.version.split(".").map(Number)
  assert.ok(current.blocks.get("workflow").size > 1, "the contract was read")
  for (const [version, digest] of Object.entries(EARLIER_WIT_CONTRACTS)) {
    const file = path.join(import.meta.dirname, `fixtures/wit/cognia-plugin-${version}.wit`)
    const text = fs.readFileSync(file, "utf8")
    assert.equal(createHash("sha256").update(text).digest("hex"), digest)
    const older = witItems(text)
    assert.equal(older.version, version)
    const [olderMajor, olderMinor, olderPatch] = version.split(".").map(Number)
    assert.deepEqual([olderMajor, olderMinor], [major, minor], "a new minor accepts no older guest")
    assert.ok(olderPatch < patch, `${version} is not before ${current.version}`)
    assert.deepEqual(witBreaks(older, current), [])
  }
})

test("a changed signature, a dropped function and a new guest export are all breaking", () => {
  const text = currentWit()
  const current = witItems(text)
  const breaks = (from, to) => {
    assert.ok(text.includes(from), from)
    return witBreaks(current, witItems(text.replace(from, to)))
  }
  assert.equal(breaks("emit-event: func(workflow-id: string,", "emit-event: func(workflow: string,").length, 1)
  assert.equal(breaks("emit-event: func(", "send-event: func(").length, 1)
  assert.equal(breaks("    export init: func(", "    export added: func();\n    export init: func(").length, 1)
  assert.deepEqual(breaks("interface logger {", "interface logger {\n    added: func();"), [])
})

test("the pinned authoring kit was built against a WASM contract this Host accepts", () => {
  const { authoring } = JSON.parse(fs.readFileSync(path.join(REPOSITORY, AUTHORING_KIT_PIN), "utf8"))
  const current = createHash("sha256").update(currentWit()).digest("hex")
  assert.ok(
    [current, ...Object.values(EARLIER_WIT_CONTRACTS)].includes(authoring.witSha256),
    "keep the previous contract in EARLIER_WIT_CONTRACTS, or build and pin a new kit"
  )
})
