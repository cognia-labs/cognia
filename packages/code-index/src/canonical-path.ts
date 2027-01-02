// A path as the file system spells it.

import fs from "node:fs"
import path from "node:path"

/**
 * `absolute` with its links resolved. What does not exist yet keeps its name below
 * the closest directory that does, so a file that was removed still compares with
 * the directory it was in.
 */
export function canonicalPath(absolute: string): string {
  const missing: string[] = []
  for (let current = absolute; ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing.reverse())
    } catch {
      if (path.dirname(current) === current) return absolute
      missing.push(path.basename(current))
    }
  }
}
