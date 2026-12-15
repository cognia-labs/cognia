/**
 * The CLI's and the headless Host's code search (ADR-0115 §12, §4.6): this
 * process has the session's files, so `retrieval_search` reads the Code
 * Graph index in-process instead of asking a sidecar. Installed at bootstrap
 * (`bootstrap.ts` for the CLI, `serve/serve-command.ts` for the brain) next to
 * the other host seams. The index is the same `.cognia/codegraph.db` the
 * `codegraph_*` tools read in the tool-bridge process; SQLite's locking lets
 * both open it.
 */

import { pathToFileURL } from "node:url"
import { setCodeSearchBackend, type CodeSearchBackend } from "@/lib/retrieval/code-search"
import { isPackaged } from "./packaged"

type CodeSearchModule = typeof import("../../../sidecar/src/services/code-graph/code-search.ts")
let loaded: CodeSearchModule | undefined

async function loadCodeSearch(): Promise<CodeSearchModule> {
  if (loaded) return loaded
  if (isPackaged()) {
    loaded = await import("../../../sidecar/src/services/code-graph/code-search.ts")
  } else {
    // Node runs the sidecar source. Keep its SQLite binding, schema, grammars
    // and worker entrypoints relative to that installation after CLI splitting.
    const { resolveSidecarScript } = await import("./bootstrap")
    const host = pathToFileURL(resolveSidecarScript())
    loaded = (await import(
      new URL("./src/services/code-graph/code-search.ts", host).href
    )) as CodeSearchModule
  }
  return loaded
}

/** Release process-wide file watchers after the last command or TUI session. */
export function closeCliCodeSearch(): void {
  loaded?.closeCodeSearchIndexes()
  loaded = undefined
}

/** The in-process backend; `load` is injectable so the wiring tests without an index. */
export function inProcessCodeSearch(
  load: () => Promise<Pick<CodeSearchModule, "searchCode">> = loadCodeSearch
): CodeSearchBackend {
  return async (request, signal) => {
    signal?.throwIfAborted()
    const { searchCode } = await load()
    const result = await searchCode({
      cwd: request.cwd,
      query: request.query,
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      sandbox: request.sandbox ?? null,
    })
    signal?.throwIfAborted()
    return result
  }
}

/** Install the in-process code search for this process. */
export function installCodeSearchBackend(backend: CodeSearchBackend = inProcessCodeSearch()): void {
  setCodeSearchBackend(backend)
}
