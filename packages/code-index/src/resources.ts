// What the index opens by path instead of importing: its thread's entry, the
// grammars and web-tree-sitter's own runtime.
//
// Built, the first two lie beside this module; run from source, the grammars come
// from the package that ships them. A host that bundles this package moves the code
// into a file of its own, where nothing lies beside it, and says where it put them.

import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** Where a host that bundles this package put what it opens by path. */
export interface ResourceLocations {
  /** What `new Worker` is given to run the package's `worker` entry. */
  worker?: string | URL
  /** The directory of the `tree-sitter-*.wasm` grammars. */
  grammars?: string
  /** web-tree-sitter's `tree-sitter.wasm`, where it cannot find it itself. */
  treeSitter?: string
}

const isSource = import.meta.url.endsWith(".ts")

/** What `new Worker` is given to start the index's thread. */
export function workerEntry({ worker }: ResourceLocations = {}): string | URL {
  return worker ?? new URL(isSource ? "./worker.ts" : "./worker.js", import.meta.url)
}

/** The directory of the grammars. */
export function grammarsDirectory({ grammars }: ResourceLocations = {}): string {
  if (grammars) return grammars
  if (!isSource) return fileURLToPath(new URL("./grammars", import.meta.url))
  // Not `require.resolve`: a bundler would take it for an import of the package.
  const fromHere = createRequire(import.meta.url)
  return path.join(path.dirname(fromHere.resolve("tree-sitter-wasms/package.json")), "out")
}
