// Shared lazy code-graph resolver construction for both dispatch paths.
//
// Mirrors `src/services/lsp/lazy-resolver.ts`: the index (and thus the
// better-sqlite3 / web-tree-sitter loads) is held only from the first tool
// use, scoped to the session cwd, and degrades cleanly when unavailable. The
// index itself is the process's one for that repository (`index-registry.ts`),
// shared with code search and other sessions. Callers MUST invoke `dispose()`
// at session end to let go of it.

import path from "node:path"
import fs from "node:fs"

import type { ProcessSandboxScope } from "../../platform/process/exec.ts"
import { holdIndex } from "./index-registry.ts"
import type { IndexHold } from "./index-registry.ts"
import type { CodeGraphIndex, IndexService } from "./index-service.ts"
import { nearestRoot } from "../lsp/servers.ts"

const ROOT_MARKERS = [".git", "package.json", "Cargo.toml", "pyproject.toml", "go.mod"]

/** The send options the code-graph resolver reads. */
export interface CodeGraphSendOptions {
  cwd?: string
  builtinTools?: { codeGraph?: boolean } | null
  /** The renderer turns the watcher off with `watch: false`. */
  codeGraph?: { watch?: boolean } | null
  builtinProcessSandbox?: CodeGraphSandboxScope | null
}

/** Resolve the index root: the nearest VCS/manifest ancestor of cwd, else cwd. */
export function resolveCodeGraphRoot(cwd: string): string {
  const finder = nearestRoot(ROOT_MARKERS)
  const found = finder(path.join(cwd, "__codegraph_anchor__"), {})
  return found ?? cwd
}

/** The process sandbox a code-graph index must stay inside. */
export type CodeGraphSandboxScope = ProcessSandboxScope & { writableRoots: readonly string[] }

/**
 * The directory to index for a session at `cwd`: its repository root (see
 * {@link resolveCodeGraphRoot}). Under a process sandbox the root must be
 * readable and its `.cognia/codegraph.db` cache writable, so a nested
 * workspace never indexes, or writes into, its parent repository: the
 * session's own directory is used instead, and a sandbox that allows neither
 * refuses the index.
 */
export function resolveCodeGraphIndexRoot(
  cwd: string,
  scope?: CodeGraphSandboxScope | null
): string {
  let root = resolveCodeGraphRoot(cwd)
  if (!scope) return root
  const writableRoots = scope.writableRoots.map((entry) => fs.realpathSync(entry))
  const readableRoots = [
    ...writableRoots,
    ...(scope.readableRoots ?? []).map((entry) => fs.realpathSync(entry)),
  ]
  const insideScope = (roots: readonly string[], target: string) =>
    roots.some((allowed) => {
      const relative = path.relative(allowed, target)
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      )
    })
  const cacheAllowed = (candidate: string): boolean => {
    if (!insideScope(readableRoots, fs.realpathSync(candidate))) return false
    const database = path.join(candidate, ".cognia", "codegraph.db")
    const target = fs.realpathSync(
      fs.existsSync(database)
        ? database
        : fs.existsSync(path.dirname(database))
          ? path.dirname(database)
          : candidate
    )
    return insideScope(writableRoots, target)
  }
  if (!cacheAllowed(root)) root = cwd
  if (!cacheAllowed(root)) throw new Error("CodeGraph cache is outside authorized writable roots")
  return root
}

export function makeLazyCodeGraphResolver({
  sendOptions,
  log,
}: {
  sendOptions: CodeGraphSendOptions
  log?: (level: "info" | "warn" | "error", message: string) => void
}): { codeGraphEnabled: boolean; codeGraphResolver: CodeGraphIndex | null; dispose(): void } {
  const codeGraphEnabled = !!(sendOptions.builtinTools?.codeGraph && sendOptions.cwd)
  let hold: IndexHold | null = null

  const ensureService = (): IndexService => {
    if (!hold) {
      // The proxy below exists only when cwd is set.
      const root = resolveCodeGraphIndexRoot(
        sendOptions.cwd as string,
        sendOptions.builtinProcessSandbox
      )
      // watch defaults on; the renderer can disable it via sendOptions.codeGraph.watch.
      const watch = sendOptions.codeGraph?.watch !== false
      hold = holdIndex(root, { watch })
      log?.("info", `[codegraph] indexing rooted at ${root}`)
    }
    return hold.service
  }

  // A proxy that lazily builds the service on the first call. Every tool calls
  // `syncStale()` (async) before any sync query, so the service always exists
  // by the time a sync method runs — but ensureService() is cheap regardless.
  const codeGraphResolver: CodeGraphIndex | null = codeGraphEnabled
    ? {
        ensureIndexed: () => ensureService().ensureIndexed(),
        syncStale: () => ensureService().syncStale(),
        search: (...a) => ensureService().search(...a),
        getNode: (...a) => ensureService().getNode(...a),
        getFile: (...a) => ensureService().getFile(...a),
        snippetFor: (...a) => ensureService().snippetFor(...a),
        callers: (...a) => ensureService().callers(...a),
        callees: (...a) => ensureService().callees(...a),
        impact: (...a) => ensureService().impact(...a),
        files: () => ensureService().files(),
        status: () => ensureService().status(),
        progress: () => ensureService().progress(),
        stalenessBanner: () => ensureService().stalenessBanner(),
      }
    : null

  return {
    codeGraphEnabled,
    codeGraphResolver,
    dispose() {
      hold?.release()
      hold = null
    },
  }
}
