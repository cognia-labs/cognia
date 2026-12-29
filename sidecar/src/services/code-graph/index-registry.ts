// One index service per repository per process.
//
// Code search (`code-search.ts`) and every agent session's `codegraph_*` tools
// (`lazy-resolver.ts`) ask for a repository's index here, so a process builds
// and watches each repository once however many sessions use it: concurrent
// updates share the service's one update in flight. The service stays open while
// anyone holds it and is disposed when the last holder lets go. Across
// processes, the writer's lease keeps it to one build (`index-writer.ts`).

import fs from "node:fs"
import path from "node:path"

import type { IndexService } from "./index-service.ts"
import { createThreadedIndex } from "./index-worker.ts"

/** A claim on a repository's index; `release` once, when done with it. */
export interface IndexHold {
  readonly service: IndexService
  release(): void
}

interface Entry {
  service: IndexService
  holders: number
}

const entries = new Map<string, Entry>()

/** How a repository's index is opened; tests swap it. */
let openIndex = (root: string): IndexService => createThreadedIndex({ root })

/** Replace how indexes are opened (tests only); returns the previous opener. */
export function setIndexOpener(
  opener: (root: string) => IndexService
): (root: string) => IndexService {
  const previous = openIndex
  openIndex = opener
  return previous
}

/** One spelling per directory, so two holders of the same repository share it. */
function keyFor(root: string): string {
  const resolved = path.resolve(root)
  try {
    return fs.realpathSync(resolved)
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
    entry = { service: openIndex(path.resolve(root)), holders: 0 }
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
      try {
        held.service.dispose()
      } catch {
        /* a failed close leaves nothing to retry */
      }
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
