// One index per repository per process.
//
// Code search (`code-search.ts`) and every agent session's `codegraph_*` tools
// (`lazy-resolver.ts`) ask for a repository's index here, so a process builds
// and watches each repository once however many sessions use it: concurrent
// updates share the service's one update in flight. The service stays open while
// anyone holds it and is closed when the last holder lets go. Across processes,
// the index sees to it that one of them writes at a time.

import fs from "node:fs"
import path from "node:path"

import { openIndex, type CodeIndex } from "@cognia/code-index"

import { secretPathPatterns } from "../../platform/fs/secret-paths.ts"
import { hostResources } from "./resources.ts"

/** Where a repository keeps its index. */
export const databaseOf = (root: string): string => path.join(root, ".cognia", "codegraph.db")

/** A claim on a repository's index; `release` once, when done with it. */
export interface IndexHold {
  readonly service: CodeIndex
  release(): void
}

interface Entry {
  service: CodeIndex
  holders: number
}

const entries = new Map<string, Entry>()

/** How a repository's index is opened; tests swap it. */
let openFor = (root: string): CodeIndex =>
  openIndex({
    root,
    database: databaseOf(root),
    exclude: secretPathPatterns(root),
    resources: hostResources(),
  })

/** Replace how indexes are opened (tests only); returns the previous opener. */
export function setIndexOpener(opener: (root: string) => CodeIndex): (root: string) => CodeIndex {
  const previous = openFor
  openFor = opener
  return previous
}

/** One spelling per directory, so two holders of the same repository share it. */
function keyFor(root: string): string {
  const resolved = path.resolve(root)
  try {
    // `native` also gives the letters the disk has; the other keeps those it was given.
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

/** Hold the index of `root`, opening it when no one else holds it. */
export function holdIndex(root: string, { watch = true }: { watch?: boolean } = {}): IndexHold {
  const key = keyFor(root)
  let entry = entries.get(key)
  if (!entry) {
    // The first holder's spelling names the index (its root, its file).
    entry = { service: openFor(path.resolve(root)), holders: 0 }
    entries.set(key, entry)
  }
  entry.holders += 1
  // Watching is wanted by most holders and harmless to the rest.
  if (watch) entry.service.watch()
  const held = entry
  let released = false
  return {
    service: held.service,
    release() {
      if (released) return
      released = true
      held.holders -= 1
      if (held.holders > 0 || entries.get(key) !== held) return
      entries.delete(key)
      // A failed close leaves nothing to retry.
      held.service.close().catch(() => undefined)
    },
  }
}

/**
 * Tell every open index about files this process wrote, moved or removed, by
 * absolute path. The next question then waits for them, however late the file
 * system reports them, or whether it does at all.
 */
export function reportFileChanges(paths: readonly string[]): void {
  for (const { service } of entries.values()) {
    try {
      service.reportChanges(paths)
    } catch {
      /* whoever wrote the file has nothing to do with it; the watcher may still report it */
    }
  }
}

/** How many holders each open index has (tests). */
export function heldIndexes(): Map<string, number> {
  return new Map([...entries].map(([key, entry]) => [key, entry.holders]))
}
