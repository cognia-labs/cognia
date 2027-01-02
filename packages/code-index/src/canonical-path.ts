// A path as the file system spells it.

import fs from "node:fs"
import path from "node:path"

/**
 * An existing path without links, in the letters the disk has. `realpathSync` keeps
 * those it was given: `c:\Repo` and `C:\repo`, or `RUNNER~1` and `runneradmin`, would
 * then be two directories.
 */
export const realPath = (existing: string): string => fs.realpathSync.native(existing)

/**
 * `absolute` with its links resolved. What does not exist yet keeps its name below
 * the closest directory that does, so a file that was removed still compares with
 * the directory it was in.
 */
export function canonicalPath(absolute: string): string {
  const missing: string[] = []
  for (let current = absolute; ; current = path.dirname(current)) {
    try {
      return path.join(realPath(current), ...missing.reverse())
    } catch {
      if (path.dirname(current) === current) return absolute
      missing.push(path.basename(current))
    }
  }
}
