import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "tsup"
import runtimeConfig from "../tsup.config.ts"
import { assertHostFreeDeclarations } from "./build-package.mjs"

function packageWith(files) {
  const root = mkdtempSync(join(tmpdir(), "plugin-contract-declarations-"))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

test("accepts declarations that name packages and their own chunks", (t) => {
  const root = packageWith({
    "dist/index.d.ts": 'export * from "./types/plugin/plugin.js"\n',
    "dist/types/plugin/plugin.d.ts":
      'import { ProviderName } from "@cognia/provider-types"\nimport type { ReactNode } from "react"\n',
    "dist/plugin.d-C-q9sJFV.d.cts": 'declare module "react" {\n  interface CSSProperties {}\n}\n',
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(assertHostFreeDeclarations(root), 3)
})

test("refuses a host-module augmentation in any bundled chunk", (t) => {
  // The shape the retrieval port contract leaked into backup-api.d.ts.
  const root = packageWith({
    "dist/index.d.ts": "export {}\n",
    "dist/lib/plugin/api/backup-api.d.cts": [
      "type RetrievalDomainPort = { id: string }",
      'declare module "@/lib/modules/manifest-types" {',
      "    interface ContextHostDepsMap { memoryRead: unknown }",
      "}",
      'declare module "@/lib/modules/ports" {',
      '    interface PortCollectionMap { "retrieval-domain": RetrievalDomainPort }',
      "}",
      "",
    ].join("\n"),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(
    () => assertHostFreeDeclarations(root),
    /lib\/plugin\/api\/backup-api\.d\.cts names host paths: @\/lib\/modules\/manifest-types, @\/lib\/modules\/ports/
  )
})

test("refuses a host alias in an import type", (t) => {
  const root = packageWith({
    "dist/index.d.ts": 'type Port = import("@/types/modules/ports/ocr").OcrPort\n',
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(() => assertHostFreeDeclarations(root), /index\.d\.ts names host paths/)
})

test("refuses to pass a build that bundled no declarations", (t) => {
  const root = packageWith({ "dist/index.js": "export {}\n" })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(() => assertHostFreeDeclarations(root), /No bundled contract declarations/)
})

test("Node can load the compiled plugin schema validator in both formats", async (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url))
  const cache = join(root, "../../.cache")
  mkdirSync(cache, { recursive: true })
  const outDir = mkdtempSync(join(cache, "contract-schema-"))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  await build({
    ...runtimeConfig,
    config: false,
    silent: true,
    tsconfig: join(root, "tsconfig.json"),
    entry: { schema: join(root, "src/lib/plugin/library/schema.ts") },
    outDir,
    outExtension: ({ format }) => ({ js: format === "esm" ? ".mjs" : ".cjs" }),
  })
  for (const file of ["schema.mjs", "schema.cjs"]) {
    const { draft07SchemaError } = await import(pathToFileURL(join(outDir, file)).href)
    assert.equal(draft07SchemaError({ type: "string" }), null)
    assert.match(draft07SchemaError({ type: "unknown" }), /Invalid draft-07 schema/)
  }
})
