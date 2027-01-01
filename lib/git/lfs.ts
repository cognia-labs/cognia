/**
 * A file kept by Git LFS is a pointer of three lines in the repository, and
 * that is what its diff is about. Read from the diff itself, so it is told
 * without asking the client.
 */

import type { GitDiff } from "@cognia/plugin-contract/types/git/index"

const VERSION = "version https://git-lfs.github.com/spec/v1"

export interface LfsPointerChange {
  /** Size of the content in bytes; `null` on the side that has no pointer. */
  before: number | null
  after: number | null
}

/** What the diff changes about the large file it stands for, or `null`. */
export function lfsPointerChange(diff: Pick<GitDiff, "hunks">): LfsPointerChange | null {
  // A pointer is three lines, so the version is in the only hunk, changed or not.
  const lines = diff.hunks.length === 1 ? diff.hunks[0].lines : []
  const side = (gone: "add" | "del"): number | null => {
    const text = lines.filter((line) => line.kind !== gone).map((line) => line.content.trimEnd())
    const size = text.map((line) => /^size (\d+)$/.exec(line)?.[1]).find(Boolean)
    return text[0] === VERSION && size ? Number(size) : null
  }
  const before = side("add")
  const after = side("del")
  return before === null && after === null ? null : { before, after }
}
