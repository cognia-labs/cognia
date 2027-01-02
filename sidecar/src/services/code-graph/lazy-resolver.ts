// Shared lazy code-graph resolver construction for both dispatch paths.
//
// Mirrors `src/services/lsp/lazy-resolver.ts`: the index is held only from the
// first tool use, scoped to the session cwd. The index itself is the process's
// one for that repository (`index-registry.ts`), shared with code search and
// other sessions. Callers MUST invoke `dispose()` at session end to let go of it.

import path from "node:path"
import fs from "node:fs"

import type { ProcessSandboxScope } from "../../platform/process/exec.ts"
import type { CodeIndex } from "@cognia/code-index"

import { isSecretPath } from "../../platform/fs/secret-paths.ts"
import { databaseOf, holdIndex, type IndexHold } from "./index-registry.ts"
import { nearestRoot } from "../lsp/servers.ts"

const ROOT_MARKERS = [".git", "package.json", "Cargo.toml", "pyproject.toml", "go.mod"]

/** What a session may ask of its index; opening and closing it is the resolver's. */
export type SessionCodeIndex = Pick<
  CodeIndex,
  "reportChanges" | "search" | "inspect" | "traverse" | "files" | "status" | "statistics"
>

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
 * refuses the index. So does a root that is itself a protected credential path:
 * no tool may read there.
 */
export function resolveCodeGraphIndexRoot(
  cwd: string,
  scope?: CodeGraphSandboxScope | null
): string {
  const root = indexRootWithin(cwd, scope)
  if (isSecretPath(path.resolve(root)))
    throw new Error("a protected credential directory is not indexed")
  return root
}

function indexRootWithin(cwd: string, scope?: CodeGraphSandboxScope | null): string {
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
    const database = databaseOf(candidate)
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
}): { codeGraphEnabled: boolean; codeGraphResolver: SessionCodeIndex | null; dispose(): void } {
  const codeGraphEnabled = !!(sendOptions.builtinTools?.codeGraph && sendOptions.cwd)
  let hold: IndexHold | null = null

  const ensureService = (): CodeIndex => {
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

  // Opens the index with the first question asked of it, not with the session.
  const codeGraphResolver: SessionCodeIndex | null = codeGraphEnabled
    ? {
        reportChanges: (paths) => hold?.service.reportChanges(paths),
        search: (...args) => ensureService().search(...args),
        inspect: (...args) => ensureService().inspect(...args),
        traverse: (...args) => ensureService().traverse(...args),
        files: (...args) => ensureService().files(...args),
        status: () => ensureService().status(),
        statistics: () => ensureService().statistics(),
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
