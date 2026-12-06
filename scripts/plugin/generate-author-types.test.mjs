import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { test } from "node:test"

import {
  assertAuthorBuildRoot,
  assertNoHostPathDeclaration,
  assertStandaloneDeclaration,
  collectDeclarations,
  driftKey,
  parseArgs,
  withDeclarationBuildRoot,
} from "./generate-author-types.mjs"

test("declaration builds isolate internal dependencies without changing the app manifest", (t) => {
  const root = mkdtempSync(join(tmpdir(), "declaration-build-root-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manifest = {
    type: "module",
    dependencies: { "@cognia/agent": "workspace:*", react: "19.3.0" },
    peerDependencies: { "@cognia/provider-types": "*", ai: "7.0.128" },
    optionalDependencies: { "@cognia/agent-host-linux-x64": "0.1.0", native: "1.0.0" },
  }
  const source = `${JSON.stringify(manifest)}\n`
  writeFileSync(join(root, "package.json"), source)
  let buildRoot
  const result = withDeclarationBuildRoot((directory) => {
    buildRoot = directory
    const isolated = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
    assert.deepEqual(isolated, {
      private: true,
      dependencies: { react: "19.3.0" },
      peerDependencies: { ai: "7.0.128" },
      optionalDependencies: { native: "1.0.0" },
    })
    assert.doesNotThrow(() => assertAuthorBuildRoot(isolated))
    assert.equal(readFileSync(join(root, "package.json"), "utf8"), source)
    return "built"
  }, root)
  assert.equal(result, "built")
  assert.equal(existsSync(buildRoot), false)
  assert.equal(readFileSync(join(root, "package.json"), "utf8"), source)
})

test("declaration build roots are unique and cleaned when a build fails", (t) => {
  const root = mkdtempSync(join(tmpdir(), "declaration-build-root-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "package.json"), "{}")
  const directories = []
  assert.throws(
    () =>
      withDeclarationBuildRoot((outer) => {
        directories.push(outer)
        withDeclarationBuildRoot((inner) => {
          directories.push(inner)
          assert.notEqual(outer, inner)
          throw new Error("declaration build failed")
        }, root)
      }, root),
    /declaration build failed/
  )
  assert.equal(directories.length, 2)
  for (const directory of directories) assert.equal(existsSync(directory), false)
})

test("parseArgs supports check mode and rejects unknown options", () => {
  assert.deepEqual(parseArgs([]), { check: false })
  assert.deepEqual(parseArgs(["--check"]), { check: true })
  assert.throws(() => parseArgs(["--unknown"]), /unknown option/i)
})

test("collectDeclarations uses glob semantics for nested ESM declarations", () => {
  const root = mkdtempSync(join(tmpdir(), "author-types-"))
  mkdirSync(join(root, "nested"), { recursive: true })
  writeFileSync(join(root, "root.d.ts"), "export type Root = true\n")
  writeFileSync(join(root, "nested", "child.d.ts"), "export type Child = true\n")
  writeFileSync(join(root, "nested", "ignored.d.cts"), "export type Ignored = true\n")

  assert.deepEqual(
    collectDeclarations(root).map((path) => path.slice(root.length + 1)),
    ["nested/child.d.ts", "root.d.ts"]
  )
  rmSync(root, { recursive: true, force: true })
})

test("driftKey ignores declaration and quoted-union ordering only", () => {
  const left = 'type A = "z" | "a"\ntype B = string\n'
  const right = 'type B = string\ntype A = "a" | "z"\n'
  assert.equal(driftKey(left), driftKey(right))
  assert.notEqual(driftKey(left), driftKey(`${right}type C = number\n`))
})

test("author build rejects internal externals and escaped host imports", () => {
  assert.doesNotThrow(() => assertAuthorBuildRoot({ dependencies: { react: "19" } }))
  assert.throws(
    () => assertAuthorBuildRoot({ dependencies: { "@cognia/agent": "workspace:*" } }),
    /must not externalize/
  )
  assert.throws(
    () => assertAuthorBuildRoot({ peerDependencies: { "@cognia/agent": "*" } }),
    /must not externalize/
  )
  assert.doesNotThrow(() => assertStandaloneDeclaration('import { ReactNode } from "react"'))
  for (const specifier of ["@/types/plugin", "@cognia/agent-config-types", "/private/repo/types"]) {
    assert.throws(
      () => assertStandaloneDeclaration(`import { Value } from "${specifier}"`),
      /flatten internal imports/
    )
    assert.throws(
      () => assertStandaloneDeclaration(`type Value = import("${specifier}").Value`),
      /flatten internal imports/
    )
  }
})

// The shape that leaked into the SDK, the contract and this bundle (30103d3071):
// rollup-dts keeps a module augmentation even when nothing else of its module survives.
const LEAKED_AUGMENTATION = [
  "interface RetrievalSearchSources { degraded: boolean }",
  'declare module "@/lib/modules/manifest-types" {',
  "    interface ContextSourcesMap {",
  '        "retrieval.search": RetrievalSearchSources;',
  "    }",
  "}",
  "declare module '@/lib/modules/ports' {",
  "    interface PortCollectionMap {}",
  "}",
].join("\n")

test("author declarations refuse host-module augmentations and name what leaked", () => {
  assert.throws(
    () => assertStandaloneDeclaration(LEAKED_AUGMENTATION),
    (error) =>
      /flatten internal imports/.test(error.message) &&
      error.message.endsWith(": @/lib/modules/manifest-types, @/lib/modules/ports")
  )
  assert.throws(
    () => assertStandaloneDeclaration('import Value = require("@cognia/agent-config-types")'),
    /: @cognia\/agent-config-types$/
  )
  // A package augmenting a third-party module is ordinary declaration output.
  assert.doesNotThrow(() =>
    assertStandaloneDeclaration('declare module "react" {\n  interface CSSProperties {}\n}')
  )
})

test("a specifier quoted in a comment is not a reference", () => {
  const documented = [
    "/**",
    ' * Must never carry a `declare module "@/lib/modules/..."` block,',
    ' * nor `import("@/types/plugin")`.',
    " */",
    '// declare module "@/lib/modules/ports"',
    "export declare function merge(): void",
  ].join("\n")
  assert.doesNotThrow(() => assertStandaloneDeclaration(documented))
  assert.doesNotThrow(() => assertNoHostPathDeclaration(documented, "index.d.ts"))
})

test("package declarations may name packages but never the host checkout", () => {
  for (const ok of [
    'import { ProviderName } from "@cognia/provider-types"',
    'export * from "./provider.js"',
    'declare module "react" {}',
    'type Port = import("zod").ZodType',
  ])
    assert.doesNotThrow(() => assertNoHostPathDeclaration(ok, "types/provider-types/index.d.ts"))
  assert.throws(
    () => assertNoHostPathDeclaration(LEAKED_AUGMENTATION, "types/cognia-plugin-ui.d.ts"),
    /^Error: Package declaration types\/cognia-plugin-ui\.d\.ts names host paths: @\/lib\/modules\/manifest-types, @\/lib\/modules\/ports$/
  )
  for (const specifier of [
    "@/types/plugin",
    "/private/repo/types",
    "C:\\repo\\types",
    "D:/repo/types",
  ]) {
    for (const site of [
      `import { Value } from "${specifier}"`,
      `export * from "${specifier}"`,
      `type Value = import( "${specifier}" ).Value`,
      `import Value = require("${specifier}")`,
      `declare module "${specifier}" {}`,
    ])
      assert.throws(
        () => assertNoHostPathDeclaration(site, "index.d.ts"),
        /index\.d\.ts names host paths/,
        site
      )
  }
})

test("SDK author declarations resolve AgentTeam contracts and policies from canonical source", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const configPath = join(root, "packages/plugin-sdk/tsconfig.json")
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  assert.equal(config.error, undefined)
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    join(root, "packages/plugin-sdk")
  )
  for (const [specifier, source] of [
    ["@cognia/agent-orchestration/records", "agent-orchestration/src/records.ts"],
    ["@cognia/agent-contracts/permission-lattice", "agent-contracts/src/permission-lattice.ts"],
  ]) {
    const resolved = ts.resolveModuleName(
      specifier,
      join(root, "types/agent/agent-team-runtime.ts"),
      parsed.options,
      ts.sys
    ).resolvedModule
    assert.equal(resolved?.resolvedFileName, join(root, "packages", source))
  }
  // Owned by cognia-labs/cognia-services and installed at the pinned revision.
  const syncProtocol = ts.resolveModuleName(
    "@cognia/sync-protocol",
    join(root, "types/agent/agent-team-runtime.ts"),
    parsed.options,
    ts.sys
  ).resolvedModule
  assert.equal(
    syncProtocol?.resolvedFileName,
    realpathSync(join(root, "node_modules/@cognia/sync-protocol/src/index.ts"))
  )
})

test("SDK declarations resolve every root @cognia alias to the same source", () => {
  // The SDK's `paths` replace the root's, so a package the root maps but the
  // SDK does not is unresolvable in its declaration build the moment a host
  // file the SDK compiles imports it (as @cognia/hooks-kernel did).
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const parse = (file) => {
    const config = ts.readConfigFile(join(root, file), ts.sys.readFile)
    assert.equal(config.error, undefined)
    return ts.parseJsonConfigFileContent(config.config, ts.sys, join(root, file, ".."))
  }
  const host = parse("tsconfig.json")
  const sdk = parse("packages/plugin-sdk/tsconfig.json")
  const importer = join(root, "lib/chat/sdk-message-adapter.ts")
  const resolve = (specifier, options) =>
    ts.resolveModuleName(specifier, importer, options, ts.sys).resolvedModule?.resolvedFileName
  const unresolved = []
  for (const alias of Object.keys(host.options.paths ?? {})) {
    if (!alias.startsWith("@cognia/") || alias.startsWith("@cognia/plugin-sdk")) continue
    if (alias.endsWith("/*")) {
      if (!(alias in sdk.options.paths)) unresolved.push(alias)
      continue
    }
    const expected = resolve(alias, host.options)
    if (expected && resolve(alias, sdk.options) !== expected) unresolved.push(alias)
  }
  assert.deepEqual(unresolved, [])
})
