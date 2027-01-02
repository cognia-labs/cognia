// Where this host put what the index opens by path: its thread's entry and the
// grammar files.
//
// Run from source or installed from npm beside its host, the index finds both by
// itself. A bundle that takes the index in moves its code into another file, where `import.meta.url` names the whole host, so the build that
// bundles it also stages a resource directory and names it here through
// `__COGNIA_CODE_INDEX_DIR__` (scripts/build/lib/bundle-sidecar.mjs). A compiled
// Bun executable has no files beside its modules at all: its worker is an
// embedded entrypoint and its data files sit beside the executable.

import path from "node:path"
import { fileURLToPath } from "node:url"

import type { ResourceLocations } from "@cognia/code-index"

/** The staged directory, relative to the bundle that holds this module. */
declare const __COGNIA_CODE_INDEX_DIR__: string | undefined

/** Where a compiled executable embeds the index's thread: its path from the repository root. */
export const COMPILED_WORKER_ENTRY = "./sidecar/src/services/code-graph/index-thread.ts"

/** The thread's file name in a staged resource directory. */
export const STAGED_WORKER_FILE = "worker.mjs"

/** The inputs `standaloneResourceDir` reads, injectable for tests. */
export interface StandaloneRuntime {
  bunStandalone: boolean
  execPath: string
}

/** Physical resource directory for a Bun standalone executable, if any. */
export function standaloneResourceDir(
  runtime: StandaloneRuntime = {
    bunStandalone: Boolean(
      (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable
    ),
    execPath: process.execPath,
  }
): string | null {
  return runtime.bunStandalone ? path.dirname(runtime.execPath) : null
}

/** The resource directory a build staged for this bundle, or null when run from source. */
export function stagedResourceDir(
  relative: string | undefined = typeof __COGNIA_CODE_INDEX_DIR__ === "string"
    ? __COGNIA_CODE_INDEX_DIR__
    : undefined,
  moduleUrl: string = import.meta.url
): string | null {
  return relative === undefined ? null : fileURLToPath(new URL(relative, moduleUrl))
}

/** What the index is told; nothing when it finds its files itself. */
export function hostResources({
  standalone = standaloneResourceDir(),
  staged = stagedResourceDir(),
}: { standalone?: string | null; staged?: string | null } = {}): ResourceLocations {
  if (standalone)
    return {
      worker: COMPILED_WORKER_ENTRY,
      grammars: path.join(standalone, "grammars"),
      treeSitter: path.join(standalone, "tree-sitter.wasm"),
    }
  // web-tree-sitter is installed beside a staged host and finds its own runtime.
  if (staged)
    return {
      worker: path.join(staged, STAGED_WORKER_FILE),
      grammars: path.join(staged, "grammars"),
    }
  return {}
}
