import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"

import { runCodegen } from "./plugin-codegen.mjs"

function memFs(files) {
  const written = {}
  return {
    readFile: (path) => {
      const key = path.replaceAll("\\", "/")
      const match = Object.keys(files).find((f) => key.endsWith(f))
      if (match === undefined) throw new Error(`ENOENT ${path}`)
      return files[match]
    },
    writeFile: (path, content) => {
      written[path.replaceAll("\\", "/")] = content
    },
    written,
  }
}

test("runCodegen writes a TS artifact for a frontend plugin", () => {
  const fs = memFs({
    "plugin.json": JSON.stringify({
      type: "frontend",
      configSchema: { type: "object", properties: { x: { type: "string" } } },
    }),
  })
  const written = runCodegen({ pluginDir: "/plug", readFile: fs.readFile, writeFile: fs.writeFile })
  assert.equal(written.length, 1)
  const out = fs.written[join("/plug", "config.generated.ts").replaceAll("\\", "/")]
  assert.match(out, /export interface PluginConfig/)
  assert.match(out, /x\?: string/)
})

test("runCodegen writes a Python artifact for a python plugin", () => {
  const fs = memFs({
    "plugin.json": JSON.stringify({
      type: "python",
      configSchema: { type: "object", required: ["k"], properties: { k: { type: "number" } } },
    }),
  })
  runCodegen({ pluginDir: "/plug", readFile: fs.readFile, writeFile: fs.writeFile })
  const out = fs.written[join("/plug", "config_generated.py").replaceAll("\\", "/")]
  assert.match(out, /class PluginConfig\(TypedDict\):/)
  assert.match(out, /    k: float/)
})

test("runCodegen surfaces a clear error on an unreadable manifest", () => {
  const fs = memFs({})
  assert.throws(
    () => runCodegen({ pluginDir: "/missing", readFile: fs.readFile, writeFile: fs.writeFile }),
    /failed to read plugin manifest/
  )
})

test("runCodegen logs each written path", () => {
  const fs = memFs({
    "plugin.json": JSON.stringify({
      type: "frontend",
      configSchema: { type: "object", properties: {} },
    }),
  })
  const logged = []
  runCodegen({
    pluginDir: "/plug",
    readFile: fs.readFile,
    writeFile: fs.writeFile,
    log: (m) => logged.push(m),
  })
  assert.equal(logged.length, 1)
  assert.match(logged[0], /wrote .*config\.generated\.ts/)
})

test("runCodegen writes library.generated.ts typed client from library.rpc schemas", () => {
  const fs = memFs({
    "plugin.json": JSON.stringify({
      id: "acme-format-lib",
      type: "frontend",
      library: {
        rpc: {
          formatText: {
            description: "Format text",
            inputSchema: {
              type: "array",
              items: [
                { type: "string" },
                { type: "object", properties: { trim: { type: "boolean" } } },
              ],
              minItems: 1,
            },
            outputSchema: { type: "string" },
            risk: "read",
            requiredPermissions: [],
          },
        },
      },
    }),
  })
  const written = runCodegen({ pluginDir: "/plug", readFile: fs.readFile, writeFile: fs.writeFile })
  assert.ok(written.some((w) => w.endsWith("library.generated.ts")))
  const out = fs.written[join("/plug", "library.generated.ts").replaceAll("\\", "/")]
  assert.match(out, /export type LibraryRpcMethods = \{/)
  assert.match(out, /formatText\(arg0: string, arg1\?: \{ trim\?: boolean \}\): Promise<string>/)
  assert.match(out, /createLibraryClient/)
})

test("generated library.generated.ts type-checks cleanly against @cognia/plugin-sdk", async () => {
  const ts = (await import("typescript")).default
  const { resolve } = await import("node:path")
  const fs = memFs({
    "plugin.json": JSON.stringify({
      id: "acme-format-lib",
      type: "frontend",
      library: {
        rpc: {
          formatText: {
            description: "Format text",
            inputSchema: { type: "array", items: [{ type: "string" }], minItems: 1 },
            outputSchema: { type: "string" },
            risk: "read",
            requiredPermissions: [],
          },
        },
      },
    }),
  })
  runCodegen({ pluginDir: "/plug", readFile: fs.readFile, writeFile: fs.writeFile })
  const generated = fs.written[join("/plug", "library.generated.ts").replaceAll("\\", "/")]
  const root = resolve(".")
  const virtualFile = resolve(root, "scripts/scaffold/__virtual_library.generated.ts")
  const compilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    ignoreDeprecations: "6.0",
    baseUrl: root,
    paths: {
      "@cognia/plugin-sdk": ["packages/plugin-sdk/src/index.ts"],
      "@cognia/plugin-contract/*": ["packages/plugin-contract/src/*"],
      "@/*": ["*"],
    },
  }
  const host = ts.createCompilerHost(compilerOptions)
  const origGetSourceFile = host.getSourceFile.bind(host)
  const origFileExists = host.fileExists.bind(host)
  host.fileExists = (name) => resolve(name) === virtualFile || origFileExists(name)
  host.getSourceFile = (name, lang) =>
    resolve(name) === virtualFile
      ? ts.createSourceFile(name, generated, lang)
      : origGetSourceFile(name, lang)
  const program = ts.createProgram([virtualFile], compilerOptions, host)
  const diags = ts.getPreEmitDiagnostics(program, program.getSourceFile(virtualFile))
  assert.deepEqual(
    diags.map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`),
    []
  )
})
