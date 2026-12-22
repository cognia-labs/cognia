import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import ts from "typescript"
import {
  assertCallbackMarking,
  assertContextSurfaceParity,
  callbackContextPaths,
  inspectContextSurface,
} from "./context-surface.mjs"

test("extracts every namespace, nested and optional method without reflecting host data", () => {
  const directory = mkdtempSync(join(tmpdir(), "plugin-context-"))
  try {
    const file = join(directory, "context.ts")
    writeFileSync(
      file,
      `
      interface Shared { read(): string }
      class Handle { close(): void {} }
      export interface PluginContext {
        missing: { nested: Shared; optional?: () => void };
        also: Shared;
        optionalNamespace?: { list(): string[] };
        data: "one" | "two";
        array: Shared[];
        signal: AbortSignal;
        handle: Handle;
      }
    `
    )
    const program = ts.createProgram([file], { strict: true, noEmit: true, types: [] })
    const methods = inspectContextSurface(program, file)
    assert.deepEqual(methods, [
      "also.read",
      "missing.nested.read",
      "missing.optional",
      "optionalNamespace.list",
    ])
    const catalog = { apiNamespaces: [{ methods: methods.map((id) => ({ id })) }] }
    assert.doesNotThrow(() => assertContextSurfaceParity(catalog, methods))
    assert.throws(
      () => assertContextSurfaceParity({ apiNamespaces: [] }, methods),
      /missing catalog method missing.nested.read/
    )
    assert.throws(
      () => assertContextSurfaceParity(catalog, methods.slice(1)),
      /catalog method has no public context member also.read/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("finds the methods that require a function and checks their catalog marking (R09)", () => {
  const directory = mkdtempSync(join(tmpdir(), "plugin-context-"))
  try {
    const file = join(directory, "context.ts")
    writeFileSync(
      file,
      `
      interface Node { children: Node[]; label: string }
      interface Provider { id: string; provide(input: string): Promise<string> }
      export interface PluginContext {
        direct: { on(handler: () => void): void };
        nested: { register(provider: Provider): void; many(providers: Provider[]): void };
        generic: { use<T extends Provider>(provider: T): void };
        data: {
          set(value: { id: string; tree: Node }): void;
          either(input: string | (() => string)): void;
          progress(value: string, options?: { onProgress: () => void }): void;
          optionalMember(options: { id: string; onProgress?: () => void }): void;
          abortable(options: { signal: AbortSignal; at: Date }): void;
          returns(): () => void;
        };
      }
    `
    )
    const program = ts.createProgram([file], { strict: true, noEmit: true, types: [] })
    const paths = inspectContextSurface(program, file)
    const callbacks = callbackContextPaths(program, file, paths)
    assert.deepEqual(callbacks, ["direct.on", "generic.use", "nested.many", "nested.register"])

    const catalog = (marked) => ({
      apiNamespaces: [
        {
          methods: paths.map((id) => ({
            id,
            ...(marked.includes(id) ? { takesCallback: true } : {}),
          })),
        },
      ],
    })
    assert.doesNotThrow(() => assertCallbackMarking(catalog(callbacks), callbacks))
    assert.throws(
      () => assertCallbackMarking(catalog(callbacks.slice(1)), callbacks),
      /direct\.on requires a function/
    )
    assert.throws(
      () => assertCallbackMarking(catalog([...callbacks, "data.set"]), callbacks),
      /data\.set requires no function/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
