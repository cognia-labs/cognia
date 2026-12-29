// Where the index finds what it cannot import: its writer thread's entry and
// the grammar files.
//
// Run from source, both sit beside this module. A bundle moves this code into
// another file, where `import.meta.url` names the whole host, so the build that
// bundles it also stages a resource directory and names it here through
// `__COGNIA_CODE_INDEX_DIR__` (scripts/build/lib/bundle-sidecar.mjs). A compiled
// Bun executable has no files beside its modules at all: its worker is an
// embedded entrypoint and its data files sit beside the executable.

import path from "node:path"
import { fileURLToPath } from "node:url"

/** The staged directory, relative to the bundle that holds this module. */
declare const __COGNIA_CODE_INDEX_DIR__: string | undefined

/** Where a compiled executable embeds the writer: its path from the repository root. */
export const COMPILED_WORKER_ENTRY = "./sidecar/src/services/code-graph/index-writer-worker.ts"

/** The writer's file name in a staged resource directory. */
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

/** What `new Worker` is given to start the writer; `sourceModule` is the writer's own URL from source. */
export function writerWorkerEntry(
  sourceModule: string,
  {
    standalone = standaloneResourceDir(),
    staged = stagedResourceDir(),
  }: { standalone?: string | null; staged?: string | null } = {}
): string | URL {
  if (standalone) return COMPILED_WORKER_ENTRY
  if (staged) return path.join(staged, STAGED_WORKER_FILE)
  return new URL(sourceModule)
}
