/**
 * The paths an action on a changed file has to name.
 *
 * A rename is one row with two sides. Staging only the new side leaves the old
 * file's deletion behind, so both always travel together.
 */

import type { GitFileChange } from "@cognia/plugin-contract/types/git/index"

export function changePaths(change: Pick<GitFileChange, "path" | "origPath">): string[] {
  return change.origPath && change.origPath !== change.path
    ? [change.origPath, change.path]
    : [change.path]
}

export function collectPaths(
  changes: readonly Pick<GitFileChange, "path" | "origPath">[]
): string[] {
  return Array.from(new Set(changes.flatMap(changePaths)))
}
