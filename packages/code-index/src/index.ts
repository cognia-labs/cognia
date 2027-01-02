// An embeddable index of a repository's code.

import type { CodeIndex, OpenIndexOptions } from "./api.ts"
import { createThreadedIndex } from "./threaded-index.ts"

/**
 * Open the index of a directory. Nothing is read, and no thread starts, before the
 * first question. The first one builds the index, or compares it with the files when
 * there is one already; the answers say what they do not cover yet.
 *
 * Open a directory once per process and share the index: each one watches the files
 * and keeps a thread of its own. Several processes may use the same `database`; one
 * of them writes at a time.
 */
export const openIndex = (options: OpenIndexOptions): CodeIndex => createThreadedIndex(options)

export type * from "./api.ts"
export { PARTIAL_LANGUAGES } from "./languages/index.ts"
export type { RelationKind } from "./model.ts"
export type { ResourceLocations } from "./resources.ts"
export type { MatchKind } from "./search.ts"
export type { Excerpt } from "./source-text.ts"
export { IndexUnavailableError, type SearchFilter, type SkipReason } from "./store.ts"
