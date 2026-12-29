// What an answer rests on, so that an empty one can be told from a missing one.

import type { FileCounts } from "./store.ts"

export interface Coverage {
  /** The first build has not finished: what is not found may only not be indexed yet. */
  building: boolean
  /** Files may have changed without anybody saying so, and that has not been checked yet. */
  unchecked: boolean
  /** Files or directories known to have changed that the index does not reflect yet. */
  stale: string[]
  files: FileCounts
  /** Why the last update did not (fully) work; what was indexed before still answers. */
  failure: string | null
}

const STALE_SHOWN = 10

const count = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`

/**
 * What the reader of an answer has to know about it, one sentence each; none when
 * it rests on every file as it is now.
 */
export function coverageNotes(coverage: Coverage): string[] {
  const { building, unchecked, stale, files, failure } = coverage
  const notes: string[] = []
  if (building)
    notes.push(
      `The code index of this repository is still being built (${files.indexed.toLocaleString("en-US")} of ${count(files.indexed + files.pending, "file")} so far), so this may be incomplete: use other searches or read files directly, and ask again in a minute.`
    )
  else if (unchecked)
    notes.push(
      "The code index is still being compared with the files, so recent changes may be missing."
    )
  if (stale.length > 0) {
    const more = stale.length - STALE_SHOWN
    notes.push(
      `Changed and not indexed yet, read directly for their current content: ${stale.slice(0, STALE_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`
    )
  }
  if (failure) notes.push(`The last index update failed: ${failure}`)
  return notes
}

/** Files the index knows of and cannot answer for, in words; null when there are none. */
export function gapsNote({ files }: Coverage): string | null {
  const parts = [
    ...(files.skipped > 0
      ? [`${count(files.skipped, "file")} left out (too large or unreadable)`]
      : []),
    ...(files.incomplete > 0
      ? [`${count(files.incomplete, "file")} with parts the parser could not read`]
      : []),
  ]
  return parts.length > 0 ? `Not covered: ${parts.join(", ")}.` : null
}
