/**
 * The CLI's and the headless Host's code search (ADR-0115 §12, §4.6): this
 * process has the session's files, so `retrieval_search` reads the Code
 * Graph index in-process instead of asking a sidecar. Installed at bootstrap
 * (`bootstrap.ts` for the CLI, `serve/serve-command.ts` for the brain) next to
 * the other host seams. The index is the same `.cognia/codegraph.db` the
 * `codegraph_*` tools read in the tool-bridge process; SQLite's locking lets
 * both open it.
 */

import { setCodeSearchBackend, type CodeSearchBackend } from "@/lib/retrieval/code-search"

type CodeSearchModule = typeof import("../../../sidecar/src/services/code-graph/code-search.ts")

/** The in-process backend; `load` is injectable so the wiring tests without an index. */
export function inProcessCodeSearch(
  load: () => Promise<Pick<CodeSearchModule, "searchCode">> = () =>
    import("../../../sidecar/src/services/code-graph/code-search.ts")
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
