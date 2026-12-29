// Hears of changes below a directory as they happen.
//
// macOS and Windows report a whole tree through one watch. Elsewhere Node would
// put a watch on every single file, dependencies included, so there each covered
// directory is watched by itself (`cover`), which the indexer names as it finds
// them.
//
// What a system reports is a hint, not a record: events are merged, lost under
// load, and may come without a name. `onLost` says when that is known to have
// happened; the caller compares with the files again.

import fs from "node:fs"
import path from "node:path"

/** What the watcher needs of `node:fs`; tests stand in for it. */
export interface WatchFs {
  watch(
    dir: string,
    options: { recursive: boolean; persistent: boolean },
    listener: (event: string, filename: string | null) => void
  ): WatchHandle
}

export interface WatchHandle {
  on(event: "error", listener: (error: Error) => void): unknown
  close(): void
}

export interface WatcherOptions {
  /**
   * Something happened to this path, `/`-separated and relative to the root.
   * `rename`: it may have come, gone or been replaced. `change`: only its content.
   */
  onChange: (rel: string, event: "rename" | "change") => void
  /** Something changed and nobody knows what; `stopped` when nothing more will be reported. */
  onLost: (stopped: boolean) => void
  fsImpl?: WatchFs
  /** Whether one watch covers the tree below a directory. */
  wholeTree?: boolean
}

export interface Watcher {
  /**
   * Watch these directories, relative to the root, where a tree cannot be watched
   * whole. Returns those that were not watched before: what happened in them until
   * now was not reported.
   */
  cover(directories: readonly string[]): string[]
  dispose(): void
}

/** Start watching below `root`, a path without symbolic links; null where that is not possible. */
export function startWatcher(root: string, opts: WatcherOptions): Watcher | null {
  const { onChange, onLost, fsImpl = fs as WatchFs } = opts
  const wholeTree =
    opts.wholeTree ?? (process.platform === "darwin" || process.platform === "win32")
  const handles = new Map<string, WatchHandle>()
  let stopped = false

  function stop(): void {
    stopped = true
    for (const handle of handles.values()) close(handle)
    handles.clear()
  }

  function close(handle: WatchHandle): void {
    try {
      handle.close()
    } catch {
      // Already closed by the system.
    }
  }

  /** A watch holds on to the directory it was given, not to its name. */
  function forget(rel: string): void {
    for (const [dir, handle] of handles)
      if (dir !== "" && (dir === rel || dir.startsWith(`${rel}/`))) {
        close(handle)
        handles.delete(dir)
      }
  }

  function watch(dir: string): void {
    const handle = fsImpl.watch(
      path.join(root, dir),
      // An index nobody asks is no reason to keep a process running.
      { recursive: wholeTree, persistent: false },
      (event, filename) => {
        if (stopped) return
        if (!filename) return onLost(false)
        const name = filename.split(path.sep).join("/")
        const rel = dir ? `${dir}/${name}` : name
        const kind = event === "change" ? "change" : "rename"
        if (kind === "rename" && !wholeTree) forget(rel)
        onChange(rel, kind)
      }
    )
    handle.on("error", () => {
      if (stopped) return
      if (!wholeTree && dir !== "" && !fs.existsSync(path.join(root, dir))) {
        // The directory went away, which its parent reports.
        close(handle)
        handles.delete(dir)
        return
      }
      stop()
      onLost(true)
    })
    handles.set(dir, handle)
  }

  try {
    watch("")
  } catch {
    stop()
    return null
  }

  return {
    cover(directories) {
      if (wholeTree || stopped) return []
      const added: string[] = []
      for (const dir of directories) {
        if (handles.has(dir)) continue
        try {
          watch(dir)
          added.push(dir)
        } catch {
          if (!fs.existsSync(path.join(root, dir))) continue
          // The system has no more watches to give: half a tree is worse than none.
          stop()
          onLost(true)
          return []
        }
      }
      return added
    },
    dispose: stop,
  }
}
